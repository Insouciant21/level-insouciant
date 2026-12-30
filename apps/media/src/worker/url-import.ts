import {
  detectImageSignature,
  MIME_EXTENSIONS,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import { MediaAppError, saveBufferedImageWithSession } from "./asset-service"
import type { Env } from "./env"

const MAX_URL_IMPORT_BYTES = 20 * 1024 * 1024
const IMPORT_FETCH_TIMEOUT_MS = 15_000
const MAX_REDIRECT_HOPS = 3

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
]

const IPV4_OR_INT_HOST_RE =
  /^(?:\d{1,3}(?:\.\d{1,3}){1,3}|0x[0-9a-f]+|0[0-7]+|\d+)$/i

/**
 * Strict SSRF guard for external URL image import:
 * - Only `http:` / `https:` URLs without embedded credentials
 * - Only standard ports (80 / 443 / default)
 * - Public multi-label DNS hostnames only (blocks localhost, private TLDs,
 *   IPv6 literals, and all decimal/octal/hex/integer IPv4 forms)
 */
export function assertSafeImportUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048) {
    throw new MediaAppError("INVALID_IMPORT_URL", 400)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new MediaAppError("INVALID_IMPORT_URL", 400)
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MediaAppError("INVALID_IMPORT_URL", 400)
  }

  if (parsed.username || parsed.password) {
    throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
  }

  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "")
  if (!host || !host.includes(".")) {
    throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
  }

  // Block IPv6 brackets or colons
  if (host.includes(":") || host.startsWith("[") || host.endsWith("]")) {
    throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
  }

  // Block all IPv4 / numeric IP forms (decimal, dotted-octal/hex, single integer)
  const labels = host.split(".")
  if (
    IPV4_OR_INT_HOST_RE.test(host) ||
    labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/i.test(label))
  ) {
    throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
  }

  if (
    host === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
  }

  return parsed
}

function deriveImportFilename(url: URL, mimeType: AcceptedImageMime): string {
  const defaultExt = MIME_EXTENSIONS[mimeType][0]
  const segments = url.pathname.split("/").filter(Boolean)
  const rawLast = segments[segments.length - 1] ?? ""
  let decoded = rawLast
  try {
    decoded = decodeURIComponent(rawLast)
  } catch {
    // Keep raw segment if malformed percent-encoding
  }
  const sanitized = decoded
    .replace(/[\r\n\0/\\]+/g, "-")
    .trim()
    .slice(0, 180)

  if (!sanitized) {
    return `imported.${defaultExt}`
  }

  const dotIdx = sanitized.lastIndexOf(".")
  if (dotIdx > 0) {
    const ext = sanitized.slice(dotIdx + 1).toLowerCase()
    if (MIME_EXTENSIONS[mimeType].includes(ext)) {
      return sanitized
    }
    const stem = sanitized.slice(0, dotIdx).slice(0, 160) || "imported"
    return `${stem}.${defaultExt}`
  }

  return `${sanitized.slice(0, 160)}.${defaultExt}`
}

async function readBoundedImageResponse(
  response: Response,
  maxBytes: number
): Promise<{ bytes: Uint8Array; mimeType: AcceptedImageMime }> {
  const contentLengthHeader = response.headers.get("Content-Length")
  if (contentLengthHeader) {
    const length = Number(contentLengthHeader)
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new MediaAppError("MEDIA_FILE_TOO_LARGE", 413)
    }
  }

  const body = response.body
  if (!body) {
    throw new MediaAppError("INVALID_MEDIA_FILE", 400)
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let detectedMime: AcceptedImageMime | null = null
  const headerProbe = new Uint8Array(64)
  let probeLen = 0

  try {
    while (true) {
      let step: ReadableStreamReadResult<Uint8Array>
      try {
        step = await reader.read()
      } catch (err) {
        if (err instanceof MediaAppError) throw err
        throw new MediaAppError("IMPORT_FETCH_FAILED", 502)
      }
      const { done, value } = step
      if (done) break
      if (!value || value.byteLength === 0) continue

      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new MediaAppError("MEDIA_FILE_TOO_LARGE", 413)
      }

      if (probeLen < 64) {
        const take = Math.min(64 - probeLen, value.byteLength)
        headerProbe.set(value.subarray(0, take), probeLen)
        probeLen += take
        // Abort early as soon as we have 12+ bytes and magic bytes are NOT an accepted image
        if (probeLen >= 12 && !detectedMime) {
          detectedMime = detectImageSignature(headerProbe.subarray(0, probeLen))
          if (!detectedMime) {
            await reader.cancel().catch(() => undefined)
            throw new MediaAppError("INVALID_MEDIA_SIGNATURE", 400)
          }
        }
      }

      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  if (total <= 0) {
    throw new MediaAppError("INVALID_MEDIA_FILE", 400)
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }

  const finalMime = detectedMime ?? detectImageSignature(out)
  if (!finalMime) {
    throw new MediaAppError("INVALID_MEDIA_SIGNATURE", 400)
  }

  return { bytes: out, mimeType: finalMime }
}

export async function importImageFromUrl(
  env: Env,
  input: {
    pool: string
    url: string
    displayName?: string
    createdBy: string
    canReadAllAssets?: boolean
    fetch?: typeof globalThis.fetch
    maxBytes?: number
  }
): Promise<{ asset: MediaAssetDto; deduplicated: boolean }> {
  const fetchImpl = input.fetch ?? globalThis.fetch
  const maxBytes = input.maxBytes ?? MAX_URL_IMPORT_BYTES
  let currentUrl = assertSafeImportUrl(input.url)

  // Block importing directly from our own public R2 host to avoid self-fetch loops
  try {
    const selfBase = new URL(env.PUBLIC_BASE_URL)
    if (currentUrl.origin.toLowerCase() === selfBase.origin.toLowerCase()) {
      throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
    }
  } catch (err) {
    if (err instanceof MediaAppError) throw err
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), IMPORT_FETCH_TIMEOUT_MS)

  try {
    let response: Response | null = null

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      let res: Response
      try {
        res = await fetchImpl(currentUrl.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Accept: "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
            "User-Agent": "MoeblueMediaImporter/1.0",
          },
        })
      } catch {
        throw new MediaAppError("IMPORT_FETCH_FAILED", 502)
      }

      if (
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308
      ) {
        const location = res.headers.get("Location")?.trim()
        await res.body?.cancel().catch(() => undefined)
        if (!location || hop === MAX_REDIRECT_HOPS) {
          throw new MediaAppError("IMPORT_FETCH_FAILED", 502)
        }
        let nextUrl: string
        try {
          nextUrl = new URL(location, currentUrl).toString()
        } catch {
          throw new MediaAppError("INVALID_IMPORT_URL", 400)
        }
        currentUrl = assertSafeImportUrl(nextUrl)
        try {
          const selfBase = new URL(env.PUBLIC_BASE_URL)
          if (currentUrl.origin.toLowerCase() === selfBase.origin.toLowerCase()) {
            throw new MediaAppError("IMPORT_URL_BLOCKED", 400)
          }
        } catch (err) {
          if (err instanceof MediaAppError) throw err
        }
        continue
      }

      response = res
      break
    }

    if (!response) {
      throw new MediaAppError("IMPORT_FETCH_FAILED", 502)
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined)
      throw new MediaAppError("IMPORT_HOTLINK_FORBIDDEN", 422)
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new MediaAppError("IMPORT_FETCH_FAILED", 502)
    }

    const { bytes, mimeType } = await readBoundedImageResponse(
      response,
      maxBytes
    )
    const filename = deriveImportFilename(currentUrl, mimeType)

    return await saveBufferedImageWithSession(env, {
      pool: input.pool,
      filename,
      displayName: input.displayName?.trim() || undefined,
      mimeType,
      bytes,
      maxBytes,
      createdBy: input.createdBy,
      canReadAllAssets: input.canReadAllAssets,
    })
  } finally {
    clearTimeout(timer)
  }
}

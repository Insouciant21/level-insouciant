import type { AcceptedImageMime, MediaScope } from "./types.js"
import { MEDIA_SCOPES } from "./types.js"

export const MAX_MEDIA_FILE_SIZE = 50 * 1024 * 1024
export const MAX_MULTIPART_FILE_SIZE = 5 * 1024 * 1024

export const MIME_EXTENSIONS: Record<AcceptedImageMime, readonly string[]> = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
}

const SAFE_EXTENSION_TO_MIME: Record<string, AcceptedImageMime> = {
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
}

const VALID_SCOPE_SET = new Set<string>(MEDIA_SCOPES)

export const MEDIA_POOL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function isValidMediaScope(value: string): value is MediaScope {
  return VALID_SCOPE_SET.has(value)
}

export function isValidPoolName(value: string): boolean {
  return MEDIA_POOL_NAME_RE.test(value)
}

export function validateImageFileMetadata(
  input: {
    filename: string
    mimeType: string
    sizeBytes: number
  },
  maxBytes: number = MAX_MEDIA_FILE_SIZE
): AcceptedImageMime {
  if (
    !Number.isFinite(input.sizeBytes) ||
    !Number.isInteger(input.sizeBytes) ||
    input.sizeBytes <= 0
  ) {
    throw new Error("INVALID_MEDIA_FILE")
  }

  if (input.sizeBytes > maxBytes) {
    throw new Error("MEDIA_FILE_TOO_LARGE")
  }

  if (!Object.prototype.hasOwnProperty.call(MIME_EXTENSIONS, input.mimeType)) {
    throw new Error("INVALID_MEDIA_TYPE")
  }

  const mimeType = input.mimeType as AcceptedImageMime
  const trimmedName = input.filename.trim()
  const dotIndex = trimmedName.lastIndexOf(".")
  const extension =
    dotIndex > 0 ? trimmedName.slice(dotIndex + 1).toLowerCase() : ""

  if (!extension || !MIME_EXTENSIONS[mimeType].includes(extension)) {
    throw new Error("INVALID_MEDIA_TYPE")
  }

  return mimeType
}

export function detectImageSignature(
  bytes: Uint8Array
): AcceptedImageMime | null {
  // JPEG: FF D8 FF
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg"
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png"
  }

  // GIF87a or GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif"
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }

  return null
}

export function validateImageSignature(
  bytes: Uint8Array,
  expectedMime: AcceptedImageMime
): AcceptedImageMime {
  const detected = detectImageSignature(bytes)
  if (!detected || detected !== expectedMime) {
    throw new Error("INVALID_MEDIA_SIGNATURE")
  }
  return detected
}

export function extractSafeExtension(
  filename: string,
  mimeType: AcceptedImageMime
): string {
  const trimmed = filename.trim()
  const dotIndex = trimmed.lastIndexOf(".")
  const ext = dotIndex > 0 ? trimmed.slice(dotIndex + 1).toLowerCase() : ""
  if (
    Object.prototype.hasOwnProperty.call(SAFE_EXTENSION_TO_MIME, ext) &&
    MIME_EXTENSIONS[mimeType].includes(ext)
  ) {
    return ext
  }
  return MIME_EXTENSIONS[mimeType][0]
}

export function normalizeAssetUrl(url: string): string {
  const trimmed = url.trim()
  if (trimmed.endsWith("://")) {
    return trimmed
  }
  return trimmed.replace(/([^:])\/+$/, "$1")
}

export function buildPublicUrl(
  publicBaseUrl: string,
  objectKey: string
): string {
  let base = publicBaseUrl.trim().replace(/\/+$/, "")
  if (/^https?:\/\//i.test(base)) {
    try {
      const parsed = new URL(base)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        base = `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`
      }
    } catch {
      // Keep original base if not a valid URL
    }
  }
  const key = objectKey
    .replace(/^\/+/, "")
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")

  return `${base}/${key}`
}

export function normalizeSearchText(...parts: Array<string | null | undefined>): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map((part) => part.trim().toLowerCase())
    .join(" ")
}

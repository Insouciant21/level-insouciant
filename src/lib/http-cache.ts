import { createHash } from "node:crypto"

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex")
}

/** Strong validator for deterministic text payloads. */
export function strongEtag(body: string | Uint8Array): string {
  return `"${sha256Hex(body)}"`
}

/** Weak validator for semantically equivalent resources (e.g. rendered OG PNG). */
export function weakEtag(input: string): string {
  return `W/"${sha256Hex(input).slice(0, 32)}"`
}

function isEtagc(code: number): boolean {
  // RFC 9110 etagc = %x21 / %x23-7E / obs-text
  return code === 0x21 || (code >= 0x23 && code <= 0x7e) || code >= 0x80
}

/**
 * Parses If-None-Match into normalized opaque tags (without W/ prefix) plus the
 * wildcard token "*". Malformed items are skipped fail-closed.
 */
function parseIfNoneMatch(header: string): string[] {
  const items: string[] = []
  let i = 0
  const n = header.length

  while (i < n) {
    while (i < n && (header[i] === " " || header[i] === "\t")) i++
    if (i >= n) break

    if (header[i] === ",") {
      i++
      continue
    }

    let tag: string | null = null
    if (header[i] === "*") {
      tag = "*"
      i++
    } else {
      if (header.startsWith("W/", i)) i += 2
      if (header[i] === '"') {
        i++
        let value = ""
        while (i < n && isEtagc(header.charCodeAt(i))) {
          value += header[i]
          i++
        }
        if (header[i] === '"') {
          tag = `"${value}"`
          i++
        }
      }
    }

    while (i < n && (header[i] === " " || header[i] === "\t")) i++
    if (tag !== null && (i >= n || header[i] === ",")) {
      items.push(tag)
    }
    while (i < n && header[i] !== ",") i++
    if (header[i] === ",") i++
  }

  return items
}

/** RFC 9110 §13.1.2 If-None-Match evaluation for GET/HEAD using weak comparison. */
export function isNotModified(requestHeaders: Headers, etag: string): boolean {
  const header = requestHeaders.get("if-none-match")
  if (header === null) return false

  const opaqueTag = etag.startsWith("W/") ? etag.slice(2) : etag
  if (header.trim() === "*") return true
  for (const candidate of parseIfNoneMatch(header)) {
    if (candidate !== "*" && candidate === opaqueTag) return true
  }
  return false
}

export function conditionalResponse(
  body: BodyInit,
  requestHeaders: Headers,
  init: {
    contentType: string
    cacheControl: string
    etag: string
    weak?: boolean
  }
): Response {
  const bare = init.etag.startsWith("W/") ? init.etag.slice(2) : init.etag
  const etag = init.weak ? `W/${bare}` : bare
  const headers = {
    "content-type": init.contentType,
    "cache-control": init.cacheControl,
    etag,
  }
  if (isNotModified(requestHeaders, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(body, { status: 200, headers })
}

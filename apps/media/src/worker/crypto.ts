import {
  extractSafeExtension,
  type AcceptedImageMime,
} from "@level-insouciant/media-client"

export function createId(): string {
  return crypto.randomUUID()
}

export function createObjectKey(
  filename: string,
  mimeType: AcceptedImageMime,
  now: Date = new Date()
): string {
  const ext = extractSafeExtension(filename, mimeType)
  const year = now.getUTCFullYear()
  const month = String(now.getUTCMonth() + 1).padStart(2, "0")
  return `images/${year}/${month}/${crypto.randomUUID()}.${ext}`
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function generateToken(prefix: "im" | "up"): {
  secret: string
  displayPrefix: string
} {
  const random = new Uint8Array(32)
  crypto.getRandomValues(random)
  const encoded = bytesToBase64Url(random)
  const secret = `${prefix}_${encoded}`
  return {
    secret,
    displayPrefix: secret.slice(0, 10),
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = ""
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0")
  }
  return hex
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes)
  return bytesToHex(new Uint8Array(hashBuffer))
}

export async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value)
  return sha256HexBytes(data)
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

export function normalizeSha256Hex(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : null
}

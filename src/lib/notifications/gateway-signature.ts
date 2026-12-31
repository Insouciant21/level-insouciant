import { createHmac, timingSafeEqual } from "node:crypto"

export const GATEWAY_SIGNATURE_MAX_SKEW_SECONDS = 300
const MAX_BODY_BYTES = 256 * 1024

export type GatewayVerificationResult =
  { ok: true } | { ok: false; status: number; error: string }

export function verifyGatewaySignature(params: {
  rawBody: string
  timestampHeader: string | null
  signatureHeader: string | null
  signatureNextHeader?: string | null
  secret: string
  nowSeconds?: number
}): GatewayVerificationResult {
  const secret = params.secret.trim()
  if (!secret) {
    return { ok: false, status: 503, error: "GATEWAY_NOT_CONFIGURED" }
  }

  if (Buffer.byteLength(params.rawBody, "utf8") > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "PAYLOAD_TOO_LARGE" }
  }

  const tsRaw = params.timestampHeader?.trim() ?? ""
  if (!/^\d{1,13}$/.test(tsRaw)) {
    return { ok: false, status: 401, error: "INVALID_TIMESTAMP" }
  }
  const ts = Number(tsRaw)
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (
    !Number.isSafeInteger(ts) ||
    Math.abs(now - ts) > GATEWAY_SIGNATURE_MAX_SKEW_SECONDS
  ) {
    return { ok: false, status: 401, error: "TIMESTAMP_SKEW" }
  }

  const expectedHex = createHmac("sha256", secret)
    .update(`${tsRaw}.${params.rawBody}`)
    .digest("hex")

  const candidates = [params.signatureHeader, params.signatureNextHeader]
  for (const candidate of candidates) {
    const value = candidate?.trim() ?? ""
    if (!value.startsWith("v1=")) continue
    const providedHex = value.slice(3)
    if (!/^[0-9a-f]{64}$/i.test(providedHex)) continue
    const expectedBuf = Buffer.from(expectedHex, "utf8")
    const providedBuf = Buffer.from(providedHex.toLowerCase(), "utf8")
    if (
      expectedBuf.length === providedBuf.length &&
      timingSafeEqual(expectedBuf, providedBuf)
    ) {
      return { ok: true }
    }
  }

  return { ok: false, status: 401, error: "INVALID_SIGNATURE" }
}

import { getAdminEmails, type Env } from "./env"

export type AdminIdentity = {
  email: string
  sub?: string
}

export interface AdminIdentityProvider {
  authenticate(request: Request, env: Env): Promise<AdminIdentity | null>
}

export type AccessJwk = JsonWebKey & {
  kid?: string
  alg?: string
  use?: string
}

type JwtHeader = {
  alg?: string
  kid?: string
}

type JwtPayload = {
  iss?: string
  aud?: string | string[]
  exp?: number
  nbf?: number
  email?: string
  sub?: string
}

export type JwtVerifyResult =
  | { status: "valid"; identity: AdminIdentity }
  | { status: "unknown_kid" }
  | { status: "invalid" }

const JWKS_TTL_MS = 5 * 60 * 1000
const JWKS_MAX_STALE_MS = 10 * 60 * 1000
const CLOCK_SKEW_SECONDS = 30

const jwksCache = new Map<string, { keys: AccessJwk[]; fetchedAt: number }>()

export function clearJwksCacheForTest() {
  jwksCache.clear()
}

function base64UrlToUint8Array(input: string): Uint8Array {
  const padded = input
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(input.length / 4) * 4, "=")
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function decodeJwtJson<T>(segment: string): T | null {
  try {
    const bytes = base64UrlToUint8Array(segment)
    return JSON.parse(new TextDecoder().decode(bytes)) as T
  } catch {
    return null
  }
}

function extractAccessJwt(request: Request): string | null {
  const headerToken = request.headers.get("Cf-Access-Jwt-Assertion")?.trim()
  if (headerToken) return headerToken

  const cookie = request.headers.get("Cookie") ?? ""
  const match = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie)
  return match ? decodeURIComponent(match[1]!.trim()) : null
}

function normalizeTeamDomain(domain: string): string {
  return domain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
}

async function fetchJwks(
  teamDomain: string,
  forceRefresh = false,
  nowMs: number = Date.now()
): Promise<AccessJwk[]> {
  const normalized = normalizeTeamDomain(teamDomain)
  const cached = jwksCache.get(normalized)
  if (!forceRefresh && cached && nowMs - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.keys
  }

  try {
    const response = await fetch(`https://${normalized}/cdn-cgi/access/certs`)
    if (response.ok) {
      const data = (await response.json()) as { keys?: AccessJwk[] }
      const keys = Array.isArray(data.keys) ? data.keys : []
      jwksCache.set(normalized, { keys, fetchedAt: nowMs })
      return keys
    }
  } catch {
    // Fall through to bounded stale fallback below.
  }

  // Only allow stale JWKS fallback within a strict maximum grace window.
  if (cached && nowMs - cached.fetchedAt <= JWKS_MAX_STALE_MS) {
    return cached.keys
  }
  return []
}

export async function verifyAccessJwtDetailed(input: {
  token: string
  keys: AccessJwk[]
  teamDomain: string
  expectedAud: string
  allowedEmails: Set<string>
  nowSeconds?: number
}): Promise<JwtVerifyResult> {
  const parts = input.token.split(".")
  if (parts.length !== 3) return { status: "invalid" }
  const [headerB64, payloadB64, signatureB64] = parts as [
    string,
    string,
    string,
  ]

  const header = decodeJwtJson<JwtHeader>(headerB64)
  const payload = decodeJwtJson<JwtPayload>(payloadB64)
  if (!header || !payload) return { status: "invalid" }
  if (header.alg !== "RS256") return { status: "invalid" }

  const normalizedDomain = normalizeTeamDomain(input.teamDomain)
  const expectedIssuer = `https://${normalizedDomain}`
  if (payload.iss !== expectedIssuer) return { status: "invalid" }

  const audiences = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : []
  if (!audiences.includes(input.expectedAud)) return { status: "invalid" }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (
    typeof payload.exp !== "number" ||
    payload.exp + CLOCK_SKEW_SECONDS <= now
  ) {
    return { status: "invalid" }
  }
  if (
    typeof payload.nbf === "number" &&
    payload.nbf - CLOCK_SKEW_SECONDS > now
  ) {
    return { status: "invalid" }
  }

  const email = payload.email?.trim().toLowerCase() ?? ""
  if (!email || !input.allowedEmails.has(email)) {
    return { status: "invalid" }
  }

  const candidateKeys = header.kid
    ? input.keys.filter((k) => k.kid === header.kid)
    : input.keys

  if (candidateKeys.length === 0) {
    return { status: "unknown_kid" }
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  const signature = base64UrlToUint8Array(signatureB64)

  for (const jwk of candidateKeys) {
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      )
      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        cryptoKey,
        signature,
        signingInput
      )
      if (valid) {
        return { status: "valid", identity: { email, sub: payload.sub } }
      }
    } catch {
      continue
    }
  }

  return { status: "invalid" }
}

export async function verifyAccessJwtWithKeys(input: {
  token: string
  keys: AccessJwk[]
  teamDomain: string
  expectedAud: string
  allowedEmails: Set<string>
  nowSeconds?: number
}): Promise<AdminIdentity | null> {
  const result = await verifyAccessJwtDetailed(input)
  return result.status === "valid" ? result.identity : null
}

export function createAccessIdentityProvider(): AdminIdentityProvider {
  return {
    async authenticate(
      request: Request,
      env: Env
    ): Promise<AdminIdentity | null> {
      const teamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim()
      const expectedAud = env.CF_ACCESS_AUD?.trim()
      const allowedEmails = getAdminEmails(env)

      if (!teamDomain || !expectedAud || allowedEmails.size === 0) {
        return null
      }

      const token = extractAccessJwt(request)
      if (!token) return null

      const keys = await fetchJwks(teamDomain, false)
      const first = await verifyAccessJwtDetailed({
        token,
        keys,
        teamDomain,
        expectedAud,
        allowedEmails,
      })

      if (first.status === "valid") return first.identity
      // Only force-refresh JWKS when the signing kid was missing (key rotation).
      if (first.status !== "unknown_kid") return null

      const refreshedKeys = await fetchJwks(teamDomain, true)
      const retried = await verifyAccessJwtDetailed({
        token,
        keys: refreshedKeys,
        teamDomain,
        expectedAud,
        allowedEmails,
      })
      return retried.status === "valid" ? retried.identity : null
    },
  }
}

export function createStaticIdentityProvider(
  identity: AdminIdentity
): AdminIdentityProvider {
  return {
    async authenticate(): Promise<AdminIdentity> {
      return identity
    },
  }
}

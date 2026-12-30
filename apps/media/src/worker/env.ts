export interface Env {
  DB: D1Database
  BUCKET: R2Bucket
  ASSETS?: Fetcher
  PUBLIC_BASE_URL: string
  GC_ENABLED?: string
  GC_GRACE_SECONDS?: string
  ALLOWED_ORIGINS?: string
  CACHE_CONTROL?: string
  MAX_MULTIPART_BYTES?: string
  CF_ACCESS_TEAM_DOMAIN?: string
  CF_ACCESS_AUD?: string
  ADMIN_EMAILS?: string
  CF_ZONE_ID?: string
  CF_CACHE_PURGE_TOKEN?: string
  IMAGE_TRANSFORMS_ENABLED?: string
}

export function isImageTransformsEnabled(
  env: Pick<Env, "IMAGE_TRANSFORMS_ENABLED">
): boolean {
  const raw = env.IMAGE_TRANSFORMS_ENABLED?.trim().toLowerCase()
  return raw === "true" || raw === "1"
}

export function isGcEnabled(env: Pick<Env, "GC_ENABLED">): boolean {
  const raw = env.GC_ENABLED?.trim().toLowerCase()
  if (!raw) return true
  return raw !== "false" && raw !== "0"
}

export function getGcGraceSeconds(env: Pick<Env, "GC_GRACE_SECONDS">): number {
  const raw = env.GC_GRACE_SECONDS?.trim()
  if (!raw) return 300
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) {
    return 300
  }
  return parsed
}

export function getCacheControl(env: Env): string {
  return (
    env.CACHE_CONTROL?.trim() || "public, max-age=86400, s-maxage=31536000"
  )
}

export function getAllowedOrigins(env: Env): Set<string> {
  const raw = env.ALLOWED_ORIGINS?.trim()
  if (!raw) return new Set()
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim().replace(/\/+$/, ""))
      .filter(Boolean)
  )
}

export function getAdminEmails(env: Env): Set<string> {
  const raw = env.ADMIN_EMAILS?.trim()
  if (!raw) return new Set()
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  )
}

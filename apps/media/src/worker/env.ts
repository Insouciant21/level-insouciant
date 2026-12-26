import type { PurgePolicy } from "@level-insouciant/media-client"

export interface Env {
  DB: D1Database
  BUCKET: R2Bucket
  ASSETS?: Fetcher
  PUBLIC_BASE_URL: string
  PURGE_POLICY?: string
  PROTECTED_PURGE_TOKEN_IDS?: string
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

export function getPurgePolicy(env: Env): PurgePolicy {
  return env.PURGE_POLICY?.trim().toLowerCase() === "standalone"
    ? "standalone"
    : "protected"
}

export function getProtectedPurgeTokenIds(env: Env): Set<string> {
  const raw = env.PROTECTED_PURGE_TOKEN_IDS?.trim()
  if (!raw) return new Set()
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  )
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

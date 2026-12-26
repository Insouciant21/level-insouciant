import {
  buildTransformedImageUrl,
  type ImageTransformPreset,
} from "@level-insouciant/media-client"

export type BlogMediaTransformConfig = {
  enabled: boolean
  publicBaseUrl: string | null
}

function readPublicBaseUrl(): string | null {
  const candidates = [
    process.env.MEDIA_PUBLIC_BASE_URL,
    process.env.R2_PUBLIC_BASE_URL,
    process.env.OSS_PUBLIC_BASE_URL,
    process.env.COS_PUBLIC_BASE_URL,
  ]
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed) {
      return trimmed.replace(/\/+$/, "")
    }
  }
  return null
}

/**
 * Reads runtime Cloudflare Image Transformations config for the blog server.
 * Requires an explicit public base URL allowlist so third-party image origins
 * are never rewritten.
 */
export function getBlogMediaTransformConfig(): BlogMediaTransformConfig {
  const raw = process.env.MEDIA_TRANSFORM_ENABLED?.trim().toLowerCase()
  const enabled = raw === "true" || raw === "1"
  if (!enabled) {
    return { enabled: false, publicBaseUrl: null }
  }
  const publicBaseUrl = readPublicBaseUrl()
  if (!publicBaseUrl) {
    return { enabled: false, publicBaseUrl: null }
  }
  return { enabled: true, publicBaseUrl }
}

export function getBlogMediaDeliveryCacheKey(): string {
  const config = getBlogMediaTransformConfig()
  return config.enabled && config.publicBaseUrl
    ? `tx:${config.publicBaseUrl}`
    : "tx:off"
}

export function resolveBlogMediaUrl(
  url: string,
  preset: ImageTransformPreset
): string {
  const config = getBlogMediaTransformConfig()
  return buildTransformedImageUrl(url, preset, config)
}

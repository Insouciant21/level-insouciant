/**
 * Locked Cloudflare Image Transformations presets.
 * Keep this set intentionally small (2 presets) so:
 *   1. Each active image uses at most 2 unique transformations/month (5,000 free/month ≈ 2,500 active images)
 *   2. Cloudflare WAF Custom Rules can strictly allowlist these exact parameter strings
 *   3. CDN cache purging on permanent delete knows the exact derived URLs to purge
 *
 * `onerror=redirect` ensures Cloudflare falls back cleanly to the lossless R2 original
 * if the free monthly quota is reached or a source image cannot be transformed.
 */
export const IMAGE_TRANSFORM_PRESETS = {
  thumb: "width=400,fit=scale-down,format=auto,quality=80,onerror=redirect",
  display: "width=1440,fit=scale-down,format=auto,quality=84,onerror=redirect",
} as const

export type ImageTransformPreset = keyof typeof IMAGE_TRANSFORM_PRESETS

export const IMAGE_TRANSFORM_PRESET_NAMES = Object.keys(
  IMAGE_TRANSFORM_PRESETS
) as readonly ImageTransformPreset[]

const NON_TRANSFORMABLE_EXTENSIONS = /\.(?:gif|svg)$/i

function normalizeBasePrefix(publicBaseUrl: string): {
  origin: string
  pathPrefix: string
} | null {
  const trimmed = publicBaseUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:") return null
    const path = parsed.pathname.replace(/\/+$/, "")
    return {
      origin: parsed.origin.toLowerCase(),
      pathPrefix: path,
    }
  } catch {
    return null
  }
}

export function isTransformableImageUrl(
  publicUrl: string,
  publicBaseUrl?: string | null
): boolean {
  let parsed: URL
  try {
    parsed = new URL(publicUrl)
  } catch {
    return false
  }

  // Only transform HTTPS URLs (never local dev HTTP origins)
  if (parsed.protocol !== "https:") {
    return false
  }

  // Never double-wrap already transformed URLs
  if (parsed.pathname.startsWith("/cdn-cgi/image/")) {
    return false
  }

  // Preserve animated GIFs and vector SVGs untouched
  if (NON_TRANSFORMABLE_EXTENSIONS.test(parsed.pathname)) {
    return false
  }

  // Require non-empty object path
  if (!parsed.pathname || parsed.pathname === "/") {
    return false
  }

  if (publicBaseUrl !== undefined && publicBaseUrl !== null) {
    const base = normalizeBasePrefix(publicBaseUrl)
    if (!base) return false
    if (parsed.origin.toLowerCase() !== base.origin) {
      return false
    }
    if (
      base.pathPrefix &&
      parsed.pathname !== base.pathPrefix &&
      !parsed.pathname.startsWith(`${base.pathPrefix}/`)
    ) {
      return false
    }
  }

  return true
}

/**
 * Rewrites a lossless R2 public image URL to a locked Cloudflare Image
 * Transformations preset URL when enabled and eligible; otherwise returns
 * the original URL unchanged.
 */
export function buildTransformedImageUrl(
  publicUrl: string,
  preset: ImageTransformPreset,
  options: {
    enabled: boolean
    publicBaseUrl?: string | null
  }
): string {
  if (!options.enabled) {
    return publicUrl
  }
  if (!isTransformableImageUrl(publicUrl, options.publicBaseUrl)) {
    return publicUrl
  }

  const parsed = new URL(publicUrl)
  const presetParams = IMAGE_TRANSFORM_PRESETS[preset]
  const normalizedPath = parsed.pathname.startsWith("/")
    ? parsed.pathname
    : `/${parsed.pathname}`
  return `${parsed.origin}/cdn-cgi/image/${presetParams}${normalizedPath}${parsed.search}`
}

/**
 * Computes all Cloudflare CDN URLs to purge when an asset is permanently deleted:
 * always includes the lossless original URL, and optionally includes every locked
 * preset transformation URL.
 */
export function buildCdnPurgeUrls(
  publicUrl: string,
  options?: {
    includeTransforms?: boolean
    publicBaseUrl?: string | null
  }
): string[] {
  const urls: string[] = []
  let normalizedOriginal: string
  try {
    const parsed = new URL(publicUrl)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return []
    }
    normalizedOriginal = parsed.toString()
  } catch {
    return []
  }

  urls.push(normalizedOriginal)

  if (
    options?.includeTransforms &&
    isTransformableImageUrl(normalizedOriginal, options.publicBaseUrl)
  ) {
    for (const preset of IMAGE_TRANSFORM_PRESET_NAMES) {
      const transformed = buildTransformedImageUrl(normalizedOriginal, preset, {
        enabled: true,
        publicBaseUrl: options.publicBaseUrl,
      })
      if (transformed !== normalizedOriginal && !urls.includes(transformed)) {
        urls.push(transformed)
      }
    }
  }

  return urls
}

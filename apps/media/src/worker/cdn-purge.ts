import type { Env } from "./env"

const ZONE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const PURGE_TIMEOUT_MS = 8_000

/**
 * Best-effort Cloudflare Zone exact-URL CDN cache purge after R2 object deletion.
 * Returns:
 *   - `null` when CF_ZONE_ID / CF_CACHE_PURGE_TOKEN are not configured
 *   - `true` when Cloudflare confirmed cache purge success
 *   - `false` when purge failed or timed out (caller must NOT roll back R2 deletion)
 */
export async function purgeCdnCacheUrl(
  env: Pick<Env, "CF_ZONE_ID" | "CF_CACHE_PURGE_TOKEN">,
  publicUrl: string,
  options?: {
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  }
): Promise<boolean | null> {
  const zoneId = env.CF_ZONE_ID?.trim()
  const token = env.CF_CACHE_PURGE_TOKEN?.trim()
  if (!zoneId || !token) {
    return null
  }
  if (!ZONE_ID_RE.test(zoneId)) {
    return false
  }

  let normalizedUrl: string
  try {
    const parsed = new URL(publicUrl)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false
    }
    normalizedUrl = parsed.toString()
  } catch {
    return false
  }

  const fetchImpl = options?.fetch ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? PURGE_TIMEOUT_MS
  const controller = new AbortController()
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null

  try {
    const response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ files: [normalizedUrl] }),
        signal: controller.signal,
      }
    )

    if (!response.ok) {
      return false
    }

    const payload = (await response.json().catch(() => null)) as {
      success?: unknown
    } | null
    return payload?.success === true
  } catch {
    return false
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

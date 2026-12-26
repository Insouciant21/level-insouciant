import type { Env } from "./env"

const ZONE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const PURGE_TIMEOUT_MS = 8_000
const INITIAL_RETRY_DELAY_MS = 5 * 60 * 1000
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000
const MAX_CDN_PURGE_ATTEMPTS = 48

/**
 * Best-effort Cloudflare Zone exact-URL CDN cache purge after R2 object deletion.
 * Note: Cloudflare automatically purges all `/cdn-cgi/image/...` transformed variants
 * when the original source URL is purged, and rejects purging `/cdn-cgi/` paths directly.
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

export async function enqueueFailedCdnPurge(
  env: Pick<Env, "DB">,
  publicUrl: string,
  now: Date = new Date()
): Promise<void> {
  const nowIso = now.toISOString()
  const nextRetryIso = new Date(
    now.getTime() + INITIAL_RETRY_DELAY_MS
  ).toISOString()
  await env.DB.prepare(
    `INSERT INTO cdn_purge_queue (url, attempts, next_retry_at, created_at, updated_at)
     VALUES (?, 0, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET
       next_retry_at = excluded.next_retry_at,
       updated_at = excluded.updated_at`
  )
    .bind(publicUrl, nextRetryIso, nowIso, nowIso)
    .run()
    .catch(() => undefined)
}

/**
 * Runs best-effort exact-URL CDN cache purge for the original image URL
 * (which also purges all Cloudflare Image Transformations variants) and
 * persists failed attempts in `cdn_purge_queue` for cron retries.
 */
export async function purgeCdnCacheUrlWithRetryQueue(
  env: Pick<Env, "DB" | "CF_ZONE_ID" | "CF_CACHE_PURGE_TOKEN">,
  publicUrl: string,
  now: Date = new Date(),
  options?: {
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  }
): Promise<boolean | null> {
  const result = await purgeCdnCacheUrl(env, publicUrl, options)
  if (result === false) {
    await enqueueFailedCdnPurge(env, publicUrl, now)
  } else if (result === true) {
    await env.DB.prepare(`DELETE FROM cdn_purge_queue WHERE url = ?`)
      .bind(publicUrl)
      .run()
      .catch(() => undefined)
  }
  return result
}

type CdnPurgeQueueRow = {
  url: string
  attempts: number
}

export async function retryQueuedCdnPurges(
  env: Pick<Env, "DB" | "CF_ZONE_ID" | "CF_CACHE_PURGE_TOKEN">,
  now: Date = new Date(),
  options?: {
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  }
): Promise<number> {
  if (!env.CF_ZONE_ID?.trim() || !env.CF_CACHE_PURGE_TOKEN?.trim()) {
    return 0
  }

  const nowIso = now.toISOString()
  let rows: CdnPurgeQueueRow[] = []
  try {
    const res = await env.DB.prepare(
      `SELECT url, attempts FROM cdn_purge_queue
       WHERE next_retry_at <= ?
       ORDER BY next_retry_at ASC
       LIMIT 25`
    )
      .bind(nowIso)
      .all<CdnPurgeQueueRow>()
    rows = res.results ?? []
  } catch {
    return 0
  }

  let succeeded = 0
  const CONCURRENCY = 5
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const slice = rows.slice(i, i + CONCURRENCY)
    const outcomes = await Promise.all(
      slice.map(async (row) => {
        const result = await purgeCdnCacheUrl(env, row.url, options)
        return { row, result }
      })
    )

    for (const { row, result } of outcomes) {
      if (result === true) {
        await env.DB.prepare(`DELETE FROM cdn_purge_queue WHERE url = ?`)
          .bind(row.url)
          .run()
          .catch(() => undefined)
        succeeded += 1
      } else if (result === false) {
        const nextAttempts = row.attempts + 1
        if (nextAttempts >= MAX_CDN_PURGE_ATTEMPTS) {
          await env.DB.prepare(`DELETE FROM cdn_purge_queue WHERE url = ?`)
            .bind(row.url)
            .run()
            .catch(() => undefined)
        } else {
          const delayMs = Math.min(
            MAX_RETRY_DELAY_MS,
            INITIAL_RETRY_DELAY_MS * 2 ** Math.min(row.attempts, 4)
          )
          const nextRetryIso = new Date(now.getTime() + delayMs).toISOString()
          await env.DB.prepare(
            `UPDATE cdn_purge_queue
             SET attempts = ?, next_retry_at = ?, updated_at = ?
             WHERE url = ?`
          )
            .bind(nextAttempts, nextRetryIso, nowIso, row.url)
            .run()
            .catch(() => undefined)
        }
      }
    }
  }

  return succeeded
}

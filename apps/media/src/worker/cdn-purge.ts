import { buildCdnPurgeUrls } from "@level-insouciant/media-client"

import { isImageTransformsEnabled, type Env } from "./env"

const ZONE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const PURGE_TIMEOUT_MS = 8_000
const INITIAL_RETRY_DELAY_MS = 5 * 60 * 1000
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000
const MAX_CDN_PURGE_ATTEMPTS = 48

/**
 * Best-effort Cloudflare Zone exact-URL CDN cache purge after R2 object deletion.
 * Returns:
 *   - `null` when CF_ZONE_ID / CF_CACHE_PURGE_TOKEN are not configured
 *   - `true` when Cloudflare confirmed cache purge success
 *   - `false` when purge failed or timed out (caller must NOT roll back R2 deletion)
 */
export async function purgeCdnCacheUrls(
  env: Pick<Env, "CF_ZONE_ID" | "CF_CACHE_PURGE_TOKEN">,
  publicUrls: readonly string[],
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

  const normalizedUrls: string[] = []
  for (const rawUrl of publicUrls) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return false
      }
      const normalized = parsed.toString()
      if (!normalizedUrls.includes(normalized)) {
        normalizedUrls.push(normalized)
      }
    } catch {
      return false
    }
  }

  if (normalizedUrls.length === 0) {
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
        body: JSON.stringify({ files: normalizedUrls }),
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

export async function purgeCdnCacheUrl(
  env: Pick<Env, "CF_ZONE_ID" | "CF_CACHE_PURGE_TOKEN">,
  publicUrl: string,
  options?: {
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  }
): Promise<boolean | null> {
  return purgeCdnCacheUrls(env, [publicUrl], options)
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
 * Runs best-effort exact-URL CDN cache purge and persists failed attempts in
 * `cdn_purge_queue` so cron reconciliation retries them without touching the
 * already-finalized R2 deletion, D1 DELETED tombstone, or PURGED event.
 */
export async function purgeCdnCacheUrlWithRetryQueue(
  env: Pick<
    Env,
    "DB" | "CF_ZONE_ID" | "CF_CACHE_PURGE_TOKEN" | "IMAGE_TRANSFORMS_ENABLED"
  > & { PUBLIC_BASE_URL?: string },
  publicUrl: string,
  now: Date = new Date(),
  options?: {
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  }
): Promise<boolean | null> {
  const urls = buildCdnPurgeUrls(publicUrl, {
    includeTransforms: isImageTransformsEnabled(env),
    publicBaseUrl: env.PUBLIC_BASE_URL,
  })
  const targetUrls = urls.length > 0 ? urls : [publicUrl]
  const result = await purgeCdnCacheUrls(env, targetUrls, options)
  if (result === false) {
    for (const url of targetUrls) {
      await enqueueFailedCdnPurge(env, url, now)
    }
  } else if (result === true) {
    for (const url of targetUrls) {
      await env.DB.prepare(`DELETE FROM cdn_purge_queue WHERE url = ?`)
        .bind(url)
        .run()
        .catch(() => undefined)
    }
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

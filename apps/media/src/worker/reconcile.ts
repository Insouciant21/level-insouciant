import {
  buildPublicUrl,
  MAX_DIMENSION_PROBE_BYTES,
  normalizeSearchText,
  parseImageDimensions,
  validateImageSignature,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import { commitUploadedAssetAtomically } from "./asset-service"
import {
  purgeCdnCacheUrlWithRetryQueue,
  retryQueuedCdnPurges,
} from "./cdn-purge"
import { bytesToHex, createId } from "./crypto"
import {
  buildInsertEventStmt,
  toAssetDto,
  type AssetRow,
  type UploadSessionRow,
} from "./db"
import type { Env } from "./env"

const RECHECK_WINDOW_MS = 15 * 60 * 1000
const CLEANUP_BACKOFF_MS = 10 * 60 * 1000

async function verifyR2ObjectForSession(
  bucket: R2Bucket,
  session: UploadSessionRow,
  head: R2Object
): Promise<
  | {
      status: "valid"
      width: number | null
      height: number | null
      sha256: string
    }
  | { status: "invalid" }
  | { status: "read_error" }
> {
  if (head.size !== session.expected_size) return { status: "invalid" }
  if (head.httpMetadata?.contentType !== session.mime_type) {
    return { status: "invalid" }
  }
  if (head.customMetadata?.sessionId !== session.id) {
    return { status: "invalid" }
  }

  if (head.size <= 0) return { status: "invalid" }

  let obj: R2ObjectBody | null
  try {
    obj = await bucket.get(session.object_key)
  } catch {
    return { status: "read_error" }
  }
  if (!obj) return { status: "read_error" }

  const probeLimit = Math.min(head.size, MAX_DIMENSION_PROBE_BYTES)
  const probeBuffer = new Uint8Array(probeLimit)
  let probeFilled = 0
  let totalRead = 0

  const digestStream = new crypto.DigestStream("SHA-256")
  const digestWriter = digestStream.getWriter()
  void digestStream.digest.catch(() => undefined)
  const reader = obj.body.getReader()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalRead += value.byteLength
      if (probeFilled < probeLimit) {
        const take = Math.min(probeLimit - probeFilled, value.byteLength)
        probeBuffer.set(value.subarray(0, take), probeFilled)
        probeFilled += take
      }
      await digestWriter.write(value)
    }
    await digestWriter.close()
  } catch {
    await reader.cancel().catch(() => undefined)
    await digestWriter.abort().catch(() => undefined)
    return { status: "read_error" }
  } finally {
    reader.releaseLock()
  }

  if (totalRead !== session.expected_size) {
    return { status: "invalid" }
  }

  try {
    const mime = session.mime_type as AcceptedImageMime
    const probeSlice = probeBuffer.subarray(0, probeFilled)
    validateImageSignature(probeSlice, mime)
    const dims = parseImageDimensions(probeSlice, mime)
    const digestBuf = await digestStream.digest
    const sha256 = bytesToHex(new Uint8Array(digestBuf))
    if (session.expected_sha256 && sha256 !== session.expected_sha256) {
      return { status: "invalid" }
    }
    return {
      status: "valid",
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      sha256,
    }
  } catch {
    return { status: "invalid" }
  }
}

export async function reconcileStaleUploadSessions(
  env: Env,
  now: Date = new Date()
): Promise<{
  recovered: number
  expired: number
  failed: number
  purged: number
}> {
  const nowIso = now.toISOString()
  const graceCutoffIso = new Date(now.getTime() - 2 * 60 * 1000).toISOString()
  const recheckAtIso = new Date(now.getTime() + RECHECK_WINDOW_MS).toISOString()
  const cleanupBackoffIso = new Date(
    now.getTime() + CLEANUP_BACKOFF_MS
  ).toISOString()

  const [pendingRes, uploadingRes, cleanupRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT * FROM upload_sessions
       WHERE status = 'PENDING' AND expires_at < ?
       ORDER BY expires_at ASC
       LIMIT 25`
    ).bind(nowIso),
    env.DB.prepare(
      `SELECT * FROM upload_sessions
       WHERE status = 'UPLOADING' AND (
         (lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
         OR (lease_expires_at IS NULL AND expires_at < ?)
       )
       ORDER BY COALESCE(lease_expires_at, expires_at) ASC
       LIMIT 25`
    ).bind(nowIso, graceCutoffIso),
    env.DB.prepare(
      `SELECT * FROM upload_sessions
       WHERE status = 'CLEANUP_PENDING'
         AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
       ORDER BY COALESCE(lease_expires_at, updated_at) ASC
       LIMIT 25`
    ).bind(nowIso),
  ])

  const pendingSessions = (pendingRes?.results ?? []) as UploadSessionRow[]
  const uploadingSessions = (uploadingRes?.results ?? []) as UploadSessionRow[]
  const cleanupSessions = (cleanupRes?.results ?? []) as UploadSessionRow[]

  let recovered = 0
  let expired = 0
  let failed = 0

  for (const session of pendingSessions) {
    const res = await env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'EXPIRED', updated_at = ?
       WHERE id = ? AND status = 'PENDING'`
    )
      .bind(nowIso, session.id)
      .run()
    if ((res.meta?.changes ?? 0) > 0) {
      expired += 1
    }
  }

  for (const session of uploadingSessions) {
    const expectedLease = session.lease_expires_at ?? ""
    const expectedError = session.error_code ?? ""

    let head: R2Object | null
    try {
      head = await env.BUCKET.head(session.object_key)
    } catch {
      // Transient R2 read error: back off without counting as an empty HEAD or aborting the batch.
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'
           AND updated_at = ? AND COALESCE(lease_expires_at, '') = ?`
      )
        .bind(
          cleanupBackoffIso,
          nowIso,
          session.id,
          session.updated_at,
          expectedLease
        )
        .run()
        .catch(() => undefined)
      continue
    }

    if (!head) {
      // CAS against updated_at, lease_expires_at, and error_code so a stale empty HEAD
      // can NEVER overwrite a lease renewed concurrently by an in-flight PUT / buffered upload.
      if (session.error_code !== "RECONCILE_HEAD_MISS_1") {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET error_code = 'RECONCILE_HEAD_MISS_1', lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'
             AND updated_at = ?
             AND COALESCE(lease_expires_at, '') = ?
             AND COALESCE(error_code, '') = ?`
        )
          .bind(
            recheckAtIso,
            nowIso,
            session.id,
            session.updated_at,
            expectedLease,
            expectedError
          )
          .run()
        continue
      }

      const res = await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'
           AND error_code = 'RECONCILE_HEAD_MISS_1'
           AND updated_at = ?
           AND COALESCE(lease_expires_at, '') = ?`
      )
        .bind(nowIso, session.id, session.updated_at, expectedLease)
        .run()
      if ((res.meta?.changes ?? 0) > 0) {
        failed += 1
      }
      continue
    }

    const verification = await verifyR2ObjectForSession(
      env.BUCKET,
      session,
      head
    )

    if (verification.status === "read_error") {
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'
           AND updated_at = ? AND COALESCE(lease_expires_at, '') = ?`
      )
        .bind(
          cleanupBackoffIso,
          nowIso,
          session.id,
          session.updated_at,
          expectedLease
        )
        .run()
        .catch(() => undefined)
      continue
    }

    if (verification.status === "valid") {
      const publicUrl = buildPublicUrl(env.PUBLIC_BASE_URL, session.object_key)
      const searchText = normalizeSearchText(
        session.display_name,
        session.original_filename
      )
      const assetDto: MediaAssetDto = {
        id: session.asset_id,
        displayName: session.display_name,
        objectKey: session.object_key,
        publicUrl,
        originalFilename: session.original_filename,
        mimeType: session.mime_type as AcceptedImageMime,
        sizeBytes: head.size,
        width: verification.width,
        height: verification.height,
        sha256: verification.sha256,
        etag: head.etag,
        status: "ACTIVE",
        version: 1,
        createdBy: session.created_by,
        createdAt: nowIso,
        updatedAt: nowIso,
        trashedAt: null,
        deletedAt: null,
      }

      const commit = await commitUploadedAssetAtomically(env, {
        sessionId: session.id,
        tempObjectKey: session.object_key,
        asset: assetDto,
        sha256: verification.sha256,
        expectedSha256: session.expected_sha256,
        searchText,
        canReadAllAssets: session.allow_cross_owner_dedup === 1,
        completedAt: nowIso,
      })

      if (commit.outcome === "created" || commit.outcome === "deduplicated") {
        recovered += 1
      } else if (commit.outcome === "hash_mismatch") {
        failed += 1
      }
    } else {
      let deleteFailed = false
      if (head.customMetadata?.sessionId === session.id) {
        try {
          await env.BUCKET.delete(session.object_key)
        } catch {
          deleteFailed = true
        }
      }

      if (deleteFailed) {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'CLEANUP_PENDING', error_code = COALESCE(error_code, 'MEDIA_REQUEST_FAILED'),
               lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        )
          .bind(cleanupBackoffIso, nowIso, session.id)
          .run()
        continue
      }

      const res = await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'INVALID_MEDIA_SIGNATURE', updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'`
      )
        .bind(nowIso, session.id)
        .run()
      if ((res.meta?.changes ?? 0) > 0) {
        failed += 1
      }
    }
  }

  for (const session of cleanupSessions) {
    const expectedLease = session.lease_expires_at ?? ""
    const expectedError = session.error_code ?? ""

    let head: R2Object | null
    try {
      head = await env.BUCKET.head(session.object_key)
    } catch {
      // Back off this single cleanup item and continue processing remaining cleanups and purges.
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'CLEANUP_PENDING'
           AND updated_at = ? AND COALESCE(lease_expires_at, '') = ?`
      )
        .bind(
          cleanupBackoffIso,
          nowIso,
          session.id,
          session.updated_at,
          expectedLease
        )
        .run()
        .catch(() => undefined)
      continue
    }

    if (!head) {
      if (session.error_code !== "CLEANUP_HEAD_MISS_1") {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET error_code = 'CLEANUP_HEAD_MISS_1', lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'CLEANUP_PENDING'
             AND updated_at = ?
             AND COALESCE(lease_expires_at, '') = ?
             AND COALESCE(error_code, '') = ?`
        )
          .bind(
            recheckAtIso,
            nowIso,
            session.id,
            session.updated_at,
            expectedLease,
            expectedError
          )
          .run()
        continue
      }
      const res = await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'CLEANUP_PENDING'
           AND error_code = 'CLEANUP_HEAD_MISS_1'
           AND updated_at = ?
           AND COALESCE(lease_expires_at, '') = ?`
      )
        .bind(nowIso, session.id, session.updated_at, expectedLease)
        .run()
      if ((res.meta?.changes ?? 0) > 0) {
        failed += 1
      }
      continue
    }

    if (head.customMetadata?.sessionId === session.id) {
      try {
        await env.BUCKET.delete(session.object_key)
      } catch {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'CLEANUP_PENDING'`
        )
          .bind(cleanupBackoffIso, nowIso, session.id)
          .run()
        continue
      }
    }

    const res = await env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'FAILED', error_code = COALESCE(error_code, 'MEDIA_UPLOAD_EXPIRED'), updated_at = ?
       WHERE id = ? AND status = 'CLEANUP_PENDING'`
    )
      .bind(nowIso, session.id)
      .run()
    if ((res.meta?.changes ?? 0) > 0) {
      failed += 1
    }
  }

  // Reconcile both expired PURGING leases and retryable PURGE_FAILED assets.
  const { results: stalePurges } = await env.DB.prepare(
    `SELECT * FROM assets
     WHERE (status = 'PURGING' AND (
             (purge_lease_expires_at IS NOT NULL AND purge_lease_expires_at <= ?)
             OR (purge_lease_expires_at IS NULL AND updated_at < ?)
           ))
        OR (status = 'PURGE_FAILED' AND updated_at < ?)
     ORDER BY updated_at ASC
     LIMIT 25`
  )
    .bind(nowIso, graceCutoffIso, graceCutoffIso)
    .all<AssetRow>()

  let purged = 0
  const urlsToPurgeCdn: string[] = []
  try {
    for (const row of stalePurges) {
      const itemNow = new Date()
      const itemNowIso = itemNow.toISOString()
      const claimToken = createId()
      const leaseExpiresAt = new Date(
        itemNow.getTime() + 2 * 60 * 1000
      ).toISOString()

      const claim = await env.DB.prepare(
        `UPDATE assets
         SET status = 'PURGING', claim_token = ?, purge_lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND version = ?
           AND (
             status = 'PURGE_FAILED'
             OR (status = 'PURGING' AND (purge_lease_expires_at IS NULL OR purge_lease_expires_at <= ?))
           )`
      )
        .bind(
          claimToken,
          leaseExpiresAt,
          itemNowIso,
          row.id,
          row.version,
          itemNowIso
        )
        .run()

      if ((claim.meta?.changes ?? 0) === 0) {
        continue
      }

      try {
        await env.BUCKET.delete(row.object_key)
      } catch {
        await env.DB.prepare(
          `UPDATE assets
           SET status = 'PURGE_FAILED', purge_lease_expires_at = NULL, updated_at = ?
           WHERE id = ? AND claim_token = ? AND status = 'PURGING'`
        )
          .bind(new Date().toISOString(), row.id, claimToken)
          .run()
          .catch(() => undefined)
        continue
      }

      const finalizedIso = new Date().toISOString()
      const nextVersion = row.version + 1
      const tombstone: MediaAssetDto = {
        ...toAssetDto(row),
        status: "DELETED",
        version: nextVersion,
        updatedAt: finalizedIso,
        deletedAt: finalizedIso,
      }

      const [finalizeRes] = await env.DB.batch([
        env.DB.prepare(
          `UPDATE assets
           SET status = 'DELETED', deleted_at = ?, claim_token = NULL, purge_lease_expires_at = NULL, version = ?, updated_at = ?
           WHERE id = ? AND version = ? AND claim_token = ? AND status = 'PURGING'`
        ).bind(
          finalizedIso,
          nextVersion,
          finalizedIso,
          row.id,
          row.version,
          claimToken
        ),
        buildInsertEventStmt(
          env.DB,
          {
            assetId: row.id,
            assetVersion: nextVersion,
            eventType: "PURGED",
            payload: tombstone,
            createdAt: finalizedIso,
          },
          { onlyIfUpdated: true }
        ),
      ])

      if ((finalizeRes?.meta?.changes ?? 0) > 0) {
        urlsToPurgeCdn.push(row.public_url)
        purged += 1
      }
    }
  } finally {
    // Always flush best-effort CDN cache purges for already-finalized tombstones
    // even if a subsequent D1 write throws, without consuming earlier purge leases.
    const CDN_PURGE_CONCURRENCY = 5
    for (let i = 0; i < urlsToPurgeCdn.length; i += CDN_PURGE_CONCURRENCY) {
      const slice = urlsToPurgeCdn.slice(i, i + CDN_PURGE_CONCURRENCY)
      await Promise.allSettled(
        slice.map((url) => purgeCdnCacheUrlWithRetryQueue(env, url, now))
      )
    }
  }

  // Clean up redundant temporary R2 objects left behind by atomic deduplication
  try {
    const { results: dedupCleanups } = await env.DB.prepare(
      `SELECT u.id, u.cleanup_object_key
       FROM upload_sessions u
       WHERE u.cleanup_object_key IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.object_key = u.cleanup_object_key)
       LIMIT 25`
    ).all<{ id: string; cleanup_object_key: string }>()

    for (const row of dedupCleanups ?? []) {
      try {
        await env.BUCKET.delete(row.cleanup_object_key)
        await env.DB.prepare(
          `UPDATE upload_sessions SET cleanup_object_key = NULL WHERE id = ?`
        )
          .bind(row.id)
          .run()
      } catch {
        // Retry on next reconciliation run
      }
    }
  } catch {
    // Non-fatal cleanup pass
  }

  // Retry previously failed CDN cache purges for already-finalized tombstones
  // without touching R2, D1 asset status, or PURGED events.
  await retryQueuedCdnPurges(env, now)

  return { recovered, expired, failed, purged }
}

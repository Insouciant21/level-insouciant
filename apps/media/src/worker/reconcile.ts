import {
  buildPublicUrl,
  normalizeSearchText,
  validateImageSignature,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import { createId } from "./crypto"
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
): Promise<boolean> {
  if (head.size !== session.expected_size) return false
  if (head.httpMetadata?.contentType !== session.mime_type) return false
  if (head.customMetadata?.sessionId !== session.id) return false

  const headerLength = Math.min(head.size, 64)
  if (headerLength <= 0) return false

  const ranged = await bucket.get(session.object_key, {
    range: { offset: 0, length: headerLength },
  })
  if (!ranged) return false

  const headerBytes = new Uint8Array(await ranged.arrayBuffer())
  try {
    validateImageSignature(headerBytes, session.mime_type as AcceptedImageMime)
    return true
  } catch {
    return false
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

  // Separate bounded batches prevent failing cleanups from starving PENDING or UPLOADING sessions.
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
    const head = await env.BUCKET.head(session.object_key)

    if (!head) {
      // Never finalize FAILED on a single empty HEAD — an in-flight R2 write whose ack was lost
      // may land shortly after. Require one full re-check window before terminal FAILED.
      if (session.error_code !== "RECONCILE_HEAD_MISS_1") {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET error_code = 'RECONCILE_HEAD_MISS_1', lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        )
          .bind(recheckAtIso, nowIso, session.id)
          .run()
        continue
      }

      const res = await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'`
      )
        .bind(nowIso, session.id)
        .run()
      if ((res.meta?.changes ?? 0) > 0) {
        failed += 1
      }
      continue
    }

    const validObject = await verifyR2ObjectForSession(
      env.BUCKET,
      session,
      head
    )

    if (validObject) {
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
        etag: head.etag,
        status: "ACTIVE",
        version: 1,
        createdBy: session.created_by,
        createdAt: nowIso,
        updatedAt: nowIso,
        trashedAt: null,
        deletedAt: null,
      }

      const [sessionClaimRes] = await env.DB.batch([
        env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        ).bind(nowIso, session.id),
        env.DB.prepare(
          `INSERT OR IGNORE INTO assets (
            id, display_name, object_key, public_url, original_filename,
            mime_type, size_bytes, etag, status, version, search_text,
            created_by, created_at, updated_at
          ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, ?
          WHERE changes() = 1`
        ).bind(
          assetDto.id,
          assetDto.displayName,
          assetDto.objectKey,
          assetDto.publicUrl,
          assetDto.originalFilename,
          assetDto.mimeType,
          assetDto.sizeBytes,
          assetDto.etag,
          searchText,
          assetDto.createdBy,
          assetDto.createdAt,
          assetDto.updatedAt
        ),
        buildInsertEventStmt(
          env.DB,
          {
            assetId: assetDto.id,
            assetVersion: 1,
            eventType: "CREATED",
            payload: assetDto,
            createdAt: nowIso,
          },
          { onlyIfUpdated: true }
        ),
      ])

      if ((sessionClaimRes?.meta?.changes ?? 0) > 0) {
        recovered += 1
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
    const head = await env.BUCKET.head(session.object_key)
    if (!head) {
      if (session.error_code !== "CLEANUP_HEAD_MISS_1") {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET error_code = 'CLEANUP_HEAD_MISS_1', lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'CLEANUP_PENDING'`
        )
          .bind(recheckAtIso, nowIso, session.id)
          .run()
        continue
      }
      const res = await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'CLEANUP_PENDING'`
      )
        .bind(nowIso, session.id)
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
        // Back off next retry so failing cleanups do not starve the queue.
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
  for (const row of stalePurges) {
    const claimToken = createId()
    const leaseExpiresAt = new Date(now.getTime() + 2 * 60 * 1000).toISOString()

    const claim = await env.DB.prepare(
      `UPDATE assets
       SET status = 'PURGING', claim_token = ?, purge_lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND version = ?
         AND (
           status = 'PURGE_FAILED'
           OR (status = 'PURGING' AND (purge_lease_expires_at IS NULL OR purge_lease_expires_at <= ?))
         )`
    )
      .bind(claimToken, leaseExpiresAt, nowIso, row.id, row.version, nowIso)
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
        .bind(nowIso, row.id, claimToken)
        .run()
        .catch(() => undefined)
      continue
    }

    const nextVersion = row.version + 1
    const tombstone: MediaAssetDto = {
      ...toAssetDto(row),
      status: "DELETED",
      version: nextVersion,
      updatedAt: nowIso,
      deletedAt: nowIso,
    }

    const [finalizeRes] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE assets
         SET status = 'DELETED', deleted_at = ?, claim_token = NULL, purge_lease_expires_at = NULL, version = ?, updated_at = ?
         WHERE id = ? AND version = ? AND claim_token = ? AND status = 'PURGING'`
      ).bind(nowIso, nextVersion, nowIso, row.id, row.version, claimToken),
      buildInsertEventStmt(
        env.DB,
        {
          assetId: row.id,
          assetVersion: nextVersion,
          eventType: "PURGED",
          payload: tombstone,
          createdAt: nowIso,
        },
        { onlyIfUpdated: true }
      ),
    ])

    if ((finalizeRes?.meta?.changes ?? 0) > 0) {
      purged += 1
    }
  }

  return { recovered, expired, failed, purged }
}

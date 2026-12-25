import {
  buildPublicUrl,
  normalizeSearchText,
  validateImageSignature,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import {
  buildInsertEventStmt,
  toAssetDto,
  type AssetRow,
  type UploadSessionRow,
} from "./db"
import type { Env } from "./env"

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

  const { results } = await env.DB.prepare(
    `SELECT * FROM upload_sessions
     WHERE (status = 'PENDING' AND expires_at < ?)
        OR (status = 'UPLOADING' AND expires_at < ?)
     ORDER BY expires_at ASC
     LIMIT 50`
  )
    .bind(nowIso, graceCutoffIso)
    .all<UploadSessionRow>()

  let recovered = 0
  let expired = 0
  let failed = 0

  for (const session of results) {
    if (session.status === "PENDING") {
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
      continue
    }

    const head = await env.BUCKET.head(session.object_key)
    const validObject = head
      ? await verifyR2ObjectForSession(env.BUCKET, session, head)
      : false

    if (head && validObject) {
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

      const [insertRes] = await env.DB.batch([
        env.DB.prepare(
          `INSERT OR IGNORE INTO assets (
            id, display_name, object_key, public_url, original_filename,
            mime_type, size_bytes, etag, status, version, search_text,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, ?)`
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
        env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        ).bind(nowIso, session.id),
      ])

      if ((insertRes?.meta?.changes ?? 0) > 0) {
        recovered += 1
      }
    } else {
      if (head && head.customMetadata?.sessionId === session.id) {
        await env.BUCKET.delete(session.object_key).catch(() => undefined)
      }
      const res = await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = COALESCE(error_code, 'MEDIA_UPLOAD_EXPIRED'), updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'`
      )
        .bind(nowIso, session.id)
        .run()
      if ((res.meta?.changes ?? 0) > 0) {
        failed += 1
      }
    }
  }

  // Reconcile stale PURGING assets whose R2 delete succeeded but D1 commit was lost.
  const { results: stalePurges } = await env.DB.prepare(
    `SELECT * FROM assets
     WHERE status = 'PURGING' AND updated_at < ?
     ORDER BY updated_at ASC
     LIMIT 25`
  )
    .bind(graceCutoffIso)
    .all<AssetRow>()

  let purged = 0
  for (const row of stalePurges) {
    try {
      await env.BUCKET.delete(row.object_key)
    } catch {
      await env.DB.prepare(
        `UPDATE assets SET status = 'PURGE_FAILED', updated_at = ? WHERE id = ? AND status = 'PURGING'`
      )
        .bind(nowIso, row.id)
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
         SET status = 'DELETED', deleted_at = ?, version = ?, updated_at = ?
         WHERE id = ? AND version = ? AND status = 'PURGING'`
      ).bind(nowIso, nextVersion, nowIso, row.id, row.version),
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

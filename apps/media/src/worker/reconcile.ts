import {
  buildPublicUrl,
  normalizeSearchText,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import { buildInsertEventStmt, type UploadSessionRow } from "./db"
import type { Env } from "./env"

export async function reconcileStaleUploadSessions(
  env: Env,
  now: Date = new Date()
): Promise<{ recovered: number; expired: number; failed: number }> {
  const nowIso = now.toISOString()
  // Allow a 2-minute grace window past expires_at before reconciling in-flight UPLOADING sessions.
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
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'PENDING'`
      )
        .bind(nowIso, session.id)
        .run()
      expired += 1
      continue
    }

    const head = await env.BUCKET.head(session.object_key)
    if (head && head.size === session.expected_size) {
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

      const existing = await env.DB.prepare(
        `SELECT id FROM assets WHERE id = ?`
      )
        .bind(session.asset_id)
        .first<{ id: string }>()

      if (existing) {
        await env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ?`
        )
          .bind(nowIso, session.id)
          .run()
      } else {
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO assets (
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
          env.DB.prepare(
            `UPDATE upload_sessions
             SET status = 'COMPLETED', error_code = NULL, updated_at = ?
             WHERE id = ?`
          ).bind(nowIso, session.id),
          buildInsertEventStmt(env.DB, {
            assetId: assetDto.id,
            assetVersion: 1,
            eventType: "CREATED",
            payload: assetDto,
            createdAt: nowIso,
          }),
        ])
      }
      recovered += 1
    } else {
      if (head) {
        await env.BUCKET.delete(session.object_key).catch(() => undefined)
      }
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'`
      )
        .bind(nowIso, session.id)
        .run()
      failed += 1
    }
  }

  return { recovered, expired, failed }
}

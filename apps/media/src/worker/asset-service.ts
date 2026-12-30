import {
  ACCEPTED_IMAGE_MIMES,
  buildPublicUrl,
  isValidPoolName,
  MAX_DIMENSION_PROBE_BYTES,
  MAX_MEDIA_FILE_SIZE,
  normalizeSearchText,
  parseImageDimensions,
  validateImageFileMetadata,
  validateImageSignature,
  type AcceptedImageMime,
  type MediaAssetDto,
  type MediaAssetListResponse,
  type MediaAssetSort,
  type MediaCdnPurgeQueueItem,
  type MediaFormatBreakdown,
  type MediaGcObjectSummary,
  type MediaGcStatus,
  type MediaPoolDto,
  type MediaPoolManagedBy,
  type MediaPoolRefSummary,
  type MediaPoolStorageBreakdown,
  type MediaStorageStats,
  type UnlinkMediaAssetResult,
  type UploadSessionDto,
} from "@level-insouciant/media-client"

import type { TokenPrincipal } from "./auth"
import {
  createId,
  createObjectKey,
  generateToken,
  normalizeSha256Hex,
  sha256Hex,
  sha256HexBytes,
} from "./crypto"
import {
  buildInsertEventStmt,
  toPoolAssetDto,
  toPoolDto,
  toUploadSessionDto,
  type MediaObjectRow,
  type PoolAssetJoinRow,
  type PoolRow,
  type UploadSessionRow,
} from "./db"
import {
  getCacheControl,
  getGcGraceSeconds,
  isGcEnabled,
  type Env,
} from "./env"

const UPLOAD_TTL_MS = 5 * 60 * 1000
const BUFFERED_LEASE_MS = 5 * 60 * 1000
const R2_FREE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024
const ACCEPTED_MIME_SET = new Set<string>(ACCEPTED_IMAGE_MIMES)
const DEFAULT_POOL = "default"

const POOL_ASSET_SELECT = `
  SELECT
    p.object_id,
    p.pool,
    pl.display_name AS pool_display_name,
    pl.managed_by AS pool_managed_by,
    (SELECT COUNT(*) FROM pool_assets r WHERE r.object_id = p.object_id AND r.status IN ('ACTIVE', 'TRASHED')) AS ref_count,
    p.display_name,
    o.object_key,
    o.public_url,
    p.original_filename,
    o.mime_type,
    o.size_bytes,
    o.width,
    o.height,
    o.sha256,
    o.etag,
    p.status,
    p.version,
    p.search_text,
    p.created_by,
    p.created_at,
    p.updated_at,
    p.trashed_at,
    p.removed_at
  FROM pool_assets p
  INNER JOIN media_objects o ON o.id = p.object_id
  INNER JOIN pools pl ON pl.name = p.pool
`

export class MediaAppError extends Error {
  readonly code: string
  readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 500 | 502

  constructor(
    code: string,
    status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 500 | 502
  ) {
    super(code)
    this.name = "MediaAppError"
    this.code = code
    this.status = status
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function listPoolsFromDb(env: Env): Promise<MediaPoolDto[]> {
  const { results } = await env.DB.prepare(
    `SELECT
       pl.name,
       pl.display_name,
       pl.managed_by,
       pl.created_at,
       COALESCE(SUM(CASE WHEN pa.status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active_count,
       COALESCE(SUM(CASE WHEN pa.status = 'TRASHED' THEN 1 ELSE 0 END), 0) AS trashed_count
     FROM pools pl
     LEFT JOIN pool_assets pa
       ON pa.pool = pl.name AND pa.status IN ('ACTIVE', 'TRASHED')
     GROUP BY pl.name
     ORDER BY CASE WHEN pl.name = 'default' THEN 0 ELSE 1 END, pl.created_at ASC, pl.name ASC`
  ).all<PoolRow>()

  return (results ?? []).map(toPoolDto)
}

export async function getPoolFromDb(
  env: Env,
  rawName: string
): Promise<MediaPoolDto> {
  const name = rawName.trim().toLowerCase()
  if (!name) {
    throw new MediaAppError("MEDIA_POOL_NOT_FOUND", 404)
  }

  const row = await env.DB.prepare(
    `SELECT
       pl.name,
       pl.display_name,
       pl.managed_by,
       pl.created_at,
       COALESCE(SUM(CASE WHEN pa.status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active_count,
       COALESCE(SUM(CASE WHEN pa.status = 'TRASHED' THEN 1 ELSE 0 END), 0) AS trashed_count
     FROM pools pl
     LEFT JOIN pool_assets pa
       ON pa.pool = pl.name AND pa.status IN ('ACTIVE', 'TRASHED')
     WHERE pl.name = ?
     GROUP BY pl.name`
  )
    .bind(name)
    .first<PoolRow>()

  if (!row) {
    throw new MediaAppError("MEDIA_POOL_NOT_FOUND", 404)
  }

  return toPoolDto(row)
}

export async function assertAdminManagedPool(
  env: Env,
  rawName: string
): Promise<MediaPoolDto> {
  const pool = await getPoolFromDb(env, rawName)
  if (pool.managedBy !== "admin") {
    throw new MediaAppError("MEDIA_POOL_EXTERNALLY_MANAGED", 403)
  }
  return pool
}

export async function createPoolInDb(
  env: Env,
  input: {
    name: string
    displayName: string
    managedBy?: string
  }
): Promise<MediaPoolDto> {
  const name = input.name.trim().toLowerCase()
  const displayName = input.displayName.trim()
  const managedBy = (input.managedBy?.trim().toLowerCase() || "admin") as string

  if (!isValidPoolName(name) || name === "all") {
    throw new MediaAppError("INVALID_MEDIA_POOL", 400)
  }
  if (!displayName || displayName.length > 60) {
    throw new MediaAppError("INVALID_MEDIA_POOL", 400)
  }
  if (managedBy !== "admin" && managedBy !== "external") {
    throw new MediaAppError("INVALID_MEDIA_POOL", 400)
  }

  const createdAt = new Date().toISOString()
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO pools (name, display_name, managed_by, created_at)
     VALUES (?, ?, ?, ?)`
  )
    .bind(name, displayName, managedBy, createdAt)
    .run()

  if ((res.meta?.changes ?? 0) === 0) {
    throw new MediaAppError("MEDIA_POOL_ALREADY_EXISTS", 409)
  }

  return {
    name,
    displayName,
    managedBy: managedBy as MediaPoolManagedBy,
    activeCount: 0,
    trashedCount: 0,
    createdAt,
  }
}

export async function updatePoolInDb(
  env: Env,
  rawName: string,
  input: {
    displayName?: string
    managedBy?: string
  }
): Promise<MediaPoolDto> {
  const existing = await getPoolFromDb(env, rawName)
  const nextDisplayName =
    input.displayName !== undefined
      ? input.displayName.trim()
      : existing.displayName
  const nextManagedBy =
    input.managedBy !== undefined
      ? input.managedBy.trim().toLowerCase()
      : existing.managedBy

  if (!nextDisplayName || nextDisplayName.length > 60) {
    throw new MediaAppError("INVALID_MEDIA_POOL", 400)
  }
  if (nextManagedBy !== "admin" && nextManagedBy !== "external") {
    throw new MediaAppError("INVALID_MEDIA_POOL", 400)
  }
  if (existing.name === DEFAULT_POOL && nextManagedBy !== "admin") {
    throw new MediaAppError("MEDIA_POOL_PROTECTED", 400)
  }

  await env.DB.prepare(
    `UPDATE pools SET display_name = ?, managed_by = ? WHERE name = ?`
  )
    .bind(nextDisplayName, nextManagedBy, existing.name)
    .run()

  return getPoolFromDb(env, existing.name)
}

export async function deletePoolInDb(
  env: Env,
  rawName: string
): Promise<{ name: string; deleted: true }> {
  const name = rawName.trim().toLowerCase()
  if (name === DEFAULT_POOL) {
    throw new MediaAppError("MEDIA_POOL_PROTECTED", 400)
  }

  const existing = await getPoolFromDb(env, name)

  const idleGuard = `
    NOT EXISTS (SELECT 1 FROM pool_assets WHERE pool = ? AND status IN ('ACTIVE', 'TRASHED'))
    AND NOT EXISTS (SELECT 1 FROM api_tokens WHERE pool = ? AND revoked_at IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM upload_sessions
      WHERE pool = ? AND (status IN ('PENDING', 'UPLOADING', 'CLEANUP_PENDING') OR cleanup_object_key IS NOT NULL)
    )
  `

  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM pool_assets WHERE pool = ? AND status = 'REMOVED' AND ${idleGuard}`
    ).bind(existing.name, existing.name, existing.name, existing.name),
    env.DB.prepare(
      `DELETE FROM asset_events WHERE pool = ? AND ${idleGuard}`
    ).bind(existing.name, existing.name, existing.name, existing.name),
    env.DB.prepare(
      `DELETE FROM upload_sessions
       WHERE pool = ? AND status NOT IN ('PENDING', 'UPLOADING', 'CLEANUP_PENDING')
         AND cleanup_object_key IS NULL
         AND ${idleGuard}`
    ).bind(existing.name, existing.name, existing.name, existing.name),
    env.DB.prepare(
      `DELETE FROM api_tokens WHERE pool = ? AND revoked_at IS NOT NULL AND ${idleGuard}`
    ).bind(existing.name, existing.name, existing.name, existing.name),
    env.DB.prepare(
      `DELETE FROM pools
       WHERE name = ?
         AND NOT EXISTS (SELECT 1 FROM pool_assets WHERE pool = ?)
         AND NOT EXISTS (SELECT 1 FROM api_tokens WHERE pool = ?)
         AND NOT EXISTS (SELECT 1 FROM upload_sessions WHERE pool = ?)`
    ).bind(existing.name, existing.name, existing.name, existing.name),
  ])

  const poolDeleteRes = results[4]
  if ((poolDeleteRes?.meta?.changes ?? 0) === 0) {
    throw new MediaAppError("MEDIA_POOL_IN_USE", 409)
  }

  return { name: existing.name, deleted: true }
}

type LiveDedupCandidate = {
  object_id: string
  object_key: string
  public_url: string
  mime_type: string
  size_bytes: number
  width: number | null
  height: number | null
  sha256: string | null
  etag: string | null
  pool_status: string | null
  pool_version: number | null
  pool_created_at: string | null
}

async function findLiveDedupCandidate(
  env: Env,
  input: {
    pool: string
    sha256: string
    sizeBytes: number
    mimeType: AcceptedImageMime
  }
): Promise<LiveDedupCandidate | null> {
  const row = await env.DB.prepare(
    `SELECT
       o.id AS object_id,
       o.object_key,
       o.public_url,
       o.mime_type,
       o.size_bytes,
       o.width,
       o.height,
       o.sha256,
       o.etag,
       p.status AS pool_status,
       p.version AS pool_version,
       p.created_at AS pool_created_at
     FROM media_objects o
     LEFT JOIN pool_assets p ON p.object_id = o.id AND p.pool = ?
     WHERE o.gc_state = 'LIVE'
       AND o.sha256 = ? AND o.size_bytes = ? AND o.mime_type = ?
       AND EXISTS (
         SELECT 1 FROM pool_assets r
         WHERE r.object_id = o.id AND r.status IN ('ACTIVE', 'TRASHED')
       )
     ORDER BY CASE WHEN p.status = 'ACTIVE' THEN 0 ELSE 1 END, o.created_at ASC, o.id ASC
     LIMIT 1`
  )
    .bind(input.pool, input.sha256, input.sizeBytes, input.mimeType)
    .first<LiveDedupCandidate>()

  return row ?? null
}

async function getPoolAssetRowOrNull(
  env: Env,
  pool: string,
  objectId: string
): Promise<PoolAssetJoinRow | null> {
  const row = await env.DB.prepare(
    `${POOL_ASSET_SELECT} WHERE p.object_id = ? AND p.pool = ?`
  )
    .bind(objectId, pool)
    .first<PoolAssetJoinRow>()
  return row ?? null
}

async function cleanupTempDedupObjectBestEffort(
  env: Env,
  sessionId: string,
  tempObjectKey: string
): Promise<void> {
  try {
    await env.BUCKET.delete(tempObjectKey)
    await env.DB.prepare(
      `UPDATE upload_sessions SET cleanup_object_key = NULL WHERE id = ?`
    )
      .bind(sessionId)
      .run()
      .catch(() => undefined)
  } catch {
    // Cron reconciliation will clean up `cleanup_object_key`.
  }
}

/**
 * Atomically commits a COMPLETED upload session in D1:
 *  - Deduplicates against any existing LIVE physical object across all pools (creating/restoring
 *    an independent `pool_assets` reference row in `input.pool` and scheduling temp R2 cleanup);
 *  - Or inserts a brand-new `media_objects` + `pool_assets` + `asset_events` atomically.
 *
 * Guarantees:
 *  1. Upload session ownership & LIVE object liveness are verified inside a single D1 transaction
 *     BEFORE any R2 deletion, eliminating races with background GC.
 *  2. Concurrent identical uploads across the same or different pools produce at most ONE LIVE
 *     `media_objects` row and at most ONE `pool_assets` row per pool.
 */
export async function commitUploadedAssetAtomically(
  env: Env,
  input: {
    sessionId: string
    pool: string
    tempObjectKey: string
    asset: MediaAssetDto
    sha256: string
    expectedSha256?: string | null
    searchText: string
    completedAt: string
  }
): Promise<
  | { outcome: "created"; asset: MediaAssetDto }
  | { outcome: "deduplicated"; asset: MediaAssetDto }
  | { outcome: "hash_mismatch" }
  | { outcome: "session_not_uploading" }
> {
  if (input.expectedSha256 && input.expectedSha256 !== input.sha256) {
    const backoffIso = new Date(Date.now() + 2 * 60 * 1000).toISOString()
    const claim = await env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'CLEANUP_PENDING', error_code = 'MEDIA_UPLOAD_CONFLICT',
           lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'UPLOADING'`
    )
      .bind(backoffIso, input.completedAt, input.sessionId)
      .run()

    if ((claim.meta?.changes ?? 0) === 0) {
      return { outcome: "session_not_uploading" }
    }

    try {
      await env.BUCKET.delete(input.tempObjectKey)
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_CONFLICT', updated_at = ?
         WHERE id = ? AND status = 'CLEANUP_PENDING'`
      )
        .bind(new Date().toISOString(), input.sessionId)
        .run()
        .catch(() => undefined)
    } catch {
      // Session remains CLEANUP_PENDING so cron reconciliation removes the temp R2 object.
    }

    return { outcome: "hash_mismatch" }
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidate = await findLiveDedupCandidate(env, {
      pool: input.pool,
      sha256: input.sha256,
      sizeBytes: input.asset.sizeBytes,
      mimeType: input.asset.mimeType,
    })

    if (candidate) {
      if (candidate.pool_status === "ACTIVE") {
        const [sessionRes] = await env.DB.batch([
          env.DB.prepare(
            `UPDATE upload_sessions
             SET status = 'COMPLETED',
                 asset_id = ?,
                 deduplicated = 1,
                 cleanup_object_key = ?,
                 error_code = NULL,
                 updated_at = ?
             WHERE id = ?
               AND status = 'UPLOADING'
               AND EXISTS (
                 SELECT 1
                 FROM media_objects o
                 INNER JOIN pool_assets p ON p.object_id = o.id AND p.pool = ?
                 WHERE o.id = ? AND o.gc_state = 'LIVE' AND p.status = 'ACTIVE'
               )`
          ).bind(
            candidate.object_id,
            input.tempObjectKey,
            input.completedAt,
            input.sessionId,
            input.pool,
            candidate.object_id
          ),
        ])

        if ((sessionRes?.meta?.changes ?? 0) === 1) {
          await cleanupTempDedupObjectBestEffort(
            env,
            input.sessionId,
            input.tempObjectKey
          )
          const winnerRow = await getPoolAssetRowOrNull(
            env,
            input.pool,
            candidate.object_id
          )
          if (winnerRow) {
            return { outcome: "deduplicated", asset: toPoolAssetDto(winnerRow) }
          }
          throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
        }
      } else {
        const isExistingRef =
          candidate.pool_status === "TRASHED" ||
          candidate.pool_status === "REMOVED"
        const nextVersion = isExistingRef
          ? (candidate.pool_version ?? 0) + 1
          : 1
        const eventType =
          candidate.pool_status === "TRASHED" ? "RESTORED" : "CREATED"
        const nextCreatedAt =
          candidate.pool_status === "TRASHED"
            ? (candidate.pool_created_at ?? input.completedAt)
            : input.completedAt
        const attachedDto: MediaAssetDto = {
          id: candidate.object_id,
          pool: input.pool,
          displayName: input.asset.displayName,
          objectKey: candidate.object_key,
          publicUrl: candidate.public_url,
          originalFilename: input.asset.originalFilename,
          mimeType: candidate.mime_type as AcceptedImageMime,
          sizeBytes: candidate.size_bytes,
          width: candidate.width ?? null,
          height: candidate.height ?? null,
          sha256: candidate.sha256 ?? input.sha256,
          etag: candidate.etag,
          status: "ACTIVE",
          version: nextVersion,
          createdBy: input.asset.createdBy,
          createdAt: nextCreatedAt,
          updatedAt: input.completedAt,
          trashedAt: null,
          deletedAt: null,
        }

        const batchResults = isExistingRef
          ? await env.DB.batch([
              env.DB.prepare(
                `UPDATE media_objects
                 SET unreferenced_at = NULL, updated_at = ?
                 WHERE id = ?
                   AND gc_state = 'LIVE'
                   AND EXISTS (SELECT 1 FROM upload_sessions WHERE id = ? AND status = 'UPLOADING')
                   AND EXISTS (
                     SELECT 1 FROM pool_assets
                     WHERE object_id = ? AND pool = ? AND version = ? AND status = ?
                   )`
              ).bind(
                input.completedAt,
                candidate.object_id,
                input.sessionId,
                candidate.object_id,
                input.pool,
                candidate.pool_version,
                candidate.pool_status
              ),
              env.DB.prepare(
                `UPDATE pool_assets
                 SET display_name = ?,
                     original_filename = ?,
                     search_text = ?,
                     status = 'ACTIVE',
                     version = ?,
                     created_by = ?,
                     created_at = ?,
                     updated_at = ?,
                     trashed_at = NULL,
                     removed_at = NULL
                 WHERE object_id = ? AND pool = ? AND version = ? AND status = ?
                   AND changes() = 1`
              ).bind(
                input.asset.displayName,
                input.asset.originalFilename,
                input.searchText,
                nextVersion,
                input.asset.createdBy,
                nextCreatedAt,
                input.completedAt,
                candidate.object_id,
                input.pool,
                candidate.pool_version,
                candidate.pool_status
              ),
              buildInsertEventStmt(
                env.DB,
                {
                  pool: input.pool,
                  assetId: candidate.object_id,
                  assetVersion: nextVersion,
                  eventType,
                  payload: attachedDto,
                  createdAt: input.completedAt,
                },
                { onlyIfUpdated: true }
              ),
              env.DB.prepare(
                `UPDATE upload_sessions
                 SET status = 'COMPLETED',
                     asset_id = ?,
                     deduplicated = 1,
                     cleanup_object_key = ?,
                     error_code = NULL,
                     updated_at = ?
                 WHERE id = ? AND status = 'UPLOADING' AND changes() = 1`
              ).bind(
                candidate.object_id,
                input.tempObjectKey,
                input.completedAt,
                input.sessionId
              ),
            ])
          : await env.DB.batch([
              env.DB.prepare(
                `UPDATE media_objects
                 SET unreferenced_at = NULL, updated_at = ?
                 WHERE id = ?
                   AND gc_state = 'LIVE'
                   AND EXISTS (SELECT 1 FROM upload_sessions WHERE id = ? AND status = 'UPLOADING')
                   AND NOT EXISTS (
                     SELECT 1 FROM pool_assets
                     WHERE object_id = ? AND pool = ?
                   )`
              ).bind(
                input.completedAt,
                candidate.object_id,
                input.sessionId,
                candidate.object_id,
                input.pool
              ),
              env.DB.prepare(
                `INSERT INTO pool_assets (
                  object_id, pool, display_name, original_filename, search_text,
                  status, version, created_by, created_at, updated_at, trashed_at, removed_at
                )
                SELECT ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, NULL, NULL
                WHERE changes() = 1`
              ).bind(
                candidate.object_id,
                input.pool,
                input.asset.displayName,
                input.asset.originalFilename,
                input.searchText,
                input.asset.createdBy,
                input.completedAt,
                input.completedAt
              ),
              buildInsertEventStmt(
                env.DB,
                {
                  pool: input.pool,
                  assetId: candidate.object_id,
                  assetVersion: 1,
                  eventType: "CREATED",
                  payload: attachedDto,
                  createdAt: input.completedAt,
                },
                { onlyIfUpdated: true }
              ),
              env.DB.prepare(
                `UPDATE upload_sessions
                 SET status = 'COMPLETED',
                     asset_id = ?,
                     deduplicated = 1,
                     cleanup_object_key = ?,
                     error_code = NULL,
                     updated_at = ?
                 WHERE id = ? AND status = 'UPLOADING' AND changes() = 1`
              ).bind(
                candidate.object_id,
                input.tempObjectKey,
                input.completedAt,
                input.sessionId
              ),
            ])

        if ((batchResults[3]?.meta?.changes ?? 0) === 1) {
          await cleanupTempDedupObjectBestEffort(
            env,
            input.sessionId,
            input.tempObjectKey
          )
          const fresh = await getPoolAssetRowOrNull(
            env,
            input.pool,
            candidate.object_id
          )
          return {
            outcome: "deduplicated",
            asset: fresh ? toPoolAssetDto(fresh) : attachedDto,
          }
        }
      }
    } else {
      const createdDto: MediaAssetDto = {
        ...input.asset,
        pool: input.pool,
        status: "ACTIVE",
        version: 1,
        trashedAt: null,
        deletedAt: null,
      }

      const [, , , sessionDoneRes] = await env.DB.batch([
        env.DB.prepare(
          `INSERT OR IGNORE INTO media_objects (
            id, object_key, public_url, mime_type, size_bytes, width, height, sha256, etag,
            gc_state, unreferenced_at, created_at, updated_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE', NULL, ?, ?
          WHERE EXISTS (SELECT 1 FROM upload_sessions WHERE id = ? AND status = 'UPLOADING')
            AND NOT EXISTS (
              SELECT 1 FROM media_objects o
              WHERE o.gc_state = 'LIVE'
                AND o.sha256 = ? AND o.size_bytes = ? AND o.mime_type = ?
                AND EXISTS (
                  SELECT 1 FROM pool_assets r
                  WHERE r.object_id = o.id AND r.status IN ('ACTIVE', 'TRASHED')
                )
            )`
        ).bind(
          createdDto.id,
          createdDto.objectKey,
          createdDto.publicUrl,
          createdDto.mimeType,
          createdDto.sizeBytes,
          createdDto.width ?? null,
          createdDto.height ?? null,
          input.sha256,
          createdDto.etag,
          createdDto.createdAt,
          createdDto.updatedAt,
          input.sessionId,
          input.sha256,
          createdDto.sizeBytes,
          createdDto.mimeType
        ),
        env.DB.prepare(
          `INSERT INTO pool_assets (
            object_id, pool, display_name, original_filename, search_text,
            status, version, created_by, created_at, updated_at
          )
          SELECT ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?
          WHERE changes() = 1`
        ).bind(
          createdDto.id,
          input.pool,
          createdDto.displayName,
          createdDto.originalFilename,
          input.searchText,
          createdDto.createdBy,
          createdDto.createdAt,
          createdDto.updatedAt
        ),
        buildInsertEventStmt(
          env.DB,
          {
            pool: input.pool,
            assetId: createdDto.id,
            assetVersion: 1,
            eventType: "CREATED",
            payload: createdDto,
            createdAt: input.completedAt,
          },
          { onlyIfUpdated: true }
        ),
        env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING' AND changes() = 1`
        ).bind(input.completedAt, input.sessionId),
      ])

      if ((sessionDoneRes?.meta?.changes ?? 0) === 1) {
        const fresh = await getPoolAssetRowOrNull(
          env,
          input.pool,
          createdDto.id
        )
        return {
          outcome: "created",
          asset: fresh ? toPoolAssetDto(fresh) : createdDto,
        }
      }
    }

    const latest = await env.DB.prepare(
      `SELECT status FROM upload_sessions WHERE id = ?`
    )
      .bind(input.sessionId)
      .first<{ status: string }>()
    if (!latest || latest.status !== "UPLOADING") {
      return { outcome: "session_not_uploading" }
    }
  }

  throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
}

/**
 * Unified upload session read authorization used by both REST GET and MCP get_upload_status:
 * - Must belong to the caller's pool
 * - `assets:read` can inspect any upload session in the same pool
 * - `uploads:delegate` or `assets:upload` can inspect ONLY sessions created by the same token
 */
export function canReadUploadSession(
  principal: TokenPrincipal,
  session: Pick<UploadSessionRow, "created_by" | "pool">
): boolean {
  if (session.pool !== principal.pool) {
    return false
  }
  if (principal.scopes.has("assets:read")) {
    return true
  }
  if (
    (principal.scopes.has("uploads:delegate") ||
      principal.scopes.has("assets:upload")) &&
    session.created_by === principal.tokenId
  ) {
    return true
  }
  return false
}

function resolvePoolOrderBy(sort?: string): string {
  switch (sort as MediaAssetSort | undefined) {
    case "created_asc":
      return "p.created_at ASC, p.object_id ASC"
    case "size_desc":
      return "o.size_bytes DESC, p.created_at DESC, p.object_id DESC"
    case "size_asc":
      return "o.size_bytes ASC, p.created_at DESC, p.object_id DESC"
    case "created_desc":
    default:
      return "p.created_at DESC, p.object_id DESC"
  }
}

function resolveObjectOrderBy(sort?: string): string {
  switch (sort as MediaAssetSort | undefined) {
    case "created_asc":
      return "o.created_at ASC, o.id ASC"
    case "size_desc":
      return "o.size_bytes DESC, o.created_at DESC, o.id DESC"
    case "size_asc":
      return "o.size_bytes ASC, o.created_at DESC, o.id DESC"
    case "created_desc":
    default:
      return "o.created_at DESC, o.id DESC"
  }
}

export async function listPoolAssetsFromDb(
  env: Env,
  input: {
    pool: string
    query?: string
    status?: string
    mimeType?: string
    sort?: string
    page?: number
    pageSize?: number
  }
): Promise<MediaAssetListResponse> {
  const query = input.query?.trim().toLowerCase() ?? ""
  const statusParam = input.status?.trim().toLowerCase() ?? "active"
  const mimeParam = input.mimeType?.trim().toLowerCase() ?? ""
  const orderBy = resolvePoolOrderBy(input.sort?.trim().toLowerCase())
  const page = Math.min(100_000, Math.max(1, Math.floor(input.page ?? 1)))
  const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 24)))

  const conditions: string[] = ["p.pool = ?"]
  const binds: unknown[] = [input.pool]

  if (statusParam === "trashed") {
    conditions.push("p.status = 'TRASHED'")
  } else if (statusParam === "all") {
    conditions.push("p.status IN ('ACTIVE', 'TRASHED')")
  } else {
    conditions.push("p.status = 'ACTIVE'")
  }

  if (mimeParam && ACCEPTED_MIME_SET.has(mimeParam)) {
    conditions.push("o.mime_type = ?")
    binds.push(mimeParam)
  }

  if (query) {
    conditions.push("instr(p.search_text, ?) > 0")
    binds.push(query)
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`
  const offset = (page - 1) * pageSize

  const [rowsResult, countResult] = await env.DB.batch([
    env.DB.prepare(
      `${POOL_ASSET_SELECT} ${whereClause}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    ).bind(...binds, pageSize, offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS total
       FROM pool_assets p
       INNER JOIN media_objects o ON o.id = p.object_id
       ${whereClause}`
    ).bind(...binds),
  ])

  const rows = (rowsResult?.results ?? []) as PoolAssetJoinRow[]
  const total = Number(
    (countResult?.results?.[0] as { total?: number } | undefined)?.total ?? 0
  )

  return {
    items: rows.map((row) => toPoolAssetDto(row)),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  }
}

type RefDetailRow = {
  object_id: string
  pool: string
  pool_display_name: string
  pool_managed_by: string
  display_name: string
  original_filename: string
  search_text: string
  status: string
  version: number
  created_by: string | null
  created_at: string
  updated_at: string
  trashed_at: string | null
}

function toPoolRefSummary(row: RefDetailRow): MediaPoolRefSummary {
  return {
    pool: row.pool,
    poolDisplayName: row.pool_display_name,
    poolManagedBy: (row.pool_managed_by === "external"
      ? "external"
      : "admin") as MediaPoolManagedBy,
    displayName: row.display_name,
    originalFilename: row.original_filename,
    status: row.status === "TRASHED" ? "TRASHED" : "ACTIVE",
    version: row.version,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trashedAt: row.trashed_at,
  }
}

/**
 * Deduplicated global view of LIVE physical objects for the Admin UI ("All Objects").
 * Each underlying R2 object appears at most once with its full `poolRefs` breakdown.
 */
export async function listAllAdminObjectsFromDb(
  env: Env,
  input: {
    query?: string
    mimeType?: string
    sort?: string
    includeTrashedOnly?: boolean
    page?: number
    pageSize?: number
  }
): Promise<MediaAssetListResponse> {
  const query = input.query?.trim().toLowerCase() ?? ""
  const mimeParam = input.mimeType?.trim().toLowerCase() ?? ""
  const orderBy = resolveObjectOrderBy(input.sort?.trim().toLowerCase())
  const page = Math.min(100_000, Math.max(1, Math.floor(input.page ?? 1)))
  const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 24)))
  const refStatusPredicate = input.includeTrashedOnly
    ? "p.status IN ('ACTIVE', 'TRASHED')"
    : "p.status = 'ACTIVE'"

  const conditions: string[] = ["o.gc_state = 'LIVE'"]
  const binds: unknown[] = []

  if (query) {
    conditions.push(
      `EXISTS (
        SELECT 1 FROM pool_assets p
        WHERE p.object_id = o.id AND ${refStatusPredicate} AND instr(p.search_text, ?) > 0
      )`
    )
    binds.push(query)
  } else {
    conditions.push(
      `EXISTS (
        SELECT 1 FROM pool_assets p
        WHERE p.object_id = o.id AND ${refStatusPredicate}
      )`
    )
  }

  if (mimeParam && ACCEPTED_MIME_SET.has(mimeParam)) {
    conditions.push("o.mime_type = ?")
    binds.push(mimeParam)
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`
  const offset = (page - 1) * pageSize

  const [objResult, countResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT o.* FROM media_objects o
       ${whereClause}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    ).bind(...binds, pageSize, offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS total FROM media_objects o ${whereClause}`
    ).bind(...binds),
  ])

  const objects = (objResult?.results ?? []) as MediaObjectRow[]
  const total = Number(
    (countResult?.results?.[0] as { total?: number } | undefined)?.total ?? 0
  )

  if (objects.length === 0) {
    return {
      items: [],
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    }
  }

  const placeholders = objects.map(() => "?").join(", ")
  const { results: refRows } = await env.DB.prepare(
    `SELECT
       p.object_id, p.pool, pl.display_name AS pool_display_name, pl.managed_by AS pool_managed_by,
       p.display_name, p.original_filename, p.search_text, p.status, p.version,
       p.created_by, p.created_at, p.updated_at, p.trashed_at
     FROM pool_assets p
     INNER JOIN pools pl ON pl.name = p.pool
     WHERE p.object_id IN (${placeholders})
       AND p.status IN ('ACTIVE', 'TRASHED')
     ORDER BY CASE WHEN p.status = 'ACTIVE' THEN 0 ELSE 1 END, p.created_at ASC, p.pool ASC`
  )
    .bind(...objects.map((o) => o.id))
    .all<RefDetailRow>()

  const refsByObjectId = new Map<string, RefDetailRow[]>()
  for (const ref of refRows ?? []) {
    const list = refsByObjectId.get(ref.object_id) ?? []
    list.push(ref)
    refsByObjectId.set(ref.object_id, list)
  }

  const items: MediaAssetDto[] = objects.flatMap((obj) => {
    const refs = refsByObjectId.get(obj.id) ?? []
    if (refs.length === 0) return []
    const primary =
      (query
        ? refs.find(
            (r) => r.status === "ACTIVE" && r.search_text.includes(query)
          )
        : undefined) ??
      refs.find((r) => r.status === "ACTIVE") ??
      refs[0]!

    return [
      {
        id: obj.id,
        pool: primary.pool,
        poolDisplayName: primary.pool_display_name,
        poolManagedBy: (primary.pool_managed_by === "external"
          ? "external"
          : "admin") as MediaPoolManagedBy,
        refCount: refs.length,
        poolRefs: refs.map(toPoolRefSummary),
        displayName: primary.display_name,
        objectKey: obj.object_key,
        publicUrl: obj.public_url,
        originalFilename: primary.original_filename,
        mimeType: obj.mime_type as AcceptedImageMime,
        sizeBytes: obj.size_bytes,
        width: typeof obj.width === "number" ? obj.width : null,
        height: typeof obj.height === "number" ? obj.height : null,
        sha256: typeof obj.sha256 === "string" ? obj.sha256 : null,
        etag: obj.etag,
        status: "ACTIVE",
        version: primary.version,
        createdBy: primary.created_by,
        createdAt: obj.created_at,
        updatedAt: primary.updated_at,
        trashedAt: null,
        deletedAt: null,
      },
    ]
  })

  return {
    items,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  }
}

export async function listAllAdminTrashedRefsFromDb(
  env: Env,
  input: {
    query?: string
    mimeType?: string
    sort?: string
    page?: number
    pageSize?: number
  }
): Promise<MediaAssetListResponse> {
  const query = input.query?.trim().toLowerCase() ?? ""
  const mimeParam = input.mimeType?.trim().toLowerCase() ?? ""
  const orderBy = resolvePoolOrderBy(input.sort?.trim().toLowerCase())
  const page = Math.min(100_000, Math.max(1, Math.floor(input.page ?? 1)))
  const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 24)))

  const conditions: string[] = ["p.status = 'TRASHED'"]
  const binds: unknown[] = []

  if (mimeParam && ACCEPTED_MIME_SET.has(mimeParam)) {
    conditions.push("o.mime_type = ?")
    binds.push(mimeParam)
  }

  if (query) {
    conditions.push("instr(p.search_text, ?) > 0")
    binds.push(query)
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`
  const offset = (page - 1) * pageSize

  const [rowsResult, countResult] = await env.DB.batch([
    env.DB.prepare(
      `${POOL_ASSET_SELECT} ${whereClause}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    ).bind(...binds, pageSize, offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS total
       FROM pool_assets p
       INNER JOIN media_objects o ON o.id = p.object_id
       ${whereClause}`
    ).bind(...binds),
  ])

  const rows = (rowsResult?.results ?? []) as PoolAssetJoinRow[]
  const total = Number(
    (countResult?.results?.[0] as { total?: number } | undefined)?.total ?? 0
  )

  return {
    items: rows.map((row) => toPoolAssetDto(row)),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  }
}

export async function getAdminObjectRefsFromDb(
  env: Env,
  objectId: string
): Promise<MediaAssetDto> {
  const [objRes, refsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM media_objects WHERE id = ?`).bind(objectId),
    env.DB.prepare(
      `SELECT
         p.object_id, p.pool, pl.display_name AS pool_display_name, pl.managed_by AS pool_managed_by,
         p.display_name, p.original_filename, p.search_text, p.status, p.version,
         p.created_by, p.created_at, p.updated_at, p.trashed_at
       FROM pool_assets p
       INNER JOIN pools pl ON pl.name = p.pool
       WHERE p.object_id = ? AND p.status IN ('ACTIVE', 'TRASHED')
       ORDER BY CASE WHEN p.status = 'ACTIVE' THEN 0 ELSE 1 END, p.created_at ASC, p.pool ASC`
    ).bind(objectId),
  ])

  const obj = (objRes?.results?.[0] ?? null) as MediaObjectRow | null
  if (!obj || obj.gc_state === "PURGED") {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }

  const refs = (refsRes?.results ?? []) as RefDetailRow[]
  if (refs.length === 0) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }

  const primary = refs[0]!
  return {
    id: obj.id,
    pool: primary.pool,
    poolDisplayName: primary.pool_display_name,
    poolManagedBy: (primary.pool_managed_by === "external"
      ? "external"
      : "admin") as MediaPoolManagedBy,
    refCount: refs.length,
    poolRefs: refs.map(toPoolRefSummary),
    displayName: primary.display_name,
    objectKey: obj.object_key,
    publicUrl: obj.public_url,
    originalFilename: primary.original_filename,
    mimeType: obj.mime_type as AcceptedImageMime,
    sizeBytes: obj.size_bytes,
    width: typeof obj.width === "number" ? obj.width : null,
    height: typeof obj.height === "number" ? obj.height : null,
    sha256: typeof obj.sha256 === "string" ? obj.sha256 : null,
    etag: obj.etag,
    status: primary.status === "TRASHED" ? "TRASHED" : "ACTIVE",
    version: primary.version,
    createdBy: primary.created_by,
    createdAt: obj.created_at,
    updatedAt: primary.updated_at,
    trashedAt: primary.trashed_at,
    deletedAt: null,
  }
}

export async function getPoolStorageStatsFromDb(
  env: Env,
  pool: string
): Promise<MediaStorageStats> {
  const [summaryRes, formatRes, largestRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN p.status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active_count,
         COALESCE(SUM(CASE WHEN p.status = 'ACTIVE' THEN o.size_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE WHEN p.status = 'TRASHED' THEN 1 ELSE 0 END), 0) AS trashed_count,
         COALESCE(SUM(CASE WHEN p.status = 'TRASHED' THEN o.size_bytes ELSE 0 END), 0) AS trashed_bytes
       FROM pool_assets p
       INNER JOIN media_objects o ON o.id = p.object_id
       WHERE p.pool = ? AND p.status IN ('ACTIVE', 'TRASHED')`
    ).bind(pool),
    env.DB.prepare(
      `SELECT o.mime_type, COUNT(*) AS count, COALESCE(SUM(o.size_bytes), 0) AS size_bytes
       FROM pool_assets p
       INNER JOIN media_objects o ON o.id = p.object_id
       WHERE p.pool = ? AND p.status = 'ACTIVE'
       GROUP BY o.mime_type
       ORDER BY size_bytes DESC, o.mime_type ASC`
    ).bind(pool),
    env.DB.prepare(
      `${POOL_ASSET_SELECT}
       WHERE p.pool = ? AND p.status = 'ACTIVE'
       ORDER BY o.size_bytes DESC, p.object_id DESC
       LIMIT 10`
    ).bind(pool),
  ])

  const summary = (summaryRes?.results?.[0] ?? {}) as {
    active_count?: number
    active_bytes?: number
    trashed_count?: number
    trashed_bytes?: number
  }
  const formatRows = (formatRes?.results ?? []) as Array<{
    mime_type: string
    count: number
    size_bytes: number
  }>
  const largestRows = (largestRes?.results ?? []) as PoolAssetJoinRow[]

  const byFormat: MediaFormatBreakdown[] = formatRows
    .filter((row) => ACCEPTED_MIME_SET.has(row.mime_type))
    .map((row) => ({
      mimeType: row.mime_type as AcceptedImageMime,
      count: Number(row.count ?? 0),
      sizeBytes: Number(row.size_bytes ?? 0),
    }))

  return {
    activeCount: Number(summary.active_count ?? 0),
    activeBytes: Number(summary.active_bytes ?? 0),
    trashedCount: Number(summary.trashed_count ?? 0),
    trashedBytes: Number(summary.trashed_bytes ?? 0),
    quotaBytes: R2_FREE_QUOTA_BYTES,
    byFormat,
    largestAssets: largestRows.map((row) => toPoolAssetDto(row)),
  }
}

export async function getGlobalStorageStatsFromDb(
  env: Env
): Promise<MediaStorageStats> {
  const [summaryRes, formatRes, poolRes, largestRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE
           WHEN o.gc_state = 'LIVE' AND EXISTS (
             SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'ACTIVE'
           ) THEN 1 ELSE 0 END), 0) AS active_count,
         COALESCE(SUM(CASE
           WHEN o.gc_state = 'LIVE' AND EXISTS (
             SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'ACTIVE'
           ) THEN o.size_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE
           WHEN o.gc_state = 'LIVE'
             AND NOT EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'ACTIVE')
             AND EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'TRASHED')
           THEN 1 ELSE 0 END), 0) AS trashed_count,
         COALESCE(SUM(CASE
           WHEN o.gc_state = 'LIVE'
             AND NOT EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'ACTIVE')
             AND EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'TRASHED')
           THEN o.size_bytes ELSE 0 END), 0) AS trashed_bytes,
         COALESCE(SUM(CASE
           WHEN o.gc_state IN ('LIVE', 'PURGING', 'PURGE_FAILED')
             AND NOT EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status IN ('ACTIVE', 'TRASHED'))
           THEN 1 ELSE 0 END), 0) AS gc_pending_count,
         COALESCE(SUM(CASE
           WHEN o.gc_state IN ('LIVE', 'PURGING', 'PURGE_FAILED')
             AND NOT EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status IN ('ACTIVE', 'TRASHED'))
           THEN o.size_bytes ELSE 0 END), 0) AS gc_pending_bytes
       FROM media_objects o
       WHERE o.gc_state != 'PURGED'`
    ),
    env.DB.prepare(
      `SELECT o.mime_type, COUNT(*) AS count, COALESCE(SUM(o.size_bytes), 0) AS size_bytes
       FROM media_objects o
       WHERE o.gc_state = 'LIVE'
         AND EXISTS (SELECT 1 FROM pool_assets p WHERE p.object_id = o.id AND p.status = 'ACTIVE')
       GROUP BY o.mime_type
       ORDER BY size_bytes DESC, o.mime_type ASC`
    ),
    env.DB.prepare(
      `SELECT
         pl.name AS pool,
         pl.display_name,
         pl.managed_by,
         COALESCE(SUM(CASE WHEN p.status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active_count,
         COALESCE(SUM(CASE WHEN p.status = 'ACTIVE' THEN o.size_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE WHEN p.status = 'TRASHED' THEN 1 ELSE 0 END), 0) AS trashed_count,
         COALESCE(SUM(CASE WHEN p.status = 'TRASHED' THEN o.size_bytes ELSE 0 END), 0) AS trashed_bytes
       FROM pools pl
       LEFT JOIN pool_assets p ON p.pool = pl.name AND p.status IN ('ACTIVE', 'TRASHED')
       LEFT JOIN media_objects o ON o.id = p.object_id
       GROUP BY pl.name
       ORDER BY CASE WHEN pl.name = 'default' THEN 0 ELSE 1 END, pl.created_at ASC, pl.name ASC`
    ),
    env.DB.prepare(
      `SELECT
         p.object_id,
         p.pool,
         pl.display_name AS pool_display_name,
         pl.managed_by AS pool_managed_by,
         (SELECT COUNT(*) FROM pool_assets r WHERE r.object_id = o.id AND r.status IN ('ACTIVE', 'TRASHED')) AS ref_count,
         p.display_name,
         o.object_key,
         o.public_url,
         p.original_filename,
         o.mime_type,
         o.size_bytes,
         o.width,
         o.height,
         o.sha256,
         o.etag,
         p.status,
         p.version,
         p.search_text,
         p.created_by,
         p.created_at,
         p.updated_at,
         p.trashed_at,
         p.removed_at
       FROM media_objects o
       INNER JOIN pool_assets p
         ON p.object_id = o.id
        AND p.pool = (
          SELECT p2.pool FROM pool_assets p2
          WHERE p2.object_id = o.id AND p2.status = 'ACTIVE'
          ORDER BY p2.created_at ASC, p2.pool ASC
          LIMIT 1
        )
       INNER JOIN pools pl ON pl.name = p.pool
       WHERE o.gc_state = 'LIVE'
       ORDER BY o.size_bytes DESC, o.id DESC
       LIMIT 10`
    ),
  ])

  const summary = (summaryRes?.results?.[0] ?? {}) as {
    active_count?: number
    active_bytes?: number
    trashed_count?: number
    trashed_bytes?: number
    gc_pending_count?: number
    gc_pending_bytes?: number
  }
  const formatRows = (formatRes?.results ?? []) as Array<{
    mime_type: string
    count: number
    size_bytes: number
  }>
  const poolRows = (poolRes?.results ?? []) as Array<{
    pool: string
    display_name: string
    managed_by: string
    active_count: number
    active_bytes: number
    trashed_count: number
    trashed_bytes: number
  }>
  const largestRows = (largestRes?.results ?? []) as PoolAssetJoinRow[]

  const byFormat: MediaFormatBreakdown[] = formatRows
    .filter((row) => ACCEPTED_MIME_SET.has(row.mime_type))
    .map((row) => ({
      mimeType: row.mime_type as AcceptedImageMime,
      count: Number(row.count ?? 0),
      sizeBytes: Number(row.size_bytes ?? 0),
    }))

  const byPool: MediaPoolStorageBreakdown[] = poolRows.map((row) => ({
    pool: row.pool,
    displayName: row.display_name,
    managedBy: (row.managed_by === "external"
      ? "external"
      : "admin") as MediaPoolManagedBy,
    activeCount: Number(row.active_count ?? 0),
    activeBytes: Number(row.active_bytes ?? 0),
    trashedCount: Number(row.trashed_count ?? 0),
    trashedBytes: Number(row.trashed_bytes ?? 0),
  }))

  return {
    activeCount: Number(summary.active_count ?? 0),
    activeBytes: Number(summary.active_bytes ?? 0),
    trashedCount: Number(summary.trashed_count ?? 0),
    trashedBytes: Number(summary.trashed_bytes ?? 0),
    gcPendingCount: Number(summary.gc_pending_count ?? 0),
    gcPendingBytes: Number(summary.gc_pending_bytes ?? 0),
    quotaBytes: R2_FREE_QUOTA_BYTES,
    byFormat,
    byPool,
    largestAssets: largestRows.map((row) => toPoolAssetDto(row)),
  }
}

export async function getPoolAssetFromDb(
  env: Env,
  pool: string,
  id: string
): Promise<MediaAssetDto> {
  const row = await getPoolAssetRowOrNull(env, pool, id)
  if (!row) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  return toPoolAssetDto(row)
}

/**
 * Redacts cross-owner metadata (original owner email/tokenId, display name, original filename)
 * when a deduplicated asset within the same pool is returned to a caller holding only a
 * short-lived uploadToken or lacking `assets:read` scope.
 */
export function redactCrossOwnerAsset(
  asset: MediaAssetDto,
  session: Pick<
    UploadSessionRow,
    "created_by" | "display_name" | "original_filename"
  >
): MediaAssetDto {
  if (asset.createdBy === session.created_by) {
    return asset
  }
  return {
    ...asset,
    displayName: session.display_name,
    originalFilename: session.original_filename,
    createdBy: null,
  }
}

async function resolveExistingIdempotentSession(
  env: Env,
  existing: UploadSessionRow,
  input: {
    pool: string
    filename: string
    mimeType: AcceptedImageMime
    sizeBytes: number
    sha256: string | null
    originUrl: string
    rotateToken: boolean
  }
): Promise<{ session: UploadSessionDto; created: false }> {
  if (
    existing.pool !== input.pool ||
    existing.original_filename !== input.filename ||
    existing.mime_type !== input.mimeType ||
    existing.expected_size !== input.sizeBytes
  ) {
    throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
  }

  if (
    existing.expected_sha256 &&
    input.sha256 &&
    existing.expected_sha256 !== input.sha256
  ) {
    throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
  }

  const nowIso = new Date().toISOString()

  if (existing.status === "COMPLETED") {
    const assetRow = await getPoolAssetRowOrNull(
      env,
      existing.pool,
      existing.asset_id
    )
    if (input.sha256 && assetRow?.sha256 && assetRow.sha256 !== input.sha256) {
      throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
    }
    return {
      session: toUploadSessionDto(existing, input.originUrl, {
        asset: assetRow ? toPoolAssetDto(assetRow) : null,
      }),
      created: false,
    }
  }

  if (existing.status === "PENDING") {
    if (existing.expires_at <= nowIso) {
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'EXPIRED', updated_at = ?
         WHERE id = ? AND status = 'PENDING'`
      )
        .bind(nowIso, existing.id)
        .run()
      throw new MediaAppError("MEDIA_UPLOAD_EXPIRED", 410)
    }

    if (
      !input.rotateToken ||
      (existing.expected_sha256 ?? null) !== (input.sha256 ?? null)
    ) {
      throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
    }

    const freshToken = generateToken("up")
    const freshDigest = await sha256Hex(freshToken.secret)
    const rotated = await env.DB.prepare(
      `UPDATE upload_sessions
       SET token_digest = ?, updated_at = ?
       WHERE id = ? AND token_digest = ? AND status = 'PENDING' AND expires_at > ?`
    )
      .bind(freshDigest, nowIso, existing.id, existing.token_digest, nowIso)
      .run()

    if ((rotated.meta?.changes ?? 0) === 1) {
      return {
        session: toUploadSessionDto(existing, input.originUrl, {
          uploadToken: freshToken.secret,
          asset: null,
        }),
        created: false,
      }
    }

    throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
  }

  if (existing.status === "EXPIRED") {
    throw new MediaAppError("MEDIA_UPLOAD_EXPIRED", 410)
  }

  throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
}

export async function createUploadSessionInDb(
  env: Env,
  input: {
    pool: string
    filename: string
    displayName?: string
    mimeType: string
    sizeBytes: number
    sha256?: string | null
    createdBy: string
    canReadAllAssets?: boolean
    originUrl: string
    idempotencyKey?: string | null
    rotateToken?: boolean
  }
): Promise<{ session: UploadSessionDto; created: boolean }> {
  const filename = input.filename.trim()
  if (!filename || filename.length > 255) {
    throw new MediaAppError("INVALID_MEDIA_FILE", 400)
  }

  let mimeType: AcceptedImageMime
  try {
    mimeType = validateImageFileMetadata(
      { filename, mimeType: input.mimeType.trim(), sizeBytes: input.sizeBytes },
      MAX_MEDIA_FILE_SIZE
    )
  } catch (error) {
    throw new MediaAppError(
      error instanceof Error ? error.message : "INVALID_MEDIA_FILE",
      400
    )
  }

  const displayName = (input.displayName?.trim() || filename).slice(0, 200)
  const idempotencyKey = input.idempotencyKey?.trim().slice(0, 128) || null
  const rotateToken = Boolean(input.rotateToken)
  const canReadAllAssets = Boolean(input.canReadAllAssets)
  const allowCrossOwnerDedup = canReadAllAssets ? 1 : 0
  const preflightSha256 = normalizeSha256Hex(input.sha256)

  if (idempotencyKey) {
    const existing = await env.DB.prepare(
      `SELECT * FROM upload_sessions
       WHERE created_by = ? AND idempotency_key = ?
       LIMIT 1`
    )
      .bind(input.createdBy, idempotencyKey)
      .first<UploadSessionRow>()

    if (existing) {
      return resolveExistingIdempotentSession(env, existing, {
        pool: input.pool,
        filename,
        mimeType,
        sizeBytes: input.sizeBytes,
        sha256: preflightSha256,
        originUrl: input.originUrl,
        rotateToken,
      })
    }
  }

  // Pre-flight instant deduplication is strictly scoped to the caller's own pool
  // (preventing cross-pool existence probing without proving possession of the image bytes).
  if (preflightSha256 && (allowCrossOwnerDedup === 1 || input.createdBy.length > 0)) {
    const now = new Date()
    const nowIso = now.toISOString()
    const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS).toISOString()
    const uploadId = createId()
    const placeholderObjectKey = `dedup/${uploadId}`
    const { secret: internalToken } = generateToken("up")
    const tokenDigest = await sha256Hex(internalToken)

    try {
      const [insertRes, assetRes] = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO upload_sessions (
            id, token_digest, asset_id, pool, object_key, original_filename,
            display_name, mime_type, expected_size, idempotency_key,
            created_by, status, deduplicated, allow_cross_owner_dedup,
            expected_sha256, expires_at, created_at, updated_at
          )
          SELECT ?, ?, o.id, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', 1, ?, ?, ?, ?, ?
          FROM pool_assets p
          INNER JOIN media_objects o ON o.id = p.object_id
          WHERE p.pool = ?
            AND p.status = 'ACTIVE'
            AND o.gc_state = 'LIVE'
            AND o.sha256 = ? AND o.size_bytes = ? AND o.mime_type = ?
            AND (? = 1 OR p.created_by = ?)
          ORDER BY p.created_at ASC, o.id ASC
          LIMIT 1`
        ).bind(
          uploadId,
          tokenDigest,
          input.pool,
          placeholderObjectKey,
          filename,
          displayName,
          mimeType,
          input.sizeBytes,
          idempotencyKey,
          input.createdBy,
          allowCrossOwnerDedup,
          preflightSha256,
          expiresAt,
          nowIso,
          nowIso,
          input.pool,
          preflightSha256,
          input.sizeBytes,
          mimeType,
          allowCrossOwnerDedup,
          input.createdBy
        ),
        env.DB.prepare(
          `${POOL_ASSET_SELECT}
           INNER JOIN upload_sessions u
             ON u.asset_id = p.object_id AND u.pool = p.pool
           WHERE u.id = ?
           LIMIT 1`
        ).bind(uploadId),
      ])

      if ((insertRes?.meta?.changes ?? 0) === 1) {
        const matchedRow = (assetRes?.results?.[0] ??
          null) as PoolAssetJoinRow | null
        if (matchedRow) {
          const matchedAsset = toPoolAssetDto(matchedRow)
          const dedupRow: UploadSessionRow = {
            id: uploadId,
            token_digest: tokenDigest,
            asset_id: matchedAsset.id,
            pool: input.pool,
            object_key: placeholderObjectKey,
            original_filename: filename,
            display_name: displayName,
            mime_type: mimeType,
            expected_size: input.sizeBytes,
            idempotency_key: idempotencyKey,
            created_by: input.createdBy,
            status: "COMPLETED",
            error_code: null,
            deduplicated: 1,
            allow_cross_owner_dedup: allowCrossOwnerDedup,
            cleanup_object_key: null,
            expected_sha256: preflightSha256,
            expires_at: expiresAt,
            created_at: nowIso,
            updated_at: nowIso,
          }

          return {
            session: toUploadSessionDto(dedupRow, input.originUrl, {
              asset: matchedAsset,
              deduplicated: true,
            }),
            created: false,
          }
        }
      }
    } catch (error) {
      if (idempotencyKey) {
        const winner = await env.DB.prepare(
          `SELECT * FROM upload_sessions
           WHERE created_by = ? AND idempotency_key = ?
           LIMIT 1`
        )
          .bind(input.createdBy, idempotencyKey)
          .first<UploadSessionRow>()
        if (winner) {
          return resolveExistingIdempotentSession(env, winner, {
            pool: input.pool,
            filename,
            mimeType,
            sizeBytes: input.sizeBytes,
            sha256: preflightSha256,
            originUrl: input.originUrl,
            rotateToken: false,
          })
        }
      }
      throw error
    }
  }

  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS).toISOString()
  const uploadId = createId()
  const assetId = createId()
  const objectKey = createObjectKey(filename, mimeType, now)
  const { secret: uploadToken } = generateToken("up")
  const tokenDigest = await sha256Hex(uploadToken)

  try {
    await env.DB.prepare(
      `INSERT INTO upload_sessions (
        id, token_digest, asset_id, pool, object_key, original_filename,
        display_name, mime_type, expected_size, idempotency_key,
        created_by, status, allow_cross_owner_dedup, expected_sha256,
        expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
    )
      .bind(
        uploadId,
        tokenDigest,
        assetId,
        input.pool,
        objectKey,
        filename,
        displayName,
        mimeType,
        input.sizeBytes,
        idempotencyKey,
        input.createdBy,
        allowCrossOwnerDedup,
        preflightSha256,
        expiresAt,
        nowIso,
        nowIso
      )
      .run()
  } catch (error) {
    if (idempotencyKey) {
      const winner = await env.DB.prepare(
        `SELECT * FROM upload_sessions
         WHERE created_by = ? AND idempotency_key = ?
         LIMIT 1`
      )
        .bind(input.createdBy, idempotencyKey)
        .first<UploadSessionRow>()

      if (winner) {
        return resolveExistingIdempotentSession(env, winner, {
          pool: input.pool,
          filename,
          mimeType,
          sizeBytes: input.sizeBytes,
          sha256: preflightSha256,
          originUrl: input.originUrl,
          rotateToken: false,
        })
      }
    }
    throw error
  }

  const createdRow: UploadSessionRow = {
    id: uploadId,
    token_digest: tokenDigest,
    asset_id: assetId,
    pool: input.pool,
    object_key: objectKey,
    original_filename: filename,
    display_name: displayName,
    mime_type: mimeType,
    expected_size: input.sizeBytes,
    idempotency_key: idempotencyKey,
    created_by: input.createdBy,
    status: "PENDING",
    error_code: null,
    expires_at: expiresAt,
    created_at: nowIso,
    updated_at: nowIso,
  }

  return {
    session: toUploadSessionDto(createdRow, input.originUrl, {
      uploadToken,
      asset: null,
    }),
    created: true,
  }
}

async function tryBufferedDedupInDb(
  env: Env,
  input: {
    pool: string
    sha256: string
    sizeBytes: number
    mimeType: AcceptedImageMime
    filename: string
    displayName: string
    createdBy: string
  }
): Promise<MediaAssetDto | null> {
  const candidate = await findLiveDedupCandidate(env, {
    pool: input.pool,
    sha256: input.sha256,
    sizeBytes: input.sizeBytes,
    mimeType: input.mimeType,
  })
  if (!candidate) {
    return null
  }

  if (candidate.pool_status === "ACTIVE") {
    const row = await env.DB.prepare(
      `${POOL_ASSET_SELECT} WHERE p.object_id = ? AND p.pool = ? AND p.status = 'ACTIVE' AND o.gc_state = 'LIVE'`
    )
      .bind(candidate.object_id, input.pool)
      .first<PoolAssetJoinRow>()
    return row ? toPoolAssetDto(row) : null
  }

  const nowIso = new Date().toISOString()
  const searchText = normalizeSearchText(input.displayName, input.filename)
  const isExistingRef =
    candidate.pool_status === "TRASHED" || candidate.pool_status === "REMOVED"
  const nextVersion = isExistingRef ? (candidate.pool_version ?? 0) + 1 : 1
  const eventType =
    candidate.pool_status === "TRASHED" ? "RESTORED" : "CREATED"

  const nextCreatedAt =
    candidate.pool_status === "TRASHED"
      ? (candidate.pool_created_at ?? nowIso)
      : nowIso
  const attachedDto: MediaAssetDto = {
    id: candidate.object_id,
    pool: input.pool,
    displayName: input.displayName,
    objectKey: candidate.object_key,
    publicUrl: candidate.public_url,
    originalFilename: input.filename,
    mimeType: candidate.mime_type as AcceptedImageMime,
    sizeBytes: candidate.size_bytes,
    width: candidate.width ?? null,
    height: candidate.height ?? null,
    sha256: candidate.sha256 ?? input.sha256,
    etag: candidate.etag,
    status: "ACTIVE",
    version: nextVersion,
    createdBy: input.createdBy,
    createdAt: nextCreatedAt,
    updatedAt: nowIso,
    trashedAt: null,
    deletedAt: null,
  }

  const batchRes = isExistingRef
    ? await env.DB.batch([
        env.DB.prepare(
          `UPDATE media_objects
           SET unreferenced_at = NULL, updated_at = ?
           WHERE id = ? AND gc_state = 'LIVE'
             AND EXISTS (
               SELECT 1 FROM pool_assets
               WHERE object_id = ? AND pool = ? AND version = ? AND status = ?
             )`
        ).bind(
          nowIso,
          candidate.object_id,
          candidate.object_id,
          input.pool,
          candidate.pool_version,
          candidate.pool_status
        ),
        env.DB.prepare(
          `UPDATE pool_assets
           SET display_name = ?,
               original_filename = ?,
               search_text = ?,
               status = 'ACTIVE',
               version = ?,
               created_by = ?,
               created_at = ?,
               updated_at = ?,
               trashed_at = NULL,
               removed_at = NULL
           WHERE object_id = ? AND pool = ? AND version = ? AND status = ?
             AND changes() = 1`
        ).bind(
          input.displayName,
          input.filename,
          searchText,
          nextVersion,
          input.createdBy,
          nextCreatedAt,
          nowIso,
          candidate.object_id,
          input.pool,
          candidate.pool_version,
          candidate.pool_status
        ),
        buildInsertEventStmt(
          env.DB,
          {
            pool: input.pool,
            assetId: candidate.object_id,
            assetVersion: nextVersion,
            eventType,
            payload: attachedDto,
            createdAt: nowIso,
          },
          { onlyIfUpdated: true }
        ),
      ])
    : await env.DB.batch([
        env.DB.prepare(
          `UPDATE media_objects
           SET unreferenced_at = NULL, updated_at = ?
           WHERE id = ? AND gc_state = 'LIVE'
             AND NOT EXISTS (
               SELECT 1 FROM pool_assets WHERE object_id = ? AND pool = ?
             )`
        ).bind(nowIso, candidate.object_id, candidate.object_id, input.pool),
        env.DB.prepare(
          `INSERT INTO pool_assets (
            object_id, pool, display_name, original_filename, search_text,
            status, version, created_by, created_at, updated_at, trashed_at, removed_at
          )
          SELECT ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, NULL, NULL
          WHERE changes() = 1`
        ).bind(
          candidate.object_id,
          input.pool,
          input.displayName,
          input.filename,
          searchText,
          input.createdBy,
          nowIso,
          nowIso
        ),
        buildInsertEventStmt(
          env.DB,
          {
            pool: input.pool,
            assetId: candidate.object_id,
            assetVersion: 1,
            eventType: "CREATED",
            payload: attachedDto,
            createdAt: nowIso,
          },
          { onlyIfUpdated: true }
        ),
      ])

  if ((batchRes[1]?.meta?.changes ?? 0) === 1) {
    const fresh = await getPoolAssetRowOrNull(
      env,
      input.pool,
      candidate.object_id
    )
    return fresh ? toPoolAssetDto(fresh) : attachedDto
  }

  return null
}

export async function saveBufferedImageWithSession(
  env: Env,
  input: {
    pool: string
    filename: string
    displayName?: string
    mimeType: string
    bytes: Uint8Array
    maxBytes: number
    createdBy: string
    canReadAllAssets?: boolean
  }
): Promise<{ asset: MediaAssetDto; deduplicated: boolean }> {
  const filename = input.filename.trim()
  if (!filename || filename.length > 255) {
    throw new MediaAppError("INVALID_MEDIA_FILE", 400)
  }

  let mimeType: AcceptedImageMime
  try {
    mimeType = validateImageFileMetadata(
      {
        filename,
        mimeType: input.mimeType.trim(),
        sizeBytes: input.bytes.byteLength,
      },
      input.maxBytes
    )
    validateImageSignature(input.bytes.subarray(0, 64), mimeType)
  } catch (error) {
    throw new MediaAppError(
      error instanceof Error ? error.message : "INVALID_MEDIA_FILE",
      400
    )
  }

  const displayName = (input.displayName?.trim() || filename).slice(0, 200)
  const contentSha256 = await sha256HexBytes(input.bytes)
  const dedupAsset = await tryBufferedDedupInDb(env, {
    pool: input.pool,
    sha256: contentSha256,
    sizeBytes: input.bytes.byteLength,
    mimeType,
    filename,
    displayName,
    createdBy: input.createdBy,
  })
  if (dedupAsset) {
    const safeAsset = input.canReadAllAssets
      ? dedupAsset
      : redactCrossOwnerAsset(dedupAsset, {
          created_by: input.createdBy,
          display_name: displayName,
          original_filename: filename,
        })
    return { asset: safeAsset, deduplicated: true }
  }

  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS).toISOString()
  const leaseExpiresAt = new Date(
    now.getTime() + BUFFERED_LEASE_MS
  ).toISOString()
  const sessionId = createId()
  const assetId = createId()
  const objectKey = createObjectKey(filename, mimeType, now)
  const { secret: internalToken } = generateToken("up")
  const tokenDigest = await sha256Hex(internalToken)

  await env.DB.prepare(
    `INSERT INTO upload_sessions (
      id, token_digest, asset_id, pool, object_key, original_filename,
      display_name, mime_type, expected_size, created_by,
      status, allow_cross_owner_dedup, expires_at, lease_expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UPLOADING', ?, ?, ?, ?, ?)`
  )
    .bind(
      sessionId,
      tokenDigest,
      assetId,
      input.pool,
      objectKey,
      filename,
      displayName,
      mimeType,
      input.bytes.byteLength,
      input.createdBy,
      input.canReadAllAssets ? 1 : 0,
      expiresAt,
      leaseExpiresAt,
      nowIso,
      nowIso
    )
    .run()

  let putObject: R2Object | null
  try {
    putObject = await env.BUCKET.put(objectKey, input.bytes, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      httpMetadata: {
        contentType: mimeType,
        cacheControl: getCacheControl(env),
      },
      customMetadata: {
        assetId,
        sessionId,
      },
    })
  } catch {
    const nowErr = new Date()
    const nowErrIso = nowErr.toISOString()
    const recheckLeaseIso = new Date(
      nowErr.getTime() + 2 * 60 * 1000
    ).toISOString()
    const updated = await env.DB.prepare(
      `UPDATE upload_sessions
       SET error_code = 'MEDIA_REQUEST_FAILED', lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'UPLOADING'`
    )
      .bind(recheckLeaseIso, nowErrIso, sessionId)
      .run()
      .catch(() => null)

    if ((updated?.meta?.changes ?? 0) === 0) {
      await env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'CLEANUP_PENDING', error_code = 'MEDIA_REQUEST_FAILED', lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'FAILED'`
      )
        .bind(recheckLeaseIso, nowErrIso, sessionId)
        .run()
        .catch(() => undefined)
    }
    throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
  }

  if (!putObject) {
    await env.DB.prepare(
      `UPDATE upload_sessions SET status = 'FAILED', error_code = 'MEDIA_UPLOAD_CONFLICT', updated_at = ? WHERE id = ? AND status = 'UPLOADING'`
    )
      .bind(new Date().toISOString(), sessionId)
      .run()
      .catch(() => undefined)
    throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
  }

  const completedAt = new Date().toISOString()
  const publicUrl = buildPublicUrl(env.PUBLIC_BASE_URL, objectKey)
  const searchText = normalizeSearchText(displayName, filename)
  const dims = parseImageDimensions(
    input.bytes.subarray(
      0,
      Math.min(input.bytes.byteLength, MAX_DIMENSION_PROBE_BYTES)
    ),
    mimeType
  )
  const asset: MediaAssetDto = {
    id: assetId,
    pool: input.pool,
    displayName,
    objectKey,
    publicUrl,
    originalFilename: filename,
    mimeType,
    sizeBytes: putObject.size,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    sha256: contentSha256,
    etag: putObject.etag,
    status: "ACTIVE",
    version: 1,
    createdBy: input.createdBy,
    createdAt: completedAt,
    updatedAt: completedAt,
    trashedAt: null,
    deletedAt: null,
  }

  try {
    const commit = await commitUploadedAssetAtomically(env, {
      sessionId,
      pool: input.pool,
      tempObjectKey: objectKey,
      asset,
      sha256: contentSha256,
      searchText,
      completedAt,
    })

    if (commit.outcome === "created") {
      return { asset: commit.asset, deduplicated: false }
    }
    if (commit.outcome === "deduplicated") {
      const safeAsset = input.canReadAllAssets
        ? commit.asset
        : redactCrossOwnerAsset(commit.asset, {
            created_by: input.createdBy,
            display_name: displayName,
            original_filename: filename,
          })
      return { asset: safeAsset, deduplicated: true }
    }

    const latest = await env.DB.prepare(
      `SELECT status, asset_id, deduplicated FROM upload_sessions WHERE id = ?`
    )
      .bind(sessionId)
      .first<{ status: string; asset_id: string; deduplicated?: number }>()
    if (latest?.status === "COMPLETED") {
      const committed = await getPoolAssetRowOrNull(
        env,
        input.pool,
        latest.asset_id
      )
      if (committed) {
        return {
          asset: toPoolAssetDto(committed),
          deduplicated: latest.deduplicated === 1,
        }
      }
    }

    await env.DB.prepare(
      `UPDATE upload_sessions SET status = 'CLEANUP_PENDING', updated_at = ? WHERE id = ? AND status != 'COMPLETED'`
    )
      .bind(new Date().toISOString(), sessionId)
      .run()
      .catch(() => undefined)
    throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
  } catch (error) {
    if (error instanceof MediaAppError) throw error
    try {
      const latest = await env.DB.prepare(
        `SELECT status, asset_id, deduplicated FROM upload_sessions WHERE id = ?`
      )
        .bind(sessionId)
        .first<{ status: string; asset_id: string; deduplicated?: number }>()
      if (latest?.status === "COMPLETED") {
        const committed = await getPoolAssetRowOrNull(
          env,
          input.pool,
          latest.asset_id
        )
        if (committed) {
          return {
            asset: toPoolAssetDto(committed),
            deduplicated: latest.deduplicated === 1,
          }
        }
      }
    } catch {
      // Session remains UPLOADING for scheduled reconciliation.
    }
    throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
  }
}

export async function renameAssetInDb(
  env: Env,
  pool: string,
  id: string,
  rawDisplayName: string
): Promise<MediaAssetDto> {
  const displayName = rawDisplayName.trim()
  if (!displayName || displayName.length > 200) {
    throw new MediaAppError("INVALID_MEDIA_DISPLAY_NAME", 400)
  }

  const existing = await getPoolAssetRowOrNull(env, pool, id)
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status !== "ACTIVE" && existing.status !== "TRASHED") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  const nowIso = new Date().toISOString()
  const nextVersion = existing.version + 1
  const searchText = normalizeSearchText(
    displayName,
    existing.original_filename
  )
  const updated: MediaAssetDto = {
    ...toPoolAssetDto(existing),
    displayName,
    version: nextVersion,
    updatedAt: nowIso,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pool_assets
       SET display_name = ?, search_text = ?, version = ?, updated_at = ?
       WHERE object_id = ? AND pool = ? AND version = ? AND status IN ('ACTIVE', 'TRASHED')`
    ).bind(
      displayName,
      searchText,
      nextVersion,
      nowIso,
      id,
      pool,
      existing.version
    ),
    buildInsertEventStmt(
      env.DB,
      {
        pool,
        assetId: id,
        assetVersion: nextVersion,
        eventType: "RENAMED",
        payload: updated,
        createdAt: nowIso,
      },
      { onlyIfUpdated: true }
    ),
  ])

  if ((updateResult?.meta?.changes ?? 0) === 0) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  return updated
}

export async function trashAssetInDb(
  env: Env,
  pool: string,
  id: string
): Promise<MediaAssetDto> {
  const existing = await getPoolAssetRowOrNull(env, pool, id)
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status === "TRASHED") {
    return toPoolAssetDto(existing)
  }
  if (existing.status !== "ACTIVE") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  const nowIso = new Date().toISOString()
  const nextVersion = existing.version + 1
  const updated: MediaAssetDto = {
    ...toPoolAssetDto(existing),
    status: "TRASHED",
    version: nextVersion,
    updatedAt: nowIso,
    trashedAt: nowIso,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pool_assets
       SET status = 'TRASHED', trashed_at = ?, version = ?, updated_at = ?
       WHERE object_id = ? AND pool = ? AND version = ? AND status = 'ACTIVE'`
    ).bind(nowIso, nextVersion, nowIso, id, pool, existing.version),
    buildInsertEventStmt(
      env.DB,
      {
        pool,
        assetId: id,
        assetVersion: nextVersion,
        eventType: "TRASHED",
        payload: updated,
        createdAt: nowIso,
      },
      { onlyIfUpdated: true }
    ),
  ])

  if ((updateResult?.meta?.changes ?? 0) === 0) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  return updated
}

export async function restoreAssetInDb(
  env: Env,
  pool: string,
  id: string
): Promise<MediaAssetDto> {
  const existing = await getPoolAssetRowOrNull(env, pool, id)
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status === "ACTIVE") {
    return toPoolAssetDto(existing)
  }
  if (existing.status !== "TRASHED") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  const nowIso = new Date().toISOString()
  const nextVersion = existing.version + 1
  const updated: MediaAssetDto = {
    ...toPoolAssetDto(existing),
    status: "ACTIVE",
    version: nextVersion,
    updatedAt: nowIso,
    trashedAt: null,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pool_assets
       SET status = 'ACTIVE', trashed_at = NULL, version = ?, updated_at = ?
       WHERE object_id = ? AND pool = ? AND version = ? AND status = 'TRASHED'`
    ).bind(nextVersion, nowIso, id, pool, existing.version),
    buildInsertEventStmt(
      env.DB,
      {
        pool,
        assetId: id,
        assetVersion: nextVersion,
        eventType: "RESTORED",
        payload: updated,
        createdAt: nowIso,
      },
      { onlyIfUpdated: true }
    ),
  ])

  if ((updateResult?.meta?.changes ?? 0) === 0) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  return updated
}

/**
 * Unlinks (permanently removes) a pool's reference from an underlying object.
 * Does NOT delete the R2 object directly; when the last active/trashed reference
 * across all pools is removed, `media_objects.unreferenced_at` is stamped so the
 * background GC cron reclaims the R2 object and purges CDN cache asynchronously.
 */
export async function unlinkAssetInDb(
  env: Env,
  pool: string,
  id: string,
  expectedVersion: number
): Promise<UnlinkMediaAssetResult> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 400)
  }

  const existing = await getPoolAssetRowOrNull(env, pool, id)
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status === "REMOVED") {
    return {
      assetId: id,
      pool,
      status: "REMOVED",
      version: existing.version,
    }
  }
  if (existing.status !== "TRASHED") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }
  if (existing.version !== expectedVersion) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  const nowIso = new Date().toISOString()
  const nextVersion = existing.version + 1
  const remainingRefCount = Math.max(0, Number(existing.ref_count ?? 1) - 1)
  const unlinkedDto: MediaAssetDto = {
    ...toPoolAssetDto(existing),
    refCount: remainingRefCount,
    status: "REMOVED",
    version: nextVersion,
    updatedAt: nowIso,
    deletedAt: nowIso,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pool_assets
       SET status = 'REMOVED', removed_at = ?, version = ?, updated_at = ?
       WHERE object_id = ? AND pool = ? AND version = ? AND status = 'TRASHED'`
    ).bind(nowIso, nextVersion, nowIso, id, pool, expectedVersion),
    buildInsertEventStmt(
      env.DB,
      {
        pool,
        assetId: id,
        assetVersion: nextVersion,
        eventType: "UNLINKED",
        payload: unlinkedDto,
        createdAt: nowIso,
      },
      { onlyIfUpdated: true }
    ),
    env.DB.prepare(
      `UPDATE media_objects
       SET unreferenced_at = COALESCE(unreferenced_at, ?), updated_at = ?
       WHERE id = ?
         AND gc_state = 'LIVE'
         AND NOT EXISTS (
           SELECT 1 FROM pool_assets p
           WHERE p.object_id = media_objects.id AND p.status IN ('ACTIVE', 'TRASHED')
         )`
    ).bind(nowIso, nowIso, id),
  ])

  if ((updateResult?.meta?.changes ?? 0) === 0) {
    const latest = await getPoolAssetRowOrNull(env, pool, id)
    if (latest?.status === "REMOVED") {
      return {
        assetId: id,
        pool,
        status: "REMOVED",
        version: latest.version,
      }
    }
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  return {
    assetId: id,
    pool,
    status: "REMOVED",
    version: nextVersion,
  }
}

export async function getGcStatusFromDb(
  env: Env,
  now: Date = new Date()
): Promise<MediaGcStatus> {
  const gcEnabled = isGcEnabled(env)
  const gcGraceSeconds = getGcGraceSeconds(env)
  const eligibleCutoffIso = new Date(
    now.getTime() - gcGraceSeconds * 1000
  ).toISOString()

  const summary = await env.DB.prepare(
    `SELECT
       COUNT(*) AS pending_count,
       COALESCE(SUM(size_bytes), 0) AS pending_bytes,
       COALESCE(SUM(CASE
         WHEN gc_state = 'LIVE' AND unreferenced_at IS NOT NULL AND unreferenced_at <= ?
         THEN 1 ELSE 0 END), 0) AS eligible_count,
       COALESCE(SUM(CASE WHEN gc_state = 'PURGING' THEN 1 ELSE 0 END), 0) AS purging_count,
       COALESCE(SUM(CASE WHEN gc_state = 'PURGE_FAILED' THEN 1 ELSE 0 END), 0) AS failed_count
     FROM media_objects
     WHERE gc_state IN ('LIVE', 'PURGING', 'PURGE_FAILED')
       AND NOT EXISTS (
         SELECT 1 FROM pool_assets p
         WHERE p.object_id = media_objects.id AND p.status IN ('ACTIVE', 'TRASHED')
       )
       AND (gc_state != 'LIVE' OR unreferenced_at IS NOT NULL)`
  )
    .bind(eligibleCutoffIso)
    .first<{
      pending_count: number
      pending_bytes: number
      eligible_count: number
      purging_count: number
      failed_count: number
    }>()

  const { results: objectRows } = await env.DB.prepare(
    `SELECT id, object_key, public_url, mime_type, size_bytes, gc_state,
            unreferenced_at, purge_lease_expires_at, updated_at
     FROM media_objects
     WHERE gc_state IN ('LIVE', 'PURGING', 'PURGE_FAILED')
       AND NOT EXISTS (
         SELECT 1 FROM pool_assets p
         WHERE p.object_id = media_objects.id AND p.status IN ('ACTIVE', 'TRASHED')
       )
       AND (gc_state != 'LIVE' OR unreferenced_at IS NOT NULL)
     ORDER BY
       CASE gc_state WHEN 'PURGE_FAILED' THEN 0 WHEN 'PURGING' THEN 1 ELSE 2 END ASC,
       COALESCE(unreferenced_at, updated_at) ASC,
       id ASC
     LIMIT 30`
  ).all<{
    id: string
    object_key: string
    public_url: string
    mime_type: string
    size_bytes: number
    gc_state: "LIVE" | "PURGING" | "PURGE_FAILED"
    unreferenced_at: string | null
    purge_lease_expires_at: string | null
    updated_at: string
  }>()

  const objects: MediaGcObjectSummary[] = (objectRows ?? []).map((row) => {
    let eligibleAt: string | null = null
    if (row.unreferenced_at) {
      const parsedMs = Date.parse(row.unreferenced_at)
      if (!Number.isNaN(parsedMs)) {
        eligibleAt = new Date(parsedMs + gcGraceSeconds * 1000).toISOString()
      }
    }
    return {
      id: row.id,
      objectKey: row.object_key,
      publicUrl: row.public_url,
      mimeType: row.mime_type as AcceptedImageMime,
      sizeBytes: Number(row.size_bytes),
      gcState: row.gc_state,
      unreferencedAt: row.unreferenced_at,
      eligibleAt,
      purgeLeaseExpiresAt: row.purge_lease_expires_at,
      updatedAt: row.updated_at,
    }
  })

  let cdnPurgeQueueCount = 0
  let cdnPurgeQueue: MediaCdnPurgeQueueItem[] = []
  try {
    const cdnCountRow = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM cdn_purge_queue`
    ).first<{ count: number }>()
    cdnPurgeQueueCount = Number(cdnCountRow?.count ?? 0)

    const { results: cdnRows } = await env.DB.prepare(
      `SELECT url, attempts, next_retry_at, updated_at
       FROM cdn_purge_queue
       ORDER BY next_retry_at ASC, url ASC
       LIMIT 30`
    ).all<{
      url: string
      attempts: number
      next_retry_at: string
      updated_at: string
    }>()
    cdnPurgeQueue = (cdnRows ?? []).map((row) => ({
      url: row.url,
      attempts: Number(row.attempts),
      nextRetryAt: row.next_retry_at,
      updatedAt: row.updated_at,
    }))
  } catch {
    // Graceful fallback if table is absent in legacy test fixtures
  }

  return {
    gcEnabled,
    gcGraceSeconds,
    pendingCount: Number(summary?.pending_count ?? 0),
    pendingBytes: Number(summary?.pending_bytes ?? 0),
    eligibleCount: Number(summary?.eligible_count ?? 0),
    purgingCount: Number(summary?.purging_count ?? 0),
    failedCount: Number(summary?.failed_count ?? 0),
    cdnPurgeQueueCount,
    objects,
    cdnPurgeQueue,
  }
}

export async function attachObjectToPoolInDb(
  env: Env,
  input: {
    objectId: string
    pool: string
    displayName?: string
    createdBy: string
  }
): Promise<{ asset: MediaAssetDto; alreadyAttached: boolean }> {
  const objectId = input.objectId.trim()
  if (!objectId) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }

  const requestedDisplayName = input.displayName?.trim()
  if (requestedDisplayName && requestedDisplayName.length > 200) {
    throw new MediaAppError("INVALID_MEDIA_DISPLAY_NAME", 400)
  }

  const obj = await env.DB.prepare(`SELECT * FROM media_objects WHERE id = ?`)
    .bind(objectId)
    .first<MediaObjectRow>()
  if (!obj || obj.gc_state === "PURGED") {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (obj.gc_state !== "LIVE") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  const existingInPool = await getPoolAssetRowOrNull(env, input.pool, objectId)
  if (existingInPool?.status === "ACTIVE") {
    return {
      asset: toPoolAssetDto(existingInPool),
      alreadyAttached: true,
    }
  }

  const nowIso = new Date().toISOString()

  if (
    existingInPool &&
    (existingInPool.status === "TRASHED" || existingInPool.status === "REMOVED")
  ) {
    const nextVersion = existingInPool.version + 1
    const displayName = requestedDisplayName || existingInPool.display_name
    const originalFilename = existingInPool.original_filename
    const searchText = normalizeSearchText(displayName, originalFilename)
    const eventType =
      existingInPool.status === "TRASHED" ? "RESTORED" : "CREATED"
    const nextCreatedAt =
      existingInPool.status === "TRASHED" ? existingInPool.created_at : nowIso
    const attachedDto: MediaAssetDto = {
      ...toPoolAssetDto(existingInPool),
      displayName,
      status: "ACTIVE",
      version: nextVersion,
      createdBy: input.createdBy,
      createdAt: nextCreatedAt,
      updatedAt: nowIso,
      trashedAt: null,
      deletedAt: null,
    }

    const [, updateRes] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE media_objects
         SET unreferenced_at = NULL, updated_at = ?
         WHERE id = ?
           AND gc_state = 'LIVE'
           AND EXISTS (
             SELECT 1 FROM pool_assets
             WHERE object_id = ? AND pool = ? AND version = ? AND status = ?
           )`
      ).bind(
        nowIso,
        objectId,
        objectId,
        input.pool,
        existingInPool.version,
        existingInPool.status
      ),
      env.DB.prepare(
        `UPDATE pool_assets
         SET display_name = ?,
             search_text = ?,
             status = 'ACTIVE',
             version = ?,
             created_by = ?,
             created_at = ?,
             updated_at = ?,
             trashed_at = NULL,
             removed_at = NULL
         WHERE object_id = ? AND pool = ? AND version = ? AND status = ?
           AND changes() = 1`
      ).bind(
        displayName,
        searchText,
        nextVersion,
        input.createdBy,
        nextCreatedAt,
        nowIso,
        objectId,
        input.pool,
        existingInPool.version,
        existingInPool.status
      ),
      buildInsertEventStmt(
        env.DB,
        {
          pool: input.pool,
          assetId: objectId,
          assetVersion: nextVersion,
          eventType,
          payload: attachedDto,
          createdAt: nowIso,
        },
        { onlyIfUpdated: true }
      ),
    ])

    if ((updateRes?.meta?.changes ?? 0) === 1) {
      const fresh = await getPoolAssetRowOrNull(env, input.pool, objectId)
      if (fresh) {
        return { asset: toPoolAssetDto(fresh), alreadyAttached: false }
      }
    }

    const raced = await getPoolAssetRowOrNull(env, input.pool, objectId)
    if (raced?.status === "ACTIVE") {
      return { asset: toPoolAssetDto(raced), alreadyAttached: true }
    }
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  // Derive default displayName / originalFilename from an existing ref in any pool
  const templateRef = await env.DB.prepare(
    `SELECT display_name, original_filename
     FROM pool_assets
     WHERE object_id = ?
     ORDER BY CASE status WHEN 'ACTIVE' THEN 0 WHEN 'TRASHED' THEN 1 ELSE 2 END ASC, created_at ASC
     LIMIT 1`
  )
    .bind(objectId)
    .first<{ display_name: string; original_filename: string }>()

  const fallbackFilename =
    obj.object_key.split("/").pop()?.trim() || `${objectId}.bin`
  const originalFilename = templateRef?.original_filename || fallbackFilename
  const displayName =
    requestedDisplayName || templateRef?.display_name || originalFilename
  const searchText = normalizeSearchText(displayName, originalFilename)

  const attachedDto: MediaAssetDto = {
    id: obj.id,
    pool: input.pool,
    displayName,
    objectKey: obj.object_key,
    publicUrl: obj.public_url,
    originalFilename,
    mimeType: obj.mime_type as AcceptedImageMime,
    sizeBytes: Number(obj.size_bytes),
    width: obj.width ?? null,
    height: obj.height ?? null,
    sha256: obj.sha256 ?? null,
    etag: obj.etag,
    status: "ACTIVE",
    version: 1,
    createdBy: input.createdBy,
    createdAt: nowIso,
    updatedAt: nowIso,
    trashedAt: null,
    deletedAt: null,
  }

  const [, insertRes] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE media_objects
       SET unreferenced_at = NULL, updated_at = ?
       WHERE id = ?
         AND gc_state = 'LIVE'
         AND NOT EXISTS (
           SELECT 1 FROM pool_assets WHERE object_id = ? AND pool = ?
         )`
    ).bind(nowIso, objectId, objectId, input.pool),
    env.DB.prepare(
      `INSERT INTO pool_assets (
         object_id, pool, display_name, original_filename, search_text,
         status, version, created_by, created_at, updated_at, trashed_at, removed_at
       )
       SELECT ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, NULL, NULL
       WHERE changes() = 1`
    ).bind(
      objectId,
      input.pool,
      displayName,
      originalFilename,
      searchText,
      input.createdBy,
      nowIso,
      nowIso
    ),
    buildInsertEventStmt(
      env.DB,
      {
        pool: input.pool,
        assetId: objectId,
        assetVersion: 1,
        eventType: "CREATED",
        payload: attachedDto,
        createdAt: nowIso,
      },
      { onlyIfUpdated: true }
    ),
  ])

  if ((insertRes?.meta?.changes ?? 0) === 1) {
    const fresh = await getPoolAssetRowOrNull(env, input.pool, objectId)
    if (fresh) {
      return { asset: toPoolAssetDto(fresh), alreadyAttached: false }
    }
  }

  const raced = await getPoolAssetRowOrNull(env, input.pool, objectId)
  if (raced?.status === "ACTIVE") {
    return { asset: toPoolAssetDto(raced), alreadyAttached: true }
  }
  throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
}

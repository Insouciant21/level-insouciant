import {
  ACCEPTED_IMAGE_MIMES,
  buildPublicUrl,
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
  type MediaFormatBreakdown,
  type MediaStorageStats,
  type UploadSessionDto,
} from "@level-insouciant/media-client"

import type { TokenPrincipal } from "./auth"
import { purgeCdnCacheUrlWithRetryQueue } from "./cdn-purge"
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
  toAssetDto,
  toUploadSessionDto,
  type AssetRow,
  type UploadSessionRow,
} from "./db"
import { getCacheControl, type Env } from "./env"

const UPLOAD_TTL_MS = 5 * 60 * 1000
const BUFFERED_LEASE_MS = 5 * 60 * 1000
const PURGE_LEASE_MS = 2 * 60 * 1000
const R2_FREE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024
const ACCEPTED_MIME_SET = new Set<string>(ACCEPTED_IMAGE_MIMES)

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

export async function findActiveAssetBySha256(
  env: Env,
  input: {
    sha256: string
    sizeBytes: number
    mimeType: AcceptedImageMime
  }
): Promise<MediaAssetDto | null> {
  const row = await env.DB.prepare(
    `SELECT * FROM assets
     WHERE status = 'ACTIVE' AND sha256 = ? AND size_bytes = ? AND mime_type = ?
     ORDER BY created_at ASC, id ASC
     LIMIT 1`
  )
    .bind(input.sha256, input.sizeBytes, input.mimeType)
    .first<AssetRow>()
  return row ? toAssetDto(row) : null
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Unified upload session read authorization used by both REST GET and MCP get_upload_status:
 * - `assets:read` can inspect any upload session
 * - `uploads:delegate` or `assets:upload` can inspect ONLY sessions created by the same token
 */
export function canReadUploadSession(
  principal: TokenPrincipal,
  session: Pick<UploadSessionRow, "created_by">
): boolean {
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

function resolveOrderBy(sort?: string): string {
  switch (sort as MediaAssetSort | undefined) {
    case "created_asc":
      return "created_at ASC, id ASC"
    case "size_desc":
      return "size_bytes DESC, created_at DESC, id DESC"
    case "size_asc":
      return "size_bytes ASC, created_at DESC, id DESC"
    case "created_desc":
    default:
      return "created_at DESC, id DESC"
  }
}

export async function listAssetsFromDb(
  env: Env,
  input: {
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
  const orderBy = resolveOrderBy(input.sort?.trim().toLowerCase())
  const page = Math.min(100_000, Math.max(1, Math.floor(input.page ?? 1)))
  const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 24)))

  const conditions: string[] = []
  const binds: unknown[] = []

  if (statusParam === "trashed") {
    conditions.push("status IN ('TRASHED', 'PURGE_FAILED')")
  } else if (statusParam === "all") {
    conditions.push("status IN ('ACTIVE', 'TRASHED', 'PURGE_FAILED', 'PURGING')")
  } else {
    conditions.push("status = 'ACTIVE'")
  }

  if (mimeParam && ACCEPTED_MIME_SET.has(mimeParam)) {
    conditions.push("mime_type = ?")
    binds.push(mimeParam)
  }

  if (query) {
    conditions.push("instr(search_text, ?) > 0")
    binds.push(query)
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`
  const offset = (page - 1) * pageSize

  const [rowsResult, countResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT * FROM assets ${whereClause}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    ).bind(...binds, pageSize, offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS total FROM assets ${whereClause}`
    ).bind(...binds),
  ])

  const rows = (rowsResult?.results ?? []) as AssetRow[]
  const total = Number(
    (countResult?.results?.[0] as { total?: number } | undefined)?.total ?? 0
  )

  return {
    items: rows.map(toAssetDto),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  }
}

export async function getStorageStatsFromDb(
  env: Env
): Promise<MediaStorageStats> {
  const [summaryRes, formatRes, largestRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active_count,
         COALESCE(SUM(CASE WHEN status = 'ACTIVE' THEN size_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE WHEN status IN ('TRASHED', 'PURGE_FAILED') THEN 1 ELSE 0 END), 0) AS trashed_count,
         COALESCE(SUM(CASE WHEN status IN ('TRASHED', 'PURGE_FAILED') THEN size_bytes ELSE 0 END), 0) AS trashed_bytes
       FROM assets
       WHERE status IN ('ACTIVE', 'TRASHED', 'PURGE_FAILED')`
    ),
    env.DB.prepare(
      `SELECT mime_type, COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS size_bytes
       FROM assets
       WHERE status = 'ACTIVE'
       GROUP BY mime_type
       ORDER BY size_bytes DESC, mime_type ASC`
    ),
    env.DB.prepare(
      `SELECT * FROM assets
       WHERE status = 'ACTIVE'
       ORDER BY size_bytes DESC, id DESC
       LIMIT 10`
    ),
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
  const largestRows = (largestRes?.results ?? []) as AssetRow[]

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
    largestAssets: largestRows.map(toAssetDto),
  }
}

export async function getAssetFromDb(
  env: Env,
  id: string
): Promise<MediaAssetDto> {
  const row = await env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
    .bind(id)
    .first<AssetRow>()
  if (!row || row.status === "PENDING") {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  return toAssetDto(row)
}

async function resolveExistingIdempotentSession(
  env: Env,
  existing: UploadSessionRow,
  input: {
    filename: string
    mimeType: AcceptedImageMime
    sizeBytes: number
    originUrl: string
    rotateToken: boolean
  }
): Promise<{ session: UploadSessionDto; created: false }> {
  if (
    existing.original_filename !== input.filename ||
    existing.mime_type !== input.mimeType ||
    existing.expected_size !== input.sizeBytes
  ) {
    throw new MediaAppError("MEDIA_UPLOAD_CONFLICT", 409)
  }

  const nowIso = new Date().toISOString()

  if (existing.status === "COMPLETED") {
    const assetRow = await env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
      .bind(existing.asset_id)
      .first<AssetRow>()
    return {
      session: toUploadSessionDto(existing, input.originUrl, {
        asset: assetRow ? toAssetDto(assetRow) : null,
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

    // Do NOT silently rotate the winning session's token on concurrent/normal idempotent replay;
    // return 409 so the original winner's uploadToken stays valid unless rotation is explicitly requested.
    if (!input.rotateToken) {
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
    filename: string
    displayName?: string
    mimeType: string
    sizeBytes: number
    sha256?: string | null
    createdBy: string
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
        filename,
        mimeType,
        sizeBytes: input.sizeBytes,
        originUrl: input.originUrl,
        rotateToken,
      })
    }
  }

  // Pre-flight instant deduplication when caller supplies valid SHA-256 matching an ACTIVE asset
  if (preflightSha256) {
    const existingAsset = await findActiveAssetBySha256(env, {
      sha256: preflightSha256,
      sizeBytes: input.sizeBytes,
      mimeType,
    })
    if (existingAsset) {
      const nowIso = new Date().toISOString()
      const base = input.originUrl.replace(/\/+$/, "")
      const dedupUploadId = `dedup-${existingAsset.id}`
      return {
        session: {
          uploadId: dedupUploadId,
          assetId: existingAsset.id,
          objectKey: existingAsset.objectKey,
          uploadUrl: `${base}/api/v1/uploads/${encodeURIComponent(dedupUploadId)}`,
          expiresAt: nowIso,
          maxBytes: MAX_MEDIA_FILE_SIZE,
          expectedSize: existingAsset.sizeBytes,
          mimeType: existingAsset.mimeType,
          originalFilename: existingAsset.originalFilename,
          displayName: existingAsset.displayName,
          status: "COMPLETED",
          errorCode: null,
          asset: existingAsset,
          deduplicated: true,
        },
        created: false,
      }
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
        id, token_digest, asset_id, object_key, original_filename,
        display_name, mime_type, expected_size, idempotency_key,
        created_by, status, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
    )
      .bind(
        uploadId,
        tokenDigest,
        assetId,
        objectKey,
        filename,
        displayName,
        mimeType,
        input.sizeBytes,
        idempotencyKey,
        input.createdBy,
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
        // Concurrent initial creation loser: never rotate the winner's token!
        return resolveExistingIdempotentSession(env, winner, {
          filename,
          mimeType,
          sizeBytes: input.sizeBytes,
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

export async function saveBufferedImageWithSession(
  env: Env,
  input: {
    filename: string
    displayName?: string
    mimeType: string
    bytes: Uint8Array
    maxBytes: number
    createdBy: string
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

  const contentSha256 = await sha256HexBytes(input.bytes)
  const existingAsset = await findActiveAssetBySha256(env, {
    sha256: contentSha256,
    sizeBytes: input.bytes.byteLength,
    mimeType,
  })
  if (existingAsset) {
    return { asset: existingAsset, deduplicated: true }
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
  const displayName = (input.displayName?.trim() || filename).slice(0, 200)
  const { secret: internalToken } = generateToken("up")
  const tokenDigest = await sha256Hex(internalToken)

  await env.DB.prepare(
    `INSERT INTO upload_sessions (
      id, token_digest, asset_id, object_key, original_filename,
      display_name, mime_type, expected_size, created_by,
      status, expires_at, lease_expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'UPLOADING', ?, ?, ?, ?)`
  )
    .bind(
      sessionId,
      tokenDigest,
      assetId,
      objectKey,
      filename,
      displayName,
      mimeType,
      input.bytes.byteLength,
      input.createdBy,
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
    const [sessionUpdateRes] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'COMPLETED', error_code = NULL, updated_at = ?
         WHERE id = ? AND status = 'UPLOADING'`
      ).bind(completedAt, sessionId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO assets (
          id, display_name, object_key, public_url, original_filename,
          mime_type, size_bytes, width, height, sha256, etag, status, version, search_text,
          created_by, created_at, updated_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, ?
        WHERE changes() = 1`
      ).bind(
        asset.id,
        asset.displayName,
        asset.objectKey,
        asset.publicUrl,
        asset.originalFilename,
        asset.mimeType,
        asset.sizeBytes,
        asset.width ?? null,
        asset.height ?? null,
        contentSha256,
        asset.etag,
        searchText,
        asset.createdBy,
        asset.createdAt,
        asset.updatedAt
      ),
      buildInsertEventStmt(
        env.DB,
        {
          assetId: asset.id,
          assetVersion: 1,
          eventType: "CREATED",
          payload: asset,
          createdAt: completedAt,
        },
        { onlyIfUpdated: true }
      ),
    ])

    if ((sessionUpdateRes?.meta?.changes ?? 0) === 1) {
      return { asset, deduplicated: false }
    }

    const latest = await env.DB.prepare(
      `SELECT status FROM upload_sessions WHERE id = ?`
    )
      .bind(sessionId)
      .first<{ status: string }>()
    if (latest?.status === "COMPLETED") {
      const committed = await env.DB.prepare(
        `SELECT * FROM assets WHERE id = ?`
      )
        .bind(assetId)
        .first<AssetRow>()
      if (committed) return { asset: toAssetDto(committed), deduplicated: false }
    }

    // Session was expired/failed before commit: mark CLEANUP_PENDING so object cannot orphan.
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
      const committed = await env.DB.prepare(
        `SELECT * FROM assets WHERE id = ?`
      )
        .bind(assetId)
        .first<AssetRow>()
      if (committed) {
        return { asset: toAssetDto(committed), deduplicated: false }
      }
    } catch {
      // Session remains UPLOADING for scheduled reconciliation.
    }
    throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
  }
}

export async function renameAssetInDb(
  env: Env,
  id: string,
  rawDisplayName: string
): Promise<MediaAssetDto> {
  const displayName = rawDisplayName.trim()
  if (!displayName || displayName.length > 200) {
    throw new MediaAppError("INVALID_MEDIA_DISPLAY_NAME", 400)
  }

  const existing = await env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
    .bind(id)
    .first<AssetRow>()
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
    ...toAssetDto(existing),
    displayName,
    version: nextVersion,
    updatedAt: nowIso,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE assets
       SET display_name = ?, search_text = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ? AND status IN ('ACTIVE', 'TRASHED')`
    ).bind(displayName, searchText, nextVersion, nowIso, id, existing.version),
    buildInsertEventStmt(
      env.DB,
      {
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
  id: string
): Promise<MediaAssetDto> {
  const existing = await env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
    .bind(id)
    .first<AssetRow>()
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status === "TRASHED") {
    return toAssetDto(existing)
  }
  if (existing.status !== "ACTIVE") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  const nowIso = new Date().toISOString()
  const nextVersion = existing.version + 1
  const updated: MediaAssetDto = {
    ...toAssetDto(existing),
    status: "TRASHED",
    version: nextVersion,
    updatedAt: nowIso,
    trashedAt: nowIso,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE assets
       SET status = 'TRASHED', trashed_at = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ? AND status = 'ACTIVE'`
    ).bind(nowIso, nextVersion, nowIso, id, existing.version),
    buildInsertEventStmt(
      env.DB,
      {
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
  id: string
): Promise<MediaAssetDto> {
  const existing = await env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
    .bind(id)
    .first<AssetRow>()
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status === "ACTIVE") {
    return toAssetDto(existing)
  }
  if (existing.status !== "TRASHED") {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }

  const nowIso = new Date().toISOString()
  const nextVersion = existing.version + 1
  const updated: MediaAssetDto = {
    ...toAssetDto(existing),
    status: "ACTIVE",
    version: nextVersion,
    updatedAt: nowIso,
    trashedAt: null,
  }

  const [updateResult] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE assets
       SET status = 'ACTIVE', trashed_at = NULL, version = ?, updated_at = ?
       WHERE id = ? AND version = ? AND status = 'TRASHED'`
    ).bind(nextVersion, nowIso, id, existing.version),
    buildInsertEventStmt(
      env.DB,
      {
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

export async function purgeAssetInDb(
  env: Env,
  id: string,
  expectedVersion: number
): Promise<{ assetId: string; status: "DELETED"; cachePurged: boolean | null }> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 400)
  }

  const existing = await env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
    .bind(id)
    .first<AssetRow>()
  if (!existing) {
    throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
  }
  if (existing.status === "DELETED") {
    return { assetId: id, status: "DELETED", cachePurged: null }
  }
  if (
    existing.status !== "TRASHED" &&
    existing.status !== "PURGE_FAILED" &&
    existing.status !== "PURGING"
  ) {
    throw new MediaAppError("MEDIA_ASSET_NOT_AVAILABLE", 409)
  }
  if (existing.version !== expectedVersion) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  const now = new Date()
  const startIso = now.toISOString()
  const claimToken = createId()
  const leaseExpiresAt = new Date(now.getTime() + PURGE_LEASE_MS).toISOString()

  // Exclusive claim: another concurrent purge with an active lease is rejected with 409.
  const claim = await env.DB.prepare(
    `UPDATE assets
     SET status = 'PURGING', claim_token = ?, purge_lease_expires_at = ?, updated_at = ?
     WHERE id = ? AND version = ?
       AND (
         status IN ('TRASHED', 'PURGE_FAILED')
         OR (status = 'PURGING' AND (purge_lease_expires_at IS NULL OR purge_lease_expires_at <= ?))
       )`
  )
    .bind(claimToken, leaseExpiresAt, startIso, id, expectedVersion, startIso)
    .run()

  if ((claim.meta?.changes ?? 0) === 0) {
    throw new MediaAppError("MEDIA_ASSET_VERSION_CONFLICT", 409)
  }

  try {
    await env.BUCKET.delete(existing.object_key)
  } catch {
    await env.DB.prepare(
      `UPDATE assets
       SET status = 'PURGE_FAILED', purge_lease_expires_at = NULL, updated_at = ?
       WHERE id = ? AND claim_token = ? AND status = 'PURGING'`
    )
      .bind(new Date().toISOString(), id, claimToken)
      .run()
      .catch(() => undefined)
    throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
  }

  const deletedAt = new Date().toISOString()
  const nextVersion = existing.version + 1
  const tombstone: MediaAssetDto = {
    ...toAssetDto(existing),
    status: "DELETED",
    version: nextVersion,
    updatedAt: deletedAt,
    deletedAt,
  }

  try {
    const [finalizeRes] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE assets
         SET status = 'DELETED', deleted_at = ?, claim_token = NULL, purge_lease_expires_at = NULL, version = ?, updated_at = ?
         WHERE id = ? AND version = ? AND claim_token = ? AND status = 'PURGING'`
      ).bind(deletedAt, nextVersion, deletedAt, id, expectedVersion, claimToken),
      buildInsertEventStmt(
        env.DB,
        {
          assetId: id,
          assetVersion: nextVersion,
          eventType: "PURGED",
          payload: tombstone,
          createdAt: deletedAt,
        },
        { onlyIfUpdated: true }
      ),
    ])

    if ((finalizeRes?.meta?.changes ?? 0) === 1) {
      const cachePurged = await purgeCdnCacheUrlWithRetryQueue(
        env,
        existing.public_url
      )
      return { assetId: id, status: "DELETED", cachePurged }
    }

    // Never report DELETED unless database actually confirms DELETED.
    const latest = await env.DB.prepare(`SELECT status FROM assets WHERE id = ?`)
      .bind(id)
      .first<{ status: string }>()
    if (latest?.status === "DELETED") {
      const cachePurged = await purgeCdnCacheUrlWithRetryQueue(
        env,
        existing.public_url
      )
      return { assetId: id, status: "DELETED", cachePurged }
    }
    throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
  } catch (error) {
    if (error instanceof MediaAppError) throw error
    try {
      const check = await env.DB.prepare(
        `SELECT status FROM assets WHERE id = ?`
      )
        .bind(id)
        .first<{ status: string }>()
      if (check?.status === "DELETED") {
        const cachePurged = await purgeCdnCacheUrlWithRetryQueue(
          env,
          existing.public_url
        )
        return { assetId: id, status: "DELETED", cachePurged }
      }
      // Keep status = 'PURGING' with expired lease so cron and retries both finalize it cleanly.
      await env.DB.prepare(
        `UPDATE assets
         SET purge_lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND claim_token = ? AND status = 'PURGING'`
      )
        .bind(deletedAt, deletedAt, id, claimToken)
        .run()
    } catch {
      // Cron reconciliation will finalize once lease expires.
    }
    throw new MediaAppError("MEDIA_REQUEST_FAILED", 500)
  }
}

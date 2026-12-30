import {
  isValidMediaScope,
  MAX_MEDIA_FILE_SIZE,
  type AcceptedImageMime,
  type MediaAssetDto,
  type MediaAssetStatus,
  type MediaChangeEvent,
  type MediaChangeEventType,
  type MediaPoolDto,
  type MediaPoolManagedBy,
  type MediaPoolRefSummary,
  type MediaScope,
  type MediaTokenDto,
  type UploadSessionDto,
  type UploadSessionStatus,
} from "@level-insouciant/media-client"

export type PoolRow = {
  name: string
  display_name: string
  managed_by: string
  created_at: string
  active_count?: number | null
  trashed_count?: number | null
}

export type MediaObjectRow = {
  id: string
  object_key: string
  public_url: string
  mime_type: string
  size_bytes: number
  width?: number | null
  height?: number | null
  sha256?: string | null
  etag: string | null
  gc_state: string
  unreferenced_at: string | null
  claim_token?: string | null
  purge_lease_expires_at?: string | null
  created_at: string
  updated_at: string
  purged_at: string | null
}

export type PoolAssetJoinRow = {
  object_id: string
  pool: string
  pool_display_name?: string | null
  pool_managed_by?: string | null
  ref_count?: number | null
  display_name: string
  object_key: string
  public_url: string
  original_filename: string
  mime_type: string
  size_bytes: number
  width?: number | null
  height?: number | null
  sha256?: string | null
  etag: string | null
  status: string
  version: number
  search_text: string
  created_by: string | null
  created_at: string
  updated_at: string
  trashed_at: string | null
  removed_at: string | null
}

export type TokenRow = {
  id: string
  name: string
  prefix: string
  digest: string
  pool: string
  scopes: string
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
  created_at: string
}

export type UploadSessionRow = {
  id: string
  token_digest: string
  asset_id: string
  pool: string
  object_key: string
  original_filename: string
  display_name: string
  mime_type: string
  expected_size: number
  idempotency_key: string | null
  created_by: string | null
  status: string
  error_code: string | null
  expires_at: string
  lease_expires_at?: string | null
  deduplicated?: number | null
  allow_cross_owner_dedup?: number | null
  cleanup_object_key?: string | null
  expected_sha256?: string | null
  created_at: string
  updated_at: string
}

export type AssetEventRow = {
  seq: number
  pool: string
  asset_id: string
  asset_version: number
  event_type: string
  payload: string
  created_at: string
}

export function toPoolDto(row: PoolRow): MediaPoolDto {
  return {
    name: row.name,
    displayName: row.display_name,
    managedBy: (row.managed_by === "external"
      ? "external"
      : "admin") as MediaPoolManagedBy,
    ...(row.active_count !== undefined && row.active_count !== null
      ? { activeCount: Number(row.active_count) }
      : {}),
    ...(row.trashed_count !== undefined && row.trashed_count !== null
      ? { trashedCount: Number(row.trashed_count) }
      : {}),
    createdAt: row.created_at,
  }
}

export function toPoolAssetDto(
  row: PoolAssetJoinRow,
  options?: { poolRefs?: MediaPoolRefSummary[] }
): MediaAssetDto {
  return {
    id: row.object_id,
    pool: row.pool,
    ...(row.pool_display_name
      ? { poolDisplayName: row.pool_display_name }
      : {}),
    ...(row.pool_managed_by
      ? {
          poolManagedBy: (row.pool_managed_by === "external"
            ? "external"
            : "admin") as MediaPoolManagedBy,
        }
      : {}),
    ...(row.ref_count !== undefined && row.ref_count !== null
      ? { refCount: Number(row.ref_count) }
      : {}),
    ...(options?.poolRefs ? { poolRefs: options.poolRefs } : {}),
    displayName: row.display_name,
    objectKey: row.object_key,
    publicUrl: row.public_url,
    originalFilename: row.original_filename,
    mimeType: row.mime_type as AcceptedImageMime,
    sizeBytes: row.size_bytes,
    width: typeof row.width === "number" ? row.width : null,
    height: typeof row.height === "number" ? row.height : null,
    sha256: typeof row.sha256 === "string" ? row.sha256 : null,
    etag: row.etag,
    status: row.status as MediaAssetStatus,
    version: row.version,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trashedAt: row.trashed_at,
    deletedAt: row.removed_at,
  }
}

export function parseScopes(raw: string): MediaScope[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(isValidMediaScope)
}

export function toTokenDto(row: TokenRow): MediaTokenDto {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    pool: row.pool,
    scopes: parseScopes(row.scopes),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
  }
}

export function toUploadSessionDto(
  row: UploadSessionRow,
  originUrl: string,
  options?: {
    uploadToken?: string
    asset?: MediaAssetDto | null
    deduplicated?: boolean
  }
): UploadSessionDto {
  const base = originUrl.replace(/\/+$/, "")
  const isDeduplicated =
    options?.deduplicated !== undefined
      ? options.deduplicated
      : row.deduplicated === 1
  const resolvedObjectKey =
    row.status === "COMPLETED" && options?.asset
      ? options.asset.objectKey
      : row.object_key
  return {
    uploadId: row.id,
    assetId: row.asset_id,
    pool: row.pool,
    objectKey: resolvedObjectKey,
    uploadUrl: `${base}/api/v1/uploads/${encodeURIComponent(row.id)}`,
    ...(options?.uploadToken ? { uploadToken: options.uploadToken } : {}),
    expiresAt: row.expires_at,
    maxBytes: MAX_MEDIA_FILE_SIZE,
    expectedSize: row.expected_size,
    mimeType: row.mime_type as AcceptedImageMime,
    originalFilename: row.original_filename,
    displayName: row.display_name,
    status: row.status as UploadSessionStatus,
    errorCode: row.error_code,
    ...(options?.asset !== undefined ? { asset: options.asset } : {}),
    ...(isDeduplicated ? { deduplicated: true } : {}),
  }
}

export function toChangeEvent(row: AssetEventRow): MediaChangeEvent {
  let payload: MediaAssetDto | null = null
  try {
    payload = JSON.parse(row.payload) as MediaAssetDto | null
  } catch {
    payload = null
  }
  return {
    seq: row.seq,
    pool: row.pool,
    assetId: row.asset_id,
    assetVersion: row.asset_version,
    eventType: row.event_type as MediaChangeEventType,
    payload,
    createdAt: row.created_at,
  }
}

export function buildInsertEventStmt(
  db: D1Database,
  input: {
    pool: string
    assetId: string
    assetVersion: number
    eventType: MediaChangeEventType
    payload: MediaAssetDto | null
    createdAt: string
  },
  options?: { onlyIfUpdated?: boolean }
): D1PreparedStatement {
  if (options?.onlyIfUpdated) {
    return db
      .prepare(
        `INSERT INTO asset_events (pool, asset_id, asset_version, event_type, payload, created_at)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE changes() = 1`
      )
      .bind(
        input.pool,
        input.assetId,
        input.assetVersion,
        input.eventType,
        JSON.stringify(input.payload),
        input.createdAt
      )
  }

  return db
    .prepare(
      `INSERT INTO asset_events (pool, asset_id, asset_version, event_type, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      input.pool,
      input.assetId,
      input.assetVersion,
      input.eventType,
      JSON.stringify(input.payload),
      input.createdAt
    )
}

export const MEDIA_SCOPES = [
  "assets:read",
  "assets:upload",
  "assets:rename",
  "assets:trash",
  "assets:restore",
  "assets:delete",
  "changes:read",
  "uploads:delegate",
] as const

export type MediaScope = (typeof MEDIA_SCOPES)[number]

export type MediaPoolManagedBy = "admin" | "external"

export type MediaPoolDto = {
  name: string
  displayName: string
  managedBy: MediaPoolManagedBy
  activeCount?: number
  trashedCount?: number
  createdAt: string
}

export const MEDIA_TOKEN_PRESETS: Record<
  "picgo" | "blog" | "agent",
  readonly MediaScope[]
> = {
  picgo: ["assets:upload"],
  blog: [
    "assets:read",
    "assets:upload",
    "assets:rename",
    "assets:trash",
    "assets:restore",
    "assets:delete",
    "changes:read",
    "uploads:delegate",
  ],
  agent: ["assets:read", "assets:upload", "uploads:delegate"],
}

export const ACCEPTED_IMAGE_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const

export type AcceptedImageMime = (typeof ACCEPTED_IMAGE_MIMES)[number]

export type MediaAssetStatus =
  | "PENDING"
  | "ACTIVE"
  | "TRASHED"
  | "REMOVED"
  | "PURGING"
  | "DELETED"
  | "UPLOAD_FAILED"
  | "PURGE_FAILED"

export type MediaAssetListFilter = "active" | "trashed" | "all"

export type MediaAssetSort =
  | "created_desc"
  | "created_asc"
  | "size_desc"
  | "size_asc"

export type MediaPoolRefSummary = {
  pool: string
  poolDisplayName?: string
  poolManagedBy?: MediaPoolManagedBy
  displayName: string
  originalFilename: string
  status: "ACTIVE" | "TRASHED"
  version: number
  createdBy: string | null
  createdAt: string
  updatedAt: string
  trashedAt: string | null
}

export type MediaAssetDto = {
  id: string
  pool?: string
  poolDisplayName?: string
  poolManagedBy?: MediaPoolManagedBy
  refCount?: number
  poolRefs?: MediaPoolRefSummary[]
  displayName: string
  objectKey: string
  publicUrl: string
  originalFilename: string
  mimeType: AcceptedImageMime
  sizeBytes: number
  width?: number | null
  height?: number | null
  sha256?: string | null
  etag: string | null
  status: MediaAssetStatus
  version: number
  createdBy: string | null
  createdAt: string
  updatedAt: string
  trashedAt: string | null
  deletedAt: string | null
}

export type MediaFormatBreakdown = {
  mimeType: AcceptedImageMime
  count: number
  sizeBytes: number
}

export type MediaPoolStorageBreakdown = {
  pool: string
  displayName: string
  managedBy: MediaPoolManagedBy
  activeCount: number
  activeBytes: number
  trashedCount: number
  trashedBytes: number
}

export type MediaStorageStats = {
  activeCount: number
  activeBytes: number
  trashedCount: number
  trashedBytes: number
  gcPendingCount?: number
  gcPendingBytes?: number
  quotaBytes: number
  byFormat: MediaFormatBreakdown[]
  byPool?: MediaPoolStorageBreakdown[]
  largestAssets: MediaAssetDto[]
}

export type UploadSessionStatus =
  | "PENDING"
  | "UPLOADING"
  | "COMPLETED"
  | "CLEANUP_PENDING"
  | "FAILED"
  | "EXPIRED"

export type UploadSessionDto = {
  uploadId: string
  assetId: string
  pool?: string
  objectKey: string
  uploadUrl: string
  uploadToken?: string
  expiresAt: string
  maxBytes: number
  expectedSize: number
  mimeType: AcceptedImageMime
  originalFilename: string
  displayName: string
  status: UploadSessionStatus
  errorCode: string | null
  asset?: MediaAssetDto | null
  deduplicated?: boolean
}

export type MediaAssetListResponse = {
  items: MediaAssetDto[]
  page: number
  pageSize: number
  total: number
  totalPages: number
}

export type MediaChangeEventType =
  | "CREATED"
  | "RENAMED"
  | "TRASHED"
  | "RESTORED"
  | "UNLINKED"
  | "PURGED"

export type MediaChangeEvent = {
  seq: number
  pool?: string
  assetId: string
  assetVersion: number
  eventType: MediaChangeEventType
  payload: MediaAssetDto | null
  createdAt: string
}

export type MediaChangesResponse = {
  events: MediaChangeEvent[]
  nextSeq: number
  hasMore: boolean
}

export type MediaTokenDto = {
  id: string
  name: string
  prefix: string
  pool: string
  scopes: MediaScope[]
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
  createdAt: string
}

export type CreateMediaTokenResponse = {
  token: MediaTokenDto
  secret: string
}

export type UnlinkMediaAssetResult = {
  assetId: string
  pool: string
  status: "REMOVED"
  version: number
}

export type MediaBatchUnlinkResult = {
  succeeded: UnlinkMediaAssetResult[]
  failed: Array<{ id: string; error: string }>
}

export type MediaGcObjectSummary = {
  id: string
  objectKey: string
  publicUrl: string
  mimeType: AcceptedImageMime
  sizeBytes: number
  gcState: "LIVE" | "PURGING" | "PURGE_FAILED"
  unreferencedAt: string | null
  eligibleAt: string | null
  purgeLeaseExpiresAt: string | null
  updatedAt: string
}

export type MediaCdnPurgeQueueItem = {
  url: string
  attempts: number
  nextRetryAt: string
  updatedAt: string
}

export type MediaGcStatus = {
  gcEnabled: boolean
  gcGraceSeconds: number
  pendingCount: number
  pendingBytes: number
  eligibleCount: number
  purgingCount: number
  failedCount: number
  cdnPurgeQueueCount: number
  objects: MediaGcObjectSummary[]
  cdnPurgeQueue: MediaCdnPurgeQueueItem[]
}

export type MediaGcRunResult = {
  recovered: number
  expired: number
  failed: number
  purged: number
  status: MediaGcStatus
}

export type MediaErrorCode =
  | "AUTH_REQUIRED"
  | "FORBIDDEN"
  | "INVALID_MEDIA_FILE"
  | "MEDIA_FILE_TOO_LARGE"
  | "INVALID_MEDIA_TYPE"
  | "INVALID_MEDIA_SIGNATURE"
  | "INVALID_MEDIA_DISPLAY_NAME"
  | "MEDIA_ASSET_NOT_FOUND"
  | "MEDIA_ASSET_NOT_AVAILABLE"
  | "MEDIA_ASSET_VERSION_CONFLICT"
  | "MEDIA_UPLOAD_NOT_FOUND"
  | "MEDIA_UPLOAD_EXPIRED"
  | "MEDIA_UPLOAD_CONFLICT"
  | "MEDIA_UPLOAD_SIZE_MISMATCH"
  | "MEDIA_PURGE_FORBIDDEN"
  | "INVALID_MEDIA_POOL"
  | "MEDIA_POOL_NOT_FOUND"
  | "MEDIA_POOL_ALREADY_EXISTS"
  | "MEDIA_POOL_IN_USE"
  | "MEDIA_POOL_PROTECTED"
  | "MEDIA_POOL_EXTERNALLY_MANAGED"
  | "INVALID_IMPORT_URL"
  | "IMPORT_URL_BLOCKED"
  | "IMPORT_HOTLINK_FORBIDDEN"
  | "IMPORT_FETCH_FAILED"
  | "MEDIA_STORAGE_NOT_CONFIGURED"
  | "MEDIA_SERVICE_UNAVAILABLE"
  | "MEDIA_REQUEST_FAILED"

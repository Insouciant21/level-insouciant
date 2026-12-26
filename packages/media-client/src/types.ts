export const MEDIA_SCOPES = [
  "assets:read",
  "assets:upload",
  "assets:rename",
  "assets:trash",
  "assets:restore",
  "assets:purge",
  "changes:read",
  "uploads:delegate",
] as const

export type MediaScope = (typeof MEDIA_SCOPES)[number]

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
    "assets:purge",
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

export type PurgePolicy = "protected" | "standalone"

export type MediaAssetDto = {
  id: string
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

export type MediaStorageStats = {
  activeCount: number
  activeBytes: number
  trashedCount: number
  trashedBytes: number
  quotaBytes: number
  byFormat: MediaFormatBreakdown[]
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
  | "PURGED"

export type MediaChangeEvent = {
  seq: number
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
  | "INVALID_IMPORT_URL"
  | "IMPORT_URL_BLOCKED"
  | "IMPORT_HOTLINK_FORBIDDEN"
  | "IMPORT_FETCH_FAILED"
  | "MEDIA_STORAGE_NOT_CONFIGURED"
  | "MEDIA_SERVICE_UNAVAILABLE"
  | "MEDIA_REQUEST_FAILED"

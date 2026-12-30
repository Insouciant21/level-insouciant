import type {
  AcceptedImageMime,
  CreateMediaTokenResponse,
  MediaAssetDto,
  MediaAssetListResponse,
  MediaAssetSort,
  MediaBatchUnlinkResult,
  MediaGcRunResult,
  MediaGcStatus,
  MediaPoolDto,
  MediaPoolManagedBy,
  MediaScope,
  MediaStorageStats,
  MediaTokenDto,
  UnlinkMediaAssetResult,
  UploadSessionDto,
} from "@level-insouciant/media-client"
import { uploadDirectBytesWithMeta } from "@level-insouciant/media-client"

export type AdminMeResponse = {
  email: string
  publicBaseUrl: string
  imageTransformsEnabled?: boolean
  gcEnabled: boolean
  maxFileSize: number
  maxMultipartSize: number
  pools: MediaPoolDto[]
}

export type BatchActionResponse = {
  succeeded: MediaAssetDto[]
  failed: Array<{ id: string; error: string }>
}

const PREFLIGHT_HASH_MAX_BYTES = 25 * 1024 * 1024

async function computeFileSha256Hex(file: File): Promise<string | undefined> {
  if (
    file.size <= 0 ||
    file.size > PREFLIGHT_HASH_MAX_BYTES ||
    typeof crypto === "undefined" ||
    !crypto.subtle
  ) {
    return undefined
  }
  try {
    const buf = await file.arrayBuffer()
    const digest = await crypto.subtle.digest("SHA-256", buf)
    const bytes = new Uint8Array(digest)
    let hex = ""
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, "0")
    }
    return hex
  } catch {
    return undefined
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  })
  const text = await res.text()
  const data = text
    ? (JSON.parse(text) as T & { error?: string })
    : ({} as T & { error?: string })
  if (!res.ok) {
    throw new Error(data.error || `HTTP_${res.status}`)
  }
  return data
}

export function fetchMe(): Promise<AdminMeResponse> {
  return apiJson<AdminMeResponse>("/admin-api/me")
}

export async function fetchPools(): Promise<MediaPoolDto[]> {
  const { items } = await apiJson<{ items: MediaPoolDto[] }>("/admin-api/pools")
  return items
}

export async function createPool(input: {
  name: string
  displayName: string
  managedBy: MediaPoolManagedBy
}): Promise<MediaPoolDto> {
  const { data } = await apiJson<{ data: MediaPoolDto }>("/admin-api/pools", {
    method: "POST",
    body: JSON.stringify(input),
  })
  return data
}

export async function updatePool(
  name: string,
  input: {
    displayName?: string
    managedBy?: MediaPoolManagedBy
  }
): Promise<MediaPoolDto> {
  const { data } = await apiJson<{ data: MediaPoolDto }>(
    `/admin-api/pools/${encodeURIComponent(name)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    }
  )
  return data
}

export async function deletePool(name: string): Promise<void> {
  await apiJson(`/admin-api/pools/${encodeURIComponent(name)}`, {
    method: "DELETE",
  })
}

export async function fetchStorageStats(
  pool?: string | null
): Promise<MediaStorageStats> {
  const qs = pool ? `?pool=${encodeURIComponent(pool)}` : ""
  const { data } = await apiJson<{ data: MediaStorageStats }>(
    `/admin-api/stats${qs}`
  )
  return data
}

export function fetchAdminAssets(
  params: {
    pool?: string | null
    query?: string
    status?: "active" | "trashed"
    mimeType?: AcceptedImageMime | ""
    sort?: MediaAssetSort
    page?: number
    pageSize?: number
  },
  options?: { signal?: AbortSignal }
): Promise<MediaAssetListResponse> {
  const qs = new URLSearchParams()
  if (params.pool) qs.set("pool", params.pool)
  if (params.query?.trim()) qs.set("query", params.query.trim())
  if (params.status) qs.set("status", params.status)
  if (params.mimeType) qs.set("mimeType", params.mimeType)
  if (params.sort) qs.set("sort", params.sort)
  if (params.page) qs.set("page", String(params.page))
  if (params.pageSize) qs.set("pageSize", String(params.pageSize))
  const suffix = qs.toString()
  return apiJson<MediaAssetListResponse>(
    `/admin-api/assets${suffix ? `?${suffix}` : ""}`,
    { signal: options?.signal }
  )
}

export async function fetchAdminObjectRefs(
  id: string,
  options?: { signal?: AbortSignal }
): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/objects/${encodeURIComponent(id)}`,
    { signal: options?.signal }
  )
  return data
}

export async function uploadAdminFile(
  file: File,
  pool: string
): Promise<{ asset: MediaAssetDto; deduplicated: boolean }> {
  const sha256 = await computeFileSha256Hex(file)
  const { data: session } = await apiJson<{ data: UploadSessionDto }>(
    "/admin-api/uploads",
    {
      method: "POST",
      body: JSON.stringify({
        pool,
        filename: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        ...(sha256 ? { sha256 } : {}),
      }),
    }
  )

  if (session.status === "COMPLETED" && session.asset) {
    return {
      asset: session.asset,
      deduplicated: Boolean(session.deduplicated),
    }
  }

  if (!session.uploadToken) {
    throw new Error("MEDIA_REQUEST_FAILED")
  }

  return uploadDirectBytesWithMeta({
    uploadUrl: session.uploadUrl,
    uploadToken: session.uploadToken,
    body: file,
    contentType: file.type as AcceptedImageMime,
  })
}

export async function importAdminImageUrl(input: {
  pool: string
  url: string
  displayName?: string
}): Promise<{ asset: MediaAssetDto; deduplicated: boolean }> {
  const res = await apiJson<{ data: MediaAssetDto; deduplicated?: boolean }>(
    "/admin-api/assets/import-url",
    {
      method: "POST",
      body: JSON.stringify(input),
    }
  )
  return {
    asset: res.data,
    deduplicated: Boolean(res.deduplicated),
  }
}

export async function renameAdminAsset(
  pool: string,
  id: string,
  displayName: string
): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ displayName }),
    }
  )
  return data
}

export async function trashAdminAsset(
  pool: string,
  id: string
): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/${encodeURIComponent(id)}/trash`,
    { method: "POST" }
  )
  return data
}

export async function restoreAdminAsset(
  pool: string,
  id: string
): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/${encodeURIComponent(id)}/restore`,
    { method: "POST" }
  )
  return data
}

export function batchTrashAdminAssets(
  pool: string,
  ids: string[]
): Promise<BatchActionResponse> {
  return apiJson<BatchActionResponse>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/batch-trash`,
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    }
  )
}

export function batchRestoreAdminAssets(
  pool: string,
  ids: string[]
): Promise<BatchActionResponse> {
  return apiJson<BatchActionResponse>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/batch-restore`,
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    }
  )
}

export function unlinkAdminAsset(
  pool: string,
  id: string,
  expectedVersion: number
): Promise<UnlinkMediaAssetResult> {
  return apiJson<UnlinkMediaAssetResult>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/${encodeURIComponent(id)}/unlink`,
    {
      method: "POST",
      body: JSON.stringify({ expectedVersion }),
    }
  )
}

export function batchUnlinkAdminAssets(
  pool: string,
  items: Array<{ id: string; expectedVersion: number }>
): Promise<MediaBatchUnlinkResult> {
  return apiJson<MediaBatchUnlinkResult>(
    `/admin-api/pools/${encodeURIComponent(pool)}/assets/batch-unlink`,
    {
      method: "POST",
      body: JSON.stringify({ items }),
    }
  )
}

export async function fetchGcStatus(): Promise<MediaGcStatus> {
  const { data } = await apiJson<{ data: MediaGcStatus }>(
    "/admin-api/gc/status"
  )
  return data
}

export async function triggerGcRun(): Promise<MediaGcRunResult> {
  const { data } = await apiJson<{ data: MediaGcRunResult }>(
    "/admin-api/gc/run",
    { method: "POST" }
  )
  return data
}

export async function attachAdminObjectToPool(
  objectId: string,
  input: { pool: string; displayName?: string }
): Promise<{ asset: MediaAssetDto; alreadyAttached: boolean }> {
  const res = await apiJson<{
    data: MediaAssetDto
    alreadyAttached?: boolean
  }>(`/admin-api/objects/${encodeURIComponent(objectId)}/attach`, {
    method: "POST",
    body: JSON.stringify(input),
  })
  return {
    asset: res.data,
    alreadyAttached: Boolean(res.alreadyAttached),
  }
}

export async function fetchTokens(
  pool?: string | null
): Promise<MediaTokenDto[]> {
  const qs = pool ? `?pool=${encodeURIComponent(pool)}` : ""
  const { items } = await apiJson<{ items: MediaTokenDto[] }>(
    `/admin-api/tokens${qs}`
  )
  return items
}

export function createToken(input: {
  name: string
  pool: string
  scopes: MediaScope[]
  expiresInDays: number | null
}): Promise<CreateMediaTokenResponse> {
  return apiJson<CreateMediaTokenResponse>("/admin-api/tokens", {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export async function revokeToken(id: string): Promise<void> {
  await apiJson(`/admin-api/tokens/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
  })
}

import type {
  AcceptedImageMime,
  CreateMediaTokenResponse,
  MediaAssetDto,
  MediaAssetListResponse,
  MediaAssetSort,
  MediaScope,
  MediaStorageStats,
  MediaTokenDto,
  PurgePolicy,
  UploadSessionDto,
} from "@level-insouciant/media-client"
import { uploadDirectBytesWithMeta } from "@level-insouciant/media-client"

export type AdminMeResponse = {
  email: string
  publicBaseUrl: string
  imageTransformsEnabled?: boolean
  purgePolicy: PurgePolicy
  maxFileSize: number
  maxMultipartSize: number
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

export async function fetchStorageStats(): Promise<MediaStorageStats> {
  const { data } = await apiJson<{ data: MediaStorageStats }>("/admin-api/stats")
  return data
}

export function fetchAdminAssets(
  params: {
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

export async function uploadAdminFile(
  file: File
): Promise<{ asset: MediaAssetDto; deduplicated: boolean }> {
  const sha256 = await computeFileSha256Hex(file)
  const { data: session } = await apiJson<{ data: UploadSessionDto }>(
    "/admin-api/uploads",
    {
      method: "POST",
      body: JSON.stringify({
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
  id: string,
  displayName: string
): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/assets/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ displayName }),
    }
  )
  return data
}

export async function trashAdminAsset(id: string): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/assets/${encodeURIComponent(id)}/trash`,
    { method: "POST" }
  )
  return data
}

export async function restoreAdminAsset(id: string): Promise<MediaAssetDto> {
  const { data } = await apiJson<{ data: MediaAssetDto }>(
    `/admin-api/assets/${encodeURIComponent(id)}/restore`,
    { method: "POST" }
  )
  return data
}

export function batchTrashAdminAssets(
  ids: string[]
): Promise<BatchActionResponse> {
  return apiJson<BatchActionResponse>("/admin-api/assets/batch-trash", {
    method: "POST",
    body: JSON.stringify({ ids }),
  })
}

export function batchRestoreAdminAssets(
  ids: string[]
): Promise<BatchActionResponse> {
  return apiJson<BatchActionResponse>("/admin-api/assets/batch-restore", {
    method: "POST",
    body: JSON.stringify({ ids }),
  })
}

export async function purgeAdminAsset(
  id: string,
  expectedVersion: number
): Promise<void> {
  await apiJson(`/admin-api/assets/${encodeURIComponent(id)}/purge`, {
    method: "POST",
    body: JSON.stringify({ expectedVersion }),
  })
}

export async function fetchTokens(): Promise<MediaTokenDto[]> {
  const { items } = await apiJson<{ items: MediaTokenDto[] }>(
    "/admin-api/tokens"
  )
  return items
}

export function createToken(input: {
  name: string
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

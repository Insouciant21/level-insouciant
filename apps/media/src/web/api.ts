import type {
  AcceptedImageMime,
  CreateMediaTokenResponse,
  MediaAssetDto,
  MediaAssetListResponse,
  MediaScope,
  MediaTokenDto,
  PurgePolicy,
  UploadSessionDto,
} from "@level-insouciant/media-client"
import { uploadDirectBytes } from "@level-insouciant/media-client"

export type AdminMeResponse = {
  email: string
  publicBaseUrl: string
  imageTransformsEnabled?: boolean
  purgePolicy: PurgePolicy
  maxFileSize: number
  maxMultipartSize: number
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
  const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string })
  if (!res.ok) {
    throw new Error(data.error || `HTTP_${res.status}`)
  }
  return data
}

export function fetchMe(): Promise<AdminMeResponse> {
  return apiJson<AdminMeResponse>("/admin-api/me")
}

export function fetchAdminAssets(
  params: {
    query?: string
    status?: "active" | "trashed"
    page?: number
    pageSize?: number
  },
  options?: { signal?: AbortSignal }
): Promise<MediaAssetListResponse> {
  const qs = new URLSearchParams()
  if (params.query?.trim()) qs.set("query", params.query.trim())
  if (params.status) qs.set("status", params.status)
  if (params.page) qs.set("page", String(params.page))
  if (params.pageSize) qs.set("pageSize", String(params.pageSize))
  const suffix = qs.toString()
  return apiJson<MediaAssetListResponse>(
    `/admin-api/assets${suffix ? `?${suffix}` : ""}`,
    { signal: options?.signal }
  )
}

export async function uploadAdminFile(file: File): Promise<MediaAssetDto> {
  const { data: session } = await apiJson<{ data: UploadSessionDto }>(
    "/admin-api/uploads",
    {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
      }),
    }
  )

  if (!session.uploadToken) {
    throw new Error("MEDIA_REQUEST_FAILED")
  }

  return uploadDirectBytes({
    uploadUrl: session.uploadUrl,
    uploadToken: session.uploadToken,
    body: file,
    contentType: file.type as AcceptedImageMime,
  })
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

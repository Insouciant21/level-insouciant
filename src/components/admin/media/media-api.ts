import { createUploadScheduler } from "@level-insouciant/media-client"

import type {
  MediaAssetDetails,
  MediaAssetSummary,
  MediaListQuery,
  MediaListResult,
} from "@/lib/media/assets"
import type { MediaBackendMode } from "@/lib/media/config"
import { getMediaErrorMessage } from "@/lib/media/errors"
import type {
  RemoteUploadSessionResponse,
  SyncRemoteMediaResult,
} from "@/lib/media/remote-sync"

const blogUploadScheduler = createUploadScheduler()
let cachedBackendPromise: Promise<MediaBackendMode> | null = null

export function resetMediaClientBackendCacheForTests() {
  cachedBackendPromise = null
}

async function parseResponse<T>(response: Response): Promise<T> {
  const text = await response.text()
  let payload: unknown = null

  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }

  if (!response.ok) {
    const errorCode =
      typeof payload === "object" && payload !== null && "error" in payload
        ? (payload as { error?: string }).error
        : undefined
    throw new Error(getMediaErrorMessage(errorCode || "MEDIA_REQUEST_FAILED"))
  }

  return payload as T
}

async function getMediaBackend(): Promise<MediaBackendMode> {
  if (!cachedBackendPromise) {
    cachedBackendPromise = fetch("/api/admin/media/config", {
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error("MEDIA_SERVICE_UNAVAILABLE")
        }
        const data = (await res.json()) as { backend?: MediaBackendMode }
        return data.backend === "remote" ? "remote" : "local"
      })
      .catch((error) => {
        cachedBackendPromise = null
        throw error
      })
  }
  return cachedBackendPromise
}

type RequestOptions = {
  signal?: AbortSignal
}

export async function fetchMediaAssets(
  query: MediaListQuery = {},
  options?: RequestOptions
): Promise<MediaListResult> {
  const params = new URLSearchParams()

  if (query.query?.trim()) {
    params.set("query", query.query.trim())
  }

  if (query.status) {
    params.set("status", query.status)
  }

  if (query.page !== undefined) {
    params.set("page", String(query.page))
  }

  if (query.pageSize !== undefined) {
    params.set("pageSize", String(query.pageSize))
  }

  const search = params.toString()
  const response = await fetch(
    `/api/admin/media${search ? `?${search}` : ""}`,
    {
      cache: "no-store",
      signal: options?.signal,
    }
  )

  return parseResponse<MediaListResult>(response)
}

export async function fetchMediaAssetDetails(
  id: string,
  options?: RequestOptions
): Promise<MediaAssetDetails> {
  const response = await fetch(`/api/admin/media/${encodeURIComponent(id)}`, {
    cache: "no-store",
    signal: options?.signal,
  })

  return parseResponse<MediaAssetDetails>(response)
}

async function uploadMediaFileDirect(file: File): Promise<MediaAssetSummary> {
  const idempotencyKey =
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`

  const sessionRes = await fetch("/api/admin/media/upload-session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      filename: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    }),
  })
  const session = await parseResponse<RemoteUploadSessionResponse>(sessionRes)

  let putRes: Response
  try {
    putRes = await fetch(session.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session.uploadToken}`,
        "Content-Type": session.mimeType,
      },
      body: file,
    })
  } catch {
    throw new Error(getMediaErrorMessage("MEDIA_SERVICE_UNAVAILABLE"))
  }

  await parseResponse<unknown>(putRes)

  const completeRes = await fetch("/api/admin/media/upload-complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uploadId: session.uploadId }),
  })
  return parseResponse<MediaAssetSummary>(completeRes)
}

async function uploadMediaFileMultipart(file: File): Promise<MediaAssetSummary> {
  const formData = new FormData()
  formData.set("file", file)
  const response = await fetch("/api/admin/media", {
    method: "POST",
    body: formData,
  })

  return parseResponse<MediaAssetSummary>(response)
}

export async function uploadMediaFile(file: File): Promise<MediaAssetSummary> {
  return blogUploadScheduler.schedule(file.size, async () => {
    let backend: MediaBackendMode = "local"
    try {
      backend = await getMediaBackend()
    } catch {
      throw new Error(getMediaErrorMessage("MEDIA_SERVICE_UNAVAILABLE"))
    }

    if (backend === "remote") {
      return uploadMediaFileDirect(file)
    }

    return uploadMediaFileMultipart(file)
  })
}

export async function renameMediaAsset(
  id: string,
  displayName: string
): Promise<MediaAssetSummary> {
  const response = await fetch(`/api/admin/media/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName }),
  })

  return parseResponse<MediaAssetSummary>(response)
}

export async function deleteMediaAsset(
  id: string,
  options?: { retry?: boolean; purge?: boolean }
): Promise<{
  assetId: string
  status: string
  affectedArticleCount: number
  cachePurged?: boolean | null
  pendingReferenceCleanup?: boolean
}> {
  const params = new URLSearchParams()
  if (options?.retry) params.set("retry", "1")
  if (options?.purge) params.set("purge", "1")
  const qs = params.toString()
  const response = await fetch(
    `/api/admin/media/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`,
    { method: "DELETE" }
  )

  return parseResponse(response)
}

export async function purgeMediaAsset(id: string) {
  return deleteMediaAsset(id, { purge: true })
}

export async function retryMediaAssetDeletion(id: string) {
  return deleteMediaAsset(id, { retry: true })
}

export async function restoreMediaAsset(id: string): Promise<MediaAssetSummary> {
  const response = await fetch(
    `/api/admin/media/${encodeURIComponent(id)}/restore`,
    { method: "POST" }
  )

  return parseResponse<MediaAssetSummary>(response)
}

export async function syncRemoteMedia(): Promise<SyncRemoteMediaResult> {
  const response = await fetch("/api/admin/media/sync", {
    method: "POST",
  })

  return parseResponse<SyncRemoteMediaResult>(response)
}

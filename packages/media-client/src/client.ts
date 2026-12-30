import type {
  AcceptedImageMime,
  MediaAssetDto,
  MediaAssetListFilter,
  MediaAssetListResponse,
  MediaAssetSort,
  MediaChangesResponse,
  UnlinkMediaAssetResult,
  UploadSessionDto,
} from "./types.js"

export class MediaServiceError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message?: string) {
    super(message ?? code)
    this.name = "MediaServiceError"
    this.code = code
    this.status = status
  }
}

export type MediaServiceClientOptions = {
  baseUrl: string
  token: string
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
}

export type ListRemoteAssetsQuery = {
  query?: string
  status?: MediaAssetListFilter
  mimeType?: AcceptedImageMime
  sort?: MediaAssetSort
  page?: number
  pageSize?: number
}

export type CreateUploadSessionInput = {
  filename: string
  displayName?: string
  mimeType: AcceptedImageMime
  sizeBytes: number
  sha256?: string
  idempotencyKey?: string
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text()
  let payload: unknown = null
  let parsedOk = false

  if (text) {
    try {
      payload = JSON.parse(text)
      parsedOk = true
    } catch {
      payload = null
    }
  }

  if (!response.ok) {
    const code =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      typeof (payload as { error?: unknown }).error === "string"
        ? (payload as { error: string }).error
        : response.status >= 500
          ? "MEDIA_SERVICE_UNAVAILABLE"
          : "MEDIA_REQUEST_FAILED"

    throw new MediaServiceError(code, response.status)
  }

  if (!parsedOk) {
    throw new MediaServiceError("MEDIA_REQUEST_FAILED", response.status)
  }

  return payload as T
}

export function createMediaServiceClient(options: MediaServiceClientOptions) {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, "")
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 15_000

  async function request<T>(
    path: string,
    init: RequestInit = {}
  ): Promise<T> {
    const controller = new AbortController()
    const timer =
      timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null

    const headers = new Headers(init.headers)
    headers.set("Authorization", `Bearer ${options.token}`)

    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? controller.signal,
      })

      return await parseJsonResponse<T>(response)
    } catch (error) {
      if (error instanceof MediaServiceError) {
        throw error
      }
      throw new MediaServiceError("MEDIA_SERVICE_UNAVAILABLE", 503)
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }

  return {
    async health(): Promise<{ status: string }> {
      return request<{ status: string }>("/api/v1/health")
    },

    async listAssets(
      query: ListRemoteAssetsQuery = {}
    ): Promise<MediaAssetListResponse> {
      const params = new URLSearchParams()
      if (query.query?.trim()) params.set("query", query.query.trim())
      if (query.status) params.set("status", query.status)
      if (query.mimeType) params.set("mimeType", query.mimeType)
      if (query.sort) params.set("sort", query.sort)
      if (query.page !== undefined) params.set("page", String(query.page))
      if (query.pageSize !== undefined) {
        params.set("pageSize", String(query.pageSize))
      }
      const qs = params.toString()
      return request<MediaAssetListResponse>(
        `/api/v1/assets${qs ? `?${qs}` : ""}`
      )
    },

    async getAsset(id: string): Promise<MediaAssetDto> {
      const res = await request<{ data: MediaAssetDto }>(
        `/api/v1/assets/${encodeURIComponent(id)}`
      )
      return res.data
    },

    async createUploadSession(
      input: CreateUploadSessionInput
    ): Promise<UploadSessionDto> {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      }
      if (input.idempotencyKey) {
        headers["Idempotency-Key"] = input.idempotencyKey
      }
      const res = await request<{ data: UploadSessionDto }>("/api/v1/uploads", {
        method: "POST",
        headers,
        body: JSON.stringify({
          filename: input.filename,
          displayName: input.displayName,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          ...(input.sha256 ? { sha256: input.sha256 } : {}),
        }),
      })
      return res.data
    },

    async getUploadSession(uploadId: string): Promise<UploadSessionDto> {
      const res = await request<{ data: UploadSessionDto }>(
        `/api/v1/uploads/${encodeURIComponent(uploadId)}`
      )
      return res.data
    },

    async renameAsset(id: string, displayName: string): Promise<MediaAssetDto> {
      const res = await request<{ data: MediaAssetDto }>(
        `/api/v1/assets/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ displayName }),
        }
      )
      return res.data
    },

    async trashAsset(id: string): Promise<MediaAssetDto> {
      const res = await request<{ data: MediaAssetDto }>(
        `/api/v1/assets/${encodeURIComponent(id)}/trash`,
        { method: "POST" }
      )
      return res.data
    },

    async restoreAsset(id: string): Promise<MediaAssetDto> {
      const res = await request<{ data: MediaAssetDto }>(
        `/api/v1/assets/${encodeURIComponent(id)}/restore`,
        { method: "POST" }
      )
      return res.data
    },

    async unlinkAsset(
      id: string,
      expectedVersion: number
    ): Promise<UnlinkMediaAssetResult> {
      const res = await request<unknown>(
        `/api/v1/assets/${encodeURIComponent(id)}/unlink`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion }),
        }
      )

      if (
        !res ||
        typeof res !== "object" ||
        (res as Record<string, unknown>).assetId !== id ||
        (res as Record<string, unknown>).status !== "REMOVED" ||
        typeof (res as Record<string, unknown>).pool !== "string" ||
        typeof (res as Record<string, unknown>).version !== "number"
      ) {
        throw new MediaServiceError(
          "MEDIA_SERVICE_UNAVAILABLE",
          502,
          "Invalid unlink response from media service"
        )
      }

      const rec = res as Record<string, unknown>
      return {
        assetId: id,
        pool: rec.pool as string,
        status: "REMOVED",
        version: rec.version as number,
      }
    },

    async purgeAsset(
      id: string,
      expectedVersion: number
    ): Promise<{
      assetId: string
      status: "DELETED"
      cachePurged?: boolean | null
    }> {
      const res = await request<unknown>(
        `/api/v1/assets/${encodeURIComponent(id)}/purge`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion }),
        }
      )

      if (
        !res ||
        typeof res !== "object" ||
        (res as Record<string, unknown>).assetId !== id ||
        (res as Record<string, unknown>).status !== "DELETED"
      ) {
        throw new MediaServiceError(
          "MEDIA_SERVICE_UNAVAILABLE",
          502,
          "Invalid purge response from media service"
        )
      }

      const rawCachePurged = (res as Record<string, unknown>).cachePurged
      const cachePurged =
        typeof rawCachePurged === "boolean" || rawCachePurged === null
          ? rawCachePurged
          : undefined

      return {
        assetId: id,
        status: "DELETED",
        ...(cachePurged !== undefined ? { cachePurged } : {}),
      }
    },

    async listChanges(
      afterSeq: number,
      limit = 100
    ): Promise<MediaChangesResponse> {
      const params = new URLSearchParams({
        after: String(Math.max(0, Math.floor(afterSeq))),
        limit: String(Math.min(500, Math.max(1, Math.floor(limit)))),
      })
      return request<MediaChangesResponse>(`/api/v1/changes?${params.toString()}`)
    },
  }
}

export async function uploadDirectBytesWithMeta(input: {
  uploadUrl: string
  uploadToken: string
  body: Blob | ArrayBuffer | Uint8Array
  contentType: AcceptedImageMime
  fetch?: typeof globalThis.fetch
}): Promise<{ asset: MediaAssetDto; deduplicated: boolean }> {
  const fetchImpl = input.fetch ?? globalThis.fetch
  const bodyPayload =
    input.body instanceof Uint8Array
      ? new Blob([new Uint8Array(input.body)], { type: input.contentType })
      : input.body

  const response = await fetchImpl(input.uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${input.uploadToken}`,
      "Content-Type": input.contentType,
    },
    body: bodyPayload,
  })

  const res = await parseJsonResponse<{
    data: MediaAssetDto
    deduplicated?: boolean
  }>(response)
  return {
    asset: res.data,
    deduplicated: Boolean(res.deduplicated),
  }
}

export async function uploadDirectBytes(input: {
  uploadUrl: string
  uploadToken: string
  body: Blob | ArrayBuffer | Uint8Array
  contentType: AcceptedImageMime
  fetch?: typeof globalThis.fetch
}): Promise<MediaAssetDto> {
  const { asset } = await uploadDirectBytesWithMeta(input)
  return asset
}

import { Hono, type Context } from "hono"
import { MAX_MULTIPART_FILE_SIZE } from "@level-insouciant/media-client"

import {
  getAssetFromDb,
  isPlainObject,
  listAssetsFromDb,
  MediaAppError,
  purgeAssetInDb,
  renameAssetInDb,
  restoreAssetInDb,
  saveBufferedImageWithSession,
  trashAssetInDb,
} from "../asset-service"
import { requireAnyScope, type AppVariables } from "../auth"
import type { Env } from "../env"

const MULTIPART_OVERHEAD_BYTES = 64 * 1024

function getMultipartLimit(env: Env): number {
  const custom = Number(env.MAX_MULTIPART_BYTES)
  if (Number.isInteger(custom) && custom > 0) {
    return custom
  }
  return MAX_MULTIPART_FILE_SIZE
}

async function readBoundedBody(
  request: Request,
  maxBytes: number
): Promise<Uint8Array> {
  const body = request.body
  if (!body) {
    return new Uint8Array(0)
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new MediaAppError("MEDIA_FILE_TOO_LARGE", 400)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function handleError(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
  error: unknown
) {
  if (error instanceof MediaAppError) {
    return c.json({ error: error.code }, error.status)
  }
  return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
}

export function createAssetRoutes() {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>()

  router.get("/api/v1/assets", requireAnyScope("assets:read"), async (c) => {
    const pageRaw = Number(c.req.query("page") ?? "1")
    const pageSizeRaw = Number(c.req.query("pageSize") ?? "24")
    const result = await listAssetsFromDb(c.env, {
      query: c.req.query("query"),
      status: c.req.query("status"),
      page: Number.isFinite(pageRaw) ? pageRaw : 1,
      pageSize: Number.isFinite(pageSizeRaw) ? pageSizeRaw : 24,
    })
    return c.json(result)
  })

  // PicGo / Typora compatible single-file multipart upload (strictly bounded even without Content-Length).
  router.post("/api/v1/assets", requireAnyScope("assets:upload"), async (c) => {
    const principal = c.get("principal")!
    const maxMultipartBytes = getMultipartLimit(c.env)
    const maxRawBodyBytes = maxMultipartBytes + MULTIPART_OVERHEAD_BYTES

    const contentLengthHeader = c.req.header("Content-Length")
    if (contentLengthHeader) {
      const length = Number(contentLengthHeader)
      if (Number.isFinite(length) && length > maxRawBodyBytes) {
        return c.json({ error: "MEDIA_FILE_TOO_LARGE" }, 400)
      }
    }

    let rawBytes: Uint8Array
    try {
      rawBytes = await readBoundedBody(c.req.raw, maxRawBodyBytes)
    } catch (error) {
      return handleError(c, error)
    }

    let file: File | null = null
    let customDisplayName = ""
    try {
      const boundedReq = new Request(c.req.url, {
        method: "POST",
        headers: {
          "Content-Type": c.req.header("Content-Type") ?? "",
        },
        body: rawBytes,
      })
      const formData = await boundedReq.formData()
      const value = formData.get("file")
      if (value instanceof File) {
        file = value
      }
      const displayField = formData.get("displayName")
      if (typeof displayField === "string") {
        customDisplayName = displayField.trim()
      }
    } catch {
      return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
    }

    if (!file) {
      return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
    }

    try {
      const fileBytes = new Uint8Array(await file.arrayBuffer())
      const asset = await saveBufferedImageWithSession(c.env, {
        filename: file.name,
        displayName: customDisplayName || undefined,
        mimeType: file.type,
        bytes: fileBytes,
        maxBytes: maxMultipartBytes,
        createdBy: principal.tokenId,
      })
      return c.json(
        { data: { ...asset, url: asset.publicUrl }, url: asset.publicUrl },
        201
      )
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.get("/api/v1/assets/:id", requireAnyScope("assets:read"), async (c) => {
    const id = c.req.param("id") ?? ""
    try {
      const asset = await getAssetFromDb(c.env, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.patch(
    "/api/v1/assets/:id",
    requireAnyScope("assets:rename"),
    async (c) => {
      const id = c.req.param("id") ?? ""
      let rawBody: unknown
      try {
        rawBody = await c.req.json()
      } catch {
        return c.json({ error: "INVALID_MEDIA_DISPLAY_NAME" }, 400)
      }

      if (!isPlainObject(rawBody) || typeof rawBody.displayName !== "string") {
        return c.json({ error: "INVALID_MEDIA_DISPLAY_NAME" }, 400)
      }

      try {
        const updated = await renameAssetInDb(c.env, id, rawBody.displayName)
        return c.json({ data: updated })
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  const trashHandler = async (
    c: Context<{ Bindings: Env; Variables: AppVariables }>
  ) => {
    const id = c.req.param("id") ?? ""
    try {
      const updated = await trashAssetInDb(c.env, id)
      return c.json({ data: updated })
    } catch (error) {
      return handleError(c, error)
    }
  }

  router.post(
    "/api/v1/assets/:id/trash",
    requireAnyScope("assets:trash"),
    trashHandler
  )
  router.delete(
    "/api/v1/assets/:id",
    requireAnyScope("assets:trash"),
    trashHandler
  )

  router.post(
    "/api/v1/assets/:id/restore",
    requireAnyScope("assets:restore"),
    async (c) => {
      const id = c.req.param("id") ?? ""
      try {
        const updated = await restoreAssetInDb(c.env, id)
        return c.json({ data: updated })
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  router.post(
    "/api/v1/assets/:id/purge",
    requireAnyScope("assets:purge"),
    async (c) => {
      const id = c.req.param("id") ?? ""
      let rawBody: unknown
      try {
        rawBody = await c.req.json()
      } catch {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 400)
      }

      if (
        !isPlainObject(rawBody) ||
        typeof rawBody.expectedVersion !== "number"
      ) {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 400)
      }

      try {
        const result = await purgeAssetInDb(
          c.env,
          id,
          rawBody.expectedVersion
        )
        return c.json(result)
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  return router
}

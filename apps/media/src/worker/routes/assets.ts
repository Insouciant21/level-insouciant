import { Hono, type Context } from "hono"
import { MAX_MULTIPART_FILE_SIZE } from "@level-insouciant/media-client"

import {
  getPoolAssetFromDb,
  getPoolStorageStatsFromDb,
  isPlainObject,
  listPoolAssetsFromDb,
  MediaAppError,
  renameAssetInDb,
  restoreAssetInDb,
  saveBufferedImageWithSession,
  trashAssetInDb,
  unlinkAssetInDb,
} from "../asset-service"
import { requireAnyScope, type AppVariables } from "../auth"
import type { Env } from "../env"
import { readBoundedBody } from "../http-utils"
import { importImageFromUrl } from "../url-import"

const MULTIPART_OVERHEAD_BYTES = 64 * 1024

function getMultipartLimit(env: Env): number {
  const custom = Number(env.MAX_MULTIPART_BYTES)
  if (Number.isInteger(custom) && custom > 0) {
    return custom
  }
  return MAX_MULTIPART_FILE_SIZE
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
    const principal = c.get("principal")!
    const pageRaw = Number(c.req.query("page") ?? "1")
    const pageSizeRaw = Number(c.req.query("pageSize") ?? "24")
    const result = await listPoolAssetsFromDb(c.env, {
      pool: principal.pool,
      query: c.req.query("query"),
      status: c.req.query("status"),
      mimeType: c.req.query("mimeType"),
      sort: c.req.query("sort"),
      page: Number.isFinite(pageRaw) ? pageRaw : 1,
      pageSize: Number.isFinite(pageSizeRaw) ? pageSizeRaw : 24,
    })
    return c.json(result)
  })

  router.get("/api/v1/stats", requireAnyScope("assets:read"), async (c) => {
    const principal = c.get("principal")!
    const stats = await getPoolStorageStatsFromDb(c.env, principal.pool)
    return c.json({ data: stats })
  })

  router.post(
    "/api/v1/assets/import-url",
    requireAnyScope("assets:upload"),
    async (c) => {
      const principal = c.get("principal")!
      let rawBody: unknown
      try {
        rawBody = await c.req.json()
      } catch {
        return c.json({ error: "INVALID_IMPORT_URL" }, 400)
      }
      if (!isPlainObject(rawBody) || typeof rawBody.url !== "string") {
        return c.json({ error: "INVALID_IMPORT_URL" }, 400)
      }

      try {
        const { asset, deduplicated } = await importImageFromUrl(c.env, {
          pool: principal.pool,
          url: rawBody.url,
          displayName:
            typeof rawBody.displayName === "string"
              ? rawBody.displayName
              : undefined,
          createdBy: principal.tokenId,
          canReadAllAssets: principal.scopes.has("assets:read"),
        })
        return c.json(
          {
            data: { ...asset, url: asset.publicUrl },
            url: asset.publicUrl,
            deduplicated,
          },
          deduplicated ? 200 : 201
        )
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  // PicGo / Typora compatible single-file multipart upload (strictly bounded even without Content-Length).
  router.post("/api/v1/assets", requireAnyScope("assets:upload"), async (c) => {
    const principal = c.get("principal")!
    const maxMultipartBytes = getMultipartLimit(c.env)
    const maxRawBodyBytes = maxMultipartBytes + MULTIPART_OVERHEAD_BYTES

    let rawBytes: Uint8Array
    try {
      rawBytes = await readBoundedBody(
        c.req.raw,
        maxRawBodyBytes,
        "MEDIA_FILE_TOO_LARGE",
        400
      )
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
      const { asset, deduplicated } = await saveBufferedImageWithSession(
        c.env,
        {
          pool: principal.pool,
          filename: file.name,
          displayName: customDisplayName || undefined,
          mimeType: file.type,
          bytes: fileBytes,
          maxBytes: maxMultipartBytes,
          createdBy: principal.tokenId,
          canReadAllAssets: principal.scopes.has("assets:read"),
        }
      )
      return c.json(
        {
          data: { ...asset, url: asset.publicUrl },
          url: asset.publicUrl,
          deduplicated,
        },
        deduplicated ? 200 : 201
      )
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.get("/api/v1/assets/:id", requireAnyScope("assets:read"), async (c) => {
    const principal = c.get("principal")!
    const id = c.req.param("id") ?? ""
    try {
      const asset = await getPoolAssetFromDb(c.env, principal.pool, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.patch(
    "/api/v1/assets/:id",
    requireAnyScope("assets:rename"),
    async (c) => {
      const principal = c.get("principal")!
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
        const updated = await renameAssetInDb(
          c.env,
          principal.pool,
          id,
          rawBody.displayName
        )
        return c.json({ data: updated })
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  const trashHandler = async (
    c: Context<{ Bindings: Env; Variables: AppVariables }>
  ) => {
    const principal = c.get("principal")!
    const id = c.req.param("id") ?? ""
    try {
      const updated = await trashAssetInDb(c.env, principal.pool, id)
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
      const principal = c.get("principal")!
      const id = c.req.param("id") ?? ""
      try {
        const updated = await restoreAssetInDb(c.env, principal.pool, id)
        return c.json({ data: updated })
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  router.post(
    "/api/v1/assets/:id/unlink",
    requireAnyScope("assets:delete"),
    async (c) => {
      const principal = c.get("principal")!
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
        const result = await unlinkAssetInDb(
          c.env,
          principal.pool,
          id,
          rawBody.expectedVersion
        )
        return c.json(result)
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  // Transitional compatibility alias until PR 2 switches Blog (`src/lib/media`) to `/unlink`.
  // Strictly enforces pool isolation and delegates to per-pool unlink (never directly purges R2).
  router.post(
    "/api/v1/assets/:id/purge",
    requireAnyScope("assets:delete"),
    async (c) => {
      const principal = c.get("principal")!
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
        const result = await unlinkAssetInDb(
          c.env,
          principal.pool,
          id,
          rawBody.expectedVersion
        )
        return c.json({
          assetId: result.assetId,
          status: "DELETED" as const,
          cachePurged: null,
        })
      } catch (error) {
        return handleError(c, error)
      }
    }
  )

  return router
}

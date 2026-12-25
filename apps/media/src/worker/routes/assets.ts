import { Hono, type Context } from "hono"
import {
  buildPublicUrl,
  MAX_MULTIPART_FILE_SIZE,
  normalizeSearchText,
  validateImageFileMetadata,
  validateImageSignature,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import { requireAnyScope, type AppVariables } from "../auth"
import { createId, createObjectKey } from "../crypto"
import { buildInsertEventStmt, toAssetDto, type AssetRow } from "../db"
import { getCacheControl, getPurgePolicy, type Env } from "../env"

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

function getMultipartLimit(env: Env): number {
  const custom = Number(env.MAX_MULTIPART_BYTES)
  if (Number.isInteger(custom) && custom > 0) {
    return custom
  }
  return MAX_MULTIPART_FILE_SIZE
}

export function createAssetRoutes() {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>()

  router.get("/api/v1/assets", requireAnyScope("assets:read"), async (c) => {
    const query = c.req.query("query")?.trim().toLowerCase() ?? ""
    const statusParam = c.req.query("status")?.trim().toLowerCase() ?? "active"
    const page = clampInt(c.req.query("page"), 1, 1, 100_000)
    const pageSize = clampInt(c.req.query("pageSize"), 24, 1, 100)

    const conditions: string[] = []
    const binds: unknown[] = []

    if (statusParam === "trashed") {
      conditions.push("status = 'TRASHED'")
    } else if (statusParam === "all") {
      conditions.push("status IN ('ACTIVE', 'TRASHED', 'PURGE_FAILED')")
    } else {
      conditions.push("status = 'ACTIVE'")
    }

    if (query) {
      // Use instr() on normalized search_text to avoid D1 LIKE 50-byte pattern limit.
      conditions.push("instr(search_text, ?) > 0")
      binds.push(query)
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`
    const offset = (page - 1) * pageSize

    const [rowsResult, countResult] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT * FROM assets ${whereClause}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`
      ).bind(...binds, pageSize, offset),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS total FROM assets ${whereClause}`
      ).bind(...binds),
    ])

    const rows = (rowsResult?.results ?? []) as AssetRow[]
    const total = Number(
      ((countResult?.results?.[0] as { total?: number } | undefined)?.total) ?? 0
    )

    return c.json({
      items: rows.map(toAssetDto),
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    })
  })

  // PicGo / Typora compatible single-file multipart upload (bounded size).
  router.post("/api/v1/assets", requireAnyScope("assets:upload"), async (c) => {
    const principal = c.get("principal")!
    const maxMultipartBytes = getMultipartLimit(c.env)
    const contentLengthHeader = c.req.header("Content-Length")
    if (contentLengthHeader) {
      const length = Number(contentLengthHeader)
      if (Number.isFinite(length) && length > maxMultipartBytes + 64 * 1024) {
        return c.json({ error: "MEDIA_FILE_TOO_LARGE" }, 400)
      }
    }

    let file: File | null = null
    let customDisplayName = ""
    try {
      const formData = await c.req.formData()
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

    let mimeType: AcceptedImageMime
    try {
      mimeType = validateImageFileMetadata(
        {
          filename: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
        },
        maxMultipartBytes
      )
    } catch (error) {
      const code =
        error instanceof Error ? error.message : "INVALID_MEDIA_FILE"
      return c.json({ error: code }, 400)
    }

    const headerSlice = new Uint8Array(
      await file.slice(0, Math.min(file.size, 64)).arrayBuffer()
    )
    try {
      validateImageSignature(headerSlice, mimeType)
    } catch {
      return c.json({ error: "INVALID_MEDIA_SIGNATURE" }, 400)
    }

    const now = new Date()
    const nowIso = now.toISOString()
    const assetId = createId()
    const objectKey = createObjectKey(file.name, mimeType, now)
    const displayName = (customDisplayName || file.name.trim()).slice(0, 200)

    const putObject = await c.env.BUCKET.put(objectKey, await file.arrayBuffer(), {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      httpMetadata: {
        contentType: mimeType,
        cacheControl: getCacheControl(c.env),
      },
    })

    if (!putObject) {
      return c.json({ error: "MEDIA_UPLOAD_CONFLICT" }, 409)
    }

    const publicUrl = buildPublicUrl(c.env.PUBLIC_BASE_URL, objectKey)
    const searchText = normalizeSearchText(displayName, file.name)
    const asset: MediaAssetDto = {
      id: assetId,
      displayName,
      objectKey,
      publicUrl,
      originalFilename: file.name,
      mimeType,
      sizeBytes: putObject.size,
      etag: putObject.etag,
      status: "ACTIVE",
      version: 1,
      createdBy: principal.tokenId,
      createdAt: nowIso,
      updatedAt: nowIso,
      trashedAt: null,
      deletedAt: null,
    }

    try {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO assets (
            id, display_name, object_key, public_url, original_filename,
            mime_type, size_bytes, etag, status, version, search_text,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, ?)`
        ).bind(
          asset.id,
          asset.displayName,
          asset.objectKey,
          asset.publicUrl,
          asset.originalFilename,
          asset.mimeType,
          asset.sizeBytes,
          asset.etag,
          searchText,
          asset.createdBy,
          asset.createdAt,
          asset.updatedAt
        ),
        buildInsertEventStmt(c.env.DB, {
          assetId: asset.id,
          assetVersion: 1,
          eventType: "CREATED",
          payload: asset,
          createdAt: nowIso,
        }),
      ])
    } catch {
      await c.env.BUCKET.delete(objectKey).catch(() => undefined)
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
    }

    return c.json(
      { data: { ...asset, url: asset.publicUrl }, url: asset.publicUrl },
      201
    )
  })

  router.get("/api/v1/assets/:id", requireAnyScope("assets:read"), async (c) => {
    const id = c.req.param("id") ?? ""
    if (!id) {
      return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
    }
    const row = await c.env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
      .bind(id)
      .first<AssetRow>()

    if (!row || row.status === "PENDING") {
      return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
    }

    return c.json({ data: toAssetDto(row) })
  })

  router.patch(
    "/api/v1/assets/:id",
    requireAnyScope("assets:rename"),
    async (c) => {
      const id = c.req.param("id") ?? ""
      if (!id) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }
      let displayName = ""
      try {
        const body = (await c.req.json()) as { displayName?: unknown }
        if (typeof body.displayName === "string") {
          displayName = body.displayName.trim()
        }
      } catch {
        return c.json({ error: "INVALID_MEDIA_DISPLAY_NAME" }, 400)
      }

      if (!displayName || displayName.length > 200) {
        return c.json({ error: "INVALID_MEDIA_DISPLAY_NAME" }, 400)
      }

      const existing = await c.env.DB.prepare(
        `SELECT * FROM assets WHERE id = ?`
      )
        .bind(id)
        .first<AssetRow>()

      if (!existing) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }

      if (existing.status !== "ACTIVE" && existing.status !== "TRASHED") {
        return c.json({ error: "MEDIA_ASSET_NOT_AVAILABLE" }, 409)
      }

      const nowIso = new Date().toISOString()
      const nextVersion = existing.version + 1
      const searchText = normalizeSearchText(
        displayName,
        existing.original_filename
      )

      const updated: MediaAssetDto = {
        ...toAssetDto(existing),
        displayName,
        version: nextVersion,
        updatedAt: nowIso,
      }

      const [updateResult] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE assets
           SET display_name = ?, search_text = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ? AND status IN ('ACTIVE', 'TRASHED')`
        ).bind(displayName, searchText, nextVersion, nowIso, id, existing.version),
        buildInsertEventStmt(
          c.env.DB,
          {
            assetId: id,
            assetVersion: nextVersion,
            eventType: "RENAMED",
            payload: updated,
            createdAt: nowIso,
          },
          { onlyIfUpdated: true }
        ),
      ])

      if ((updateResult?.meta?.changes ?? 0) === 0) {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 409)
      }

      return c.json({ data: updated })
    }
  )

  const trashHandler = async (
    c: Context<{ Bindings: Env; Variables: AppVariables }>
  ) => {
    const id = c.req.param("id") ?? ""
    if (!id) {
      return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
    }
    const existing = await c.env.DB.prepare(`SELECT * FROM assets WHERE id = ?`)
      .bind(id)
      .first<AssetRow>()

    if (!existing) {
      return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
    }

    if (existing.status === "TRASHED") {
      return c.json({ data: toAssetDto(existing) })
    }

    if (existing.status !== "ACTIVE") {
      return c.json({ error: "MEDIA_ASSET_NOT_AVAILABLE" }, 409)
    }

    const nowIso = new Date().toISOString()
    const nextVersion = existing.version + 1
    const updated: MediaAssetDto = {
      ...toAssetDto(existing),
      status: "TRASHED",
      version: nextVersion,
      updatedAt: nowIso,
      trashedAt: nowIso,
    }

    const [updateResult] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE assets
         SET status = 'TRASHED', trashed_at = ?, version = ?, updated_at = ?
         WHERE id = ? AND version = ? AND status = 'ACTIVE'`
      ).bind(nowIso, nextVersion, nowIso, id, existing.version),
      buildInsertEventStmt(
        c.env.DB,
        {
          assetId: id,
          assetVersion: nextVersion,
          eventType: "TRASHED",
          payload: updated,
          createdAt: nowIso,
        },
        { onlyIfUpdated: true }
      ),
    ])

    if ((updateResult?.meta?.changes ?? 0) === 0) {
      return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 409)
    }

    return c.json({ data: updated })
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
      if (!id) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }
      const existing = await c.env.DB.prepare(
        `SELECT * FROM assets WHERE id = ?`
      )
        .bind(id)
        .first<AssetRow>()

      if (!existing) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }

      if (existing.status === "ACTIVE") {
        return c.json({ data: toAssetDto(existing) })
      }

      if (existing.status !== "TRASHED") {
        return c.json({ error: "MEDIA_ASSET_NOT_AVAILABLE" }, 409)
      }

      const nowIso = new Date().toISOString()
      const nextVersion = existing.version + 1
      const updated: MediaAssetDto = {
        ...toAssetDto(existing),
        status: "ACTIVE",
        version: nextVersion,
        updatedAt: nowIso,
        trashedAt: null,
      }

      const [updateResult] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE assets
           SET status = 'ACTIVE', trashed_at = NULL, version = ?, updated_at = ?
           WHERE id = ? AND version = ? AND status = 'TRASHED'`
        ).bind(nextVersion, nowIso, id, existing.version),
        buildInsertEventStmt(
          c.env.DB,
          {
            assetId: id,
            assetVersion: nextVersion,
            eventType: "RESTORED",
            payload: updated,
            createdAt: nowIso,
          },
          { onlyIfUpdated: true }
        ),
      ])

      if ((updateResult?.meta?.changes ?? 0) === 0) {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 409)
      }

      return c.json({ data: updated })
    }
  )

  router.post(
    "/api/v1/assets/:id/purge",
    requireAnyScope("assets:purge"),
    async (c) => {
      const id = c.req.param("id") ?? ""
      if (!id) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }
      let expectedVersion: number | null = null
      try {
        const body = (await c.req.json()) as { expectedVersion?: unknown }
        if (
          typeof body.expectedVersion === "number" &&
          Number.isInteger(body.expectedVersion) &&
          body.expectedVersion >= 1
        ) {
          expectedVersion = body.expectedVersion
        }
      } catch {
        expectedVersion = null
      }

      if (expectedVersion === null) {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 400)
      }

      // Guard policy (both protected & standalone allow token with explicit assets:purge scope;
      // in protected mode only the blog's dedicated server token is granted assets:purge).
      const policy = getPurgePolicy(c.env)
      void policy

      const existing = await c.env.DB.prepare(
        `SELECT * FROM assets WHERE id = ?`
      )
        .bind(id)
        .first<AssetRow>()

      if (!existing) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }

      if (existing.status === "DELETED") {
        return c.json({ assetId: id, status: "DELETED" })
      }

      if (
        existing.status !== "TRASHED" &&
        existing.status !== "PURGE_FAILED"
      ) {
        return c.json({ error: "MEDIA_ASSET_NOT_AVAILABLE" }, 409)
      }

      if (existing.version !== expectedVersion) {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 409)
      }

      const startIso = new Date().toISOString()
      const claim = await c.env.DB.prepare(
        `UPDATE assets
         SET status = 'PURGING', updated_at = ?
         WHERE id = ? AND version = ? AND status IN ('TRASHED', 'PURGE_FAILED')`
      )
        .bind(startIso, id, expectedVersion)
        .run()

      if ((claim.meta?.changes ?? 0) === 0) {
        return c.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, 409)
      }

      try {
        await c.env.BUCKET.delete(existing.object_key)
      } catch {
        await c.env.DB.prepare(
          `UPDATE assets SET status = 'PURGE_FAILED', updated_at = ? WHERE id = ?`
        )
          .bind(new Date().toISOString(), id)
          .run()
          .catch(() => undefined)
        return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
      }

      const deletedAt = new Date().toISOString()
      const nextVersion = existing.version + 1
      const tombstone: MediaAssetDto = {
        ...toAssetDto(existing),
        status: "DELETED",
        version: nextVersion,
        updatedAt: deletedAt,
        deletedAt,
      }

      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE assets
           SET status = 'DELETED', deleted_at = ?, version = ?, updated_at = ?
           WHERE id = ?`
        ).bind(deletedAt, nextVersion, deletedAt, id),
        buildInsertEventStmt(c.env.DB, {
          assetId: id,
          assetVersion: nextVersion,
          eventType: "PURGED",
          payload: tombstone,
          createdAt: deletedAt,
        }),
      ])

      return c.json({ assetId: id, status: "DELETED" })
    }
  )

  return router
}

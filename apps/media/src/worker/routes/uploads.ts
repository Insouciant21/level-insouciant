import { Hono, type Context } from "hono"
import {
  buildPublicUrl,
  MAX_MEDIA_FILE_SIZE,
  normalizeSearchText,
  validateImageFileMetadata,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import {
  authenticateBearerToken,
  requireAnyScope,
  type AppVariables,
} from "../auth"
import { createId, createObjectKey, generateToken, sha256Hex } from "../crypto"
import {
  buildInsertEventStmt,
  toAssetDto,
  toUploadSessionDto,
  type AssetRow,
  type UploadSessionRow,
} from "../db"
import { getAllowedOrigins, getCacheControl, type Env } from "../env"
import { streamValidatedImageToR2, UploadStreamError } from "../upload-stream"

const UPLOAD_TTL_MS = 5 * 60 * 1000
const UPLOAD_BEARER_PATTERN = /^Bearer\s+(up_[A-Za-z0-9_-]{32,128})$/

function applyUploadCors(
  c: Context<{ Bindings: Env; Variables: AppVariables }>
) {
  const origin = c.req.header("Origin")?.trim()
  if (!origin) return

  const requestOrigin = new URL(c.req.url).origin
  const allowed = getAllowedOrigins(c.env)
  if (origin === requestOrigin || allowed.has(origin)) {
    c.header("Access-Control-Allow-Origin", origin)
    c.header("Access-Control-Allow-Methods", "PUT, GET, OPTIONS")
    c.header(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, X-Upload-Token"
    )
    c.header("Access-Control-Max-Age", "600")
    c.header("Vary", "Origin")
  }
}

function extractUploadToken(request: Request): string | null {
  const auth = request.headers.get("Authorization") ?? ""
  const match = UPLOAD_BEARER_PATTERN.exec(auth)
  if (match) return match[1]!
  const headerToken = request.headers.get("X-Upload-Token")?.trim() ?? ""
  if (/^up_[A-Za-z0-9_-]{32,128}$/.test(headerToken)) {
    return headerToken
  }
  return null
}

export function createUploadRoutes() {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>()

  router.options("/api/v1/uploads/:id", (c) => {
    applyUploadCors(c)
    return c.body(null, 204)
  })

  router.post(
    "/api/v1/uploads",
    requireAnyScope("uploads:delegate", "assets:upload"),
    async (c) => {
      const principal = c.get("principal")!
      let body: Record<string, unknown>

      try {
        body = (await c.req.json()) as Record<string, unknown>
      } catch {
        return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
      }

      const filename =
        typeof body.filename === "string" ? body.filename.trim() : ""
      const displayNameRaw =
        typeof body.displayName === "string" ? body.displayName.trim() : ""
      const mimeTypeRaw =
        typeof body.mimeType === "string" ? body.mimeType.trim() : ""
      const sizeBytes =
        typeof body.sizeBytes === "number" ? body.sizeBytes : Number.NaN

      if (!filename || filename.length > 255) {
        return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
      }

      let mimeType: AcceptedImageMime
      try {
        mimeType = validateImageFileMetadata(
          { filename, mimeType: mimeTypeRaw, sizeBytes },
          MAX_MEDIA_FILE_SIZE
        )
      } catch (error) {
        const code =
          error instanceof Error ? error.message : "INVALID_MEDIA_FILE"
        return c.json({ error: code }, 400)
      }

      const displayName = (displayNameRaw || filename).slice(0, 200)
      const idempotencyKey =
        c.req.header("Idempotency-Key")?.trim().slice(0, 128) || null
      const originUrl = new URL(c.req.url).origin

      if (idempotencyKey) {
        const existing = await c.env.DB.prepare(
          `SELECT * FROM upload_sessions
           WHERE created_by = ? AND idempotency_key = ?
           LIMIT 1`
        )
          .bind(principal.tokenId, idempotencyKey)
          .first<UploadSessionRow>()

        if (existing) {
          if (
            existing.original_filename !== filename ||
            existing.mime_type !== mimeType ||
            existing.expected_size !== sizeBytes
          ) {
            return c.json({ error: "MEDIA_UPLOAD_CONFLICT" }, 409)
          }

          let asset: MediaAssetDto | null = null
          if (existing.status === "COMPLETED") {
            const assetRow = await c.env.DB.prepare(
              `SELECT * FROM assets WHERE id = ?`
            )
              .bind(existing.asset_id)
              .first<AssetRow>()
            asset = assetRow ? toAssetDto(assetRow) : null
          }

          // Re-issue a fresh upload token if the session is still PENDING and unexpired.
          if (
            existing.status === "PENDING" &&
            existing.expires_at > new Date().toISOString()
          ) {
            const freshToken = generateToken("up")
            const freshDigest = await sha256Hex(freshToken.secret)
            await c.env.DB.prepare(
              `UPDATE upload_sessions
               SET token_digest = ?, updated_at = ?
               WHERE id = ? AND status = 'PENDING'`
            )
              .bind(freshDigest, new Date().toISOString(), existing.id)
              .run()

            return c.json(
              {
                data: toUploadSessionDto(existing, originUrl, {
                  uploadToken: freshToken.secret,
                  asset,
                }),
              },
              200
            )
          }

          return c.json(
            {
              data: toUploadSessionDto(existing, originUrl, { asset }),
            },
            200
          )
        }
      }

      const now = new Date()
      const nowIso = now.toISOString()
      const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS).toISOString()
      const uploadId = createId()
      const assetId = createId()
      const objectKey = createObjectKey(filename, mimeType, now)
      const { secret: uploadToken } = generateToken("up")
      const tokenDigest = await sha256Hex(uploadToken)

      await c.env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, object_key, original_filename,
          display_name, mime_type, expected_size, idempotency_key,
          created_by, status, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
      )
        .bind(
          uploadId,
          tokenDigest,
          assetId,
          objectKey,
          filename,
          displayName,
          mimeType,
          sizeBytes,
          idempotencyKey,
          principal.tokenId,
          expiresAt,
          nowIso,
          nowIso
        )
        .run()

      const createdRow: UploadSessionRow = {
        id: uploadId,
        token_digest: tokenDigest,
        asset_id: assetId,
        object_key: objectKey,
        original_filename: filename,
        display_name: displayName,
        mime_type: mimeType,
        expected_size: sizeBytes,
        idempotency_key: idempotencyKey,
        created_by: principal.tokenId,
        status: "PENDING",
        error_code: null,
        expires_at: expiresAt,
        created_at: nowIso,
        updated_at: nowIso,
      }

      return c.json(
        {
          data: toUploadSessionDto(createdRow, originUrl, {
            uploadToken,
            asset: null,
          }),
        },
        201
      )
    }
  )

  router.get("/api/v1/uploads/:id", async (c) => {
    applyUploadCors(c)
    const uploadId = c.req.param("id")
    const session = await c.env.DB.prepare(
      `SELECT * FROM upload_sessions WHERE id = ?`
    )
      .bind(uploadId)
      .first<UploadSessionRow>()

    // Authenticate either via API token (uploads:delegate / assets:read) or matching upload token.
    const apiPrincipal = await authenticateBearerToken(c)
    let authorized = Boolean(
      apiPrincipal &&
        (apiPrincipal.scopes.has("uploads:delegate") ||
          apiPrincipal.scopes.has("assets:read"))
    )

    if (!authorized) {
      const uploadToken = extractUploadToken(c.req.raw)
      if (uploadToken && session) {
        const digest = await sha256Hex(uploadToken)
        if (digest === session.token_digest) {
          authorized = true
        }
      }
    }

    if (!authorized) {
      return c.json({ error: apiPrincipal ? "FORBIDDEN" : "AUTH_REQUIRED" }, apiPrincipal ? 403 : 401)
    }

    if (!session) {
      return c.json({ error: "MEDIA_UPLOAD_NOT_FOUND" }, 404)
    }

    let asset: MediaAssetDto | null = null
    if (session.status === "COMPLETED") {
      const assetRow = await c.env.DB.prepare(
        `SELECT * FROM assets WHERE id = ?`
      )
        .bind(session.asset_id)
        .first<AssetRow>()
      asset = assetRow ? toAssetDto(assetRow) : null
    }

    const originUrl = new URL(c.req.url).origin
    return c.json({ data: toUploadSessionDto(session, originUrl, { asset }) })
  })

  router.put("/api/v1/uploads/:id", async (c) => {
    applyUploadCors(c)
    const uploadId = c.req.param("id")
    const uploadToken = extractUploadToken(c.req.raw)
    if (!uploadToken) {
      return c.json({ error: "AUTH_REQUIRED" }, 401)
    }

    const tokenDigest = await sha256Hex(uploadToken)
    const session = await c.env.DB.prepare(
      `SELECT * FROM upload_sessions WHERE id = ? AND token_digest = ?`
    )
      .bind(uploadId, tokenDigest)
      .first<UploadSessionRow>()

    if (!session) {
      return c.json({ error: "AUTH_REQUIRED" }, 401)
    }

    const contentLengthHeader = c.req.header("Content-Length")
    if (!contentLengthHeader) {
      return c.json({ error: "MEDIA_UPLOAD_SIZE_MISMATCH" }, 411)
    }
    const contentLength = Number(contentLengthHeader)
    if (!Number.isInteger(contentLength) || contentLength !== session.expected_size) {
      return c.json({ error: "MEDIA_UPLOAD_SIZE_MISMATCH" }, 400)
    }

    const claimedContentType = c.req.header("Content-Type")?.split(";")[0]?.trim()
    if (claimedContentType && claimedContentType !== session.mime_type) {
      return c.json({ error: "INVALID_MEDIA_TYPE" }, 400)
    }

    const nowIso = new Date().toISOString()
    const claim = await c.env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'UPLOADING', updated_at = ?
       WHERE id = ? AND status = 'PENDING' AND expires_at > ?`
    )
      .bind(nowIso, session.id, nowIso)
      .run()

    if ((claim.meta?.changes ?? 0) === 0) {
      const latest = await c.env.DB.prepare(
        `SELECT status, expires_at FROM upload_sessions WHERE id = ?`
      )
        .bind(session.id)
        .first<{ status: string; expires_at: string }>()

      if (latest && latest.expires_at <= nowIso && latest.status === "PENDING") {
        await c.env.DB.prepare(
          `UPDATE upload_sessions SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status = 'PENDING'`
        )
          .bind(nowIso, session.id)
          .run()
        return c.json({ error: "MEDIA_UPLOAD_EXPIRED" }, 410)
      }
      return c.json({ error: "MEDIA_UPLOAD_CONFLICT" }, 409)
    }

    let uploadResult: { etag: string; sizeBytes: number }
    try {
      uploadResult = await streamValidatedImageToR2({
        body: c.req.raw.body,
        bucket: c.env.BUCKET,
        objectKey: session.object_key,
        expectedSize: session.expected_size,
        expectedMime: session.mime_type as AcceptedImageMime,
        cacheControl: getCacheControl(c.env),
      })
    } catch (error) {
      const code =
        error instanceof UploadStreamError
          ? error.code
          : "MEDIA_REQUEST_FAILED"
      const status =
        error instanceof UploadStreamError ? error.status : 500

      await c.env.DB.prepare(
        `UPDATE upload_sessions
         SET status = 'FAILED', error_code = ?, updated_at = ?
         WHERE id = ?`
      )
        .bind(code, new Date().toISOString(), session.id)
        .run()
        .catch(() => undefined)

      return c.json({ error: code }, status as 400 | 409 | 500)
    }

    const completedAt = new Date().toISOString()
    const publicUrl = buildPublicUrl(c.env.PUBLIC_BASE_URL, session.object_key)
    const searchText = normalizeSearchText(
      session.display_name,
      session.original_filename
    )
    const asset: MediaAssetDto = {
      id: session.asset_id,
      displayName: session.display_name,
      objectKey: session.object_key,
      publicUrl,
      originalFilename: session.original_filename,
      mimeType: session.mime_type as AcceptedImageMime,
      sizeBytes: uploadResult.sizeBytes,
      etag: uploadResult.etag,
      status: "ACTIVE",
      version: 1,
      createdBy: session.created_by,
      createdAt: completedAt,
      updatedAt: completedAt,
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
        c.env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ?`
        ).bind(completedAt, session.id),
        buildInsertEventStmt(c.env.DB, {
          assetId: asset.id,
          assetVersion: 1,
          eventType: "CREATED",
          payload: asset,
          createdAt: completedAt,
        }),
      ])
    } catch {
      // Leave session in UPLOADING so scheduled reconciliation can recover from R2 head().
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
    }

    return c.json({ data: { ...asset, url: asset.publicUrl }, url: asset.publicUrl }, 201)
  })

  return router
}

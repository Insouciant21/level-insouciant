import { Hono, type Context } from "hono"
import {
  buildPublicUrl,
  normalizeSearchText,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import {
  createUploadSessionInDb,
  isPlainObject,
  MediaAppError,
} from "../asset-service"
import {
  authenticateBearerToken,
  requireAnyScope,
  type AppVariables,
} from "../auth"
import { sha256Hex } from "../crypto"
import {
  buildInsertEventStmt,
  toAssetDto,
  toUploadSessionDto,
  type AssetRow,
  type UploadSessionRow,
} from "../db"
import { getAllowedOrigins, getCacheControl, type Env } from "../env"
import { streamValidatedImageToR2, UploadStreamError } from "../upload-stream"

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
      let rawBody: unknown

      try {
        rawBody = await c.req.json()
      } catch {
        return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
      }

      if (!isPlainObject(rawBody)) {
        return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
      }

      try {
        const { session, created } = await createUploadSessionInDb(c.env, {
          filename: typeof rawBody.filename === "string" ? rawBody.filename : "",
          displayName:
            typeof rawBody.displayName === "string"
              ? rawBody.displayName
              : undefined,
          mimeType: typeof rawBody.mimeType === "string" ? rawBody.mimeType : "",
          sizeBytes:
            typeof rawBody.sizeBytes === "number"
              ? rawBody.sizeBytes
              : Number.NaN,
          createdBy: principal.tokenId,
          originUrl: new URL(c.req.url).origin,
          idempotencyKey: c.req.header("Idempotency-Key"),
        })
        return c.json({ data: session }, created ? 201 : 200)
      } catch (error) {
        if (error instanceof MediaAppError) {
          return c.json({ error: error.code }, error.status)
        }
        return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
      }
    }
  )

  router.get("/api/v1/uploads/:id", async (c) => {
    applyUploadCors(c)
    const uploadId = c.req.param("id") ?? ""
    const session = await c.env.DB.prepare(
      `SELECT * FROM upload_sessions WHERE id = ?`
    )
      .bind(uploadId)
      .first<UploadSessionRow>()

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
        const nowIso = new Date().toISOString()
        if (digest === session.token_digest) {
          // Upload tokens strictly expire at session.expires_at.
          if (session.expires_at <= nowIso) {
            return c.json({ error: "MEDIA_UPLOAD_EXPIRED" }, 410)
          }
          authorized = true
        }
      }
    }

    if (!authorized) {
      return c.json(
        { error: apiPrincipal ? "FORBIDDEN" : "AUTH_REQUIRED" },
        apiPrincipal ? 403 : 401
      )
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
    const uploadId = c.req.param("id") ?? ""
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
    if (
      !Number.isInteger(contentLength) ||
      contentLength !== session.expected_size
    ) {
      return c.json({ error: "MEDIA_UPLOAD_SIZE_MISMATCH" }, 400)
    }

    const claimedContentType = c.req
      .header("Content-Type")
      ?.split(";")[0]
      ?.trim()
    if (claimedContentType && claimedContentType !== session.mime_type) {
      return c.json({ error: "INVALID_MEDIA_TYPE" }, 400)
    }

    const nowIso = new Date().toISOString()
    // Bind token_digest in the atomic claim to eliminate race with idempotent token rotation.
    const claim = await c.env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'UPLOADING', updated_at = ?
       WHERE id = ? AND token_digest = ? AND status = 'PENDING' AND expires_at > ?`
    )
      .bind(nowIso, session.id, tokenDigest, nowIso)
      .run()

    if ((claim.meta?.changes ?? 0) === 0) {
      const latest = await c.env.DB.prepare(
        `SELECT status, expires_at, token_digest FROM upload_sessions WHERE id = ?`
      )
        .bind(session.id)
        .first<{ status: string; expires_at: string; token_digest: string }>()

      if (latest && latest.token_digest !== tokenDigest) {
        return c.json({ error: "AUTH_REQUIRED" }, 401)
      }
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
        assetId: session.asset_id,
        sessionId: session.id,
        expectedSize: session.expected_size,
        expectedMime: session.mime_type as AcceptedImageMime,
        cacheControl: getCacheControl(c.env),
      })
    } catch (error) {
      const isStreamErr = error instanceof UploadStreamError
      const code = isStreamErr ? error.code : "MEDIA_REQUEST_FAILED"
      const status = isStreamErr ? error.status : 500
      const ambiguous = isStreamErr ? error.ambiguousR2State : true

      if (ambiguous) {
        // Keep status = 'UPLOADING' so scheduled reconciliation inspects R2 and cleans up or recovers.
        await c.env.DB.prepare(
          `UPDATE upload_sessions
           SET error_code = ?, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        )
          .bind(code, new Date().toISOString(), session.id)
          .run()
          .catch(() => undefined)
      } else {
        await c.env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'FAILED', error_code = ?, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        )
          .bind(code, new Date().toISOString(), session.id)
          .run()
          .catch(() => undefined)
      }

      return c.json({ error: code }, status)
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
          `INSERT OR IGNORE INTO assets (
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
        buildInsertEventStmt(
          c.env.DB,
          {
            assetId: asset.id,
            assetVersion: 1,
            eventType: "CREATED",
            payload: asset,
            createdAt: completedAt,
          },
          { onlyIfUpdated: true }
        ),
        c.env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        ).bind(completedAt, session.id),
      ])
    } catch {
      try {
        const committed = await c.env.DB.prepare(
          `SELECT * FROM assets WHERE id = ?`
        )
          .bind(asset.id)
          .first<AssetRow>()
        if (committed) {
          const dto = toAssetDto(committed)
          return c.json({ data: { ...dto, url: dto.publicUrl }, url: dto.publicUrl }, 201)
        }
      } catch {
        // Leave session in UPLOADING so scheduled reconciliation can recover from R2.
      }
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
    }

    return c.json(
      { data: { ...asset, url: asset.publicUrl }, url: asset.publicUrl },
      201
    )
  })

  return router
}

import { Hono, type Context } from "hono"
import {
  buildPublicUrl,
  normalizeSearchText,
  type AcceptedImageMime,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

import {
  canReadUploadSession,
  createUploadSessionInDb,
  findActiveAssetBySha256,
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
const ACTIVE_UPLOAD_LEASE_MS = 10 * 60 * 1000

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
        const rotateToken = c.req.header("X-Rotate-Upload-Token") === "1"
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
          sha256: typeof rawBody.sha256 === "string" ? rawBody.sha256 : null,
          createdBy: principal.tokenId,
          originUrl: new URL(c.req.url).origin,
          idempotencyKey: c.req.header("Idempotency-Key"),
          rotateToken,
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
    let authorized = false

    if (apiPrincipal) {
      if (!session) {
        if (
          apiPrincipal.scopes.has("assets:read") ||
          apiPrincipal.scopes.has("uploads:delegate") ||
          apiPrincipal.scopes.has("assets:upload")
        ) {
          return c.json({ error: "MEDIA_UPLOAD_NOT_FOUND" }, 404)
        }
        return c.json({ error: "FORBIDDEN" }, 403)
      }
      authorized = canReadUploadSession(apiPrincipal, session)
    } else {
      const uploadToken = extractUploadToken(c.req.raw)
      if (uploadToken && session) {
        const digest = await sha256Hex(uploadToken)
        const nowIso = new Date().toISOString()
        if (digest === session.token_digest) {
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

    const now = new Date()
    const nowIso = now.toISOString()
    const leaseExpiresAt = new Date(
      now.getTime() + ACTIVE_UPLOAD_LEASE_MS
    ).toISOString()

    // Bind token_digest and grant an active upload lease separate from start expiry.
    const claim = await c.env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'UPLOADING', lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND token_digest = ? AND status = 'PENDING' AND expires_at > ?`
    )
      .bind(leaseExpiresAt, nowIso, session.id, tokenDigest, nowIso)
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

    let uploadResult: {
      etag: string
      sizeBytes: number
      width: number | null
      height: number | null
      sha256: string
    }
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
      const cleanupOnly = isStreamErr ? error.cleanupOnly : false

      if (cleanupOnly) {
        const nowErr = new Date()
        const nowErrIso = nowErr.toISOString()
        const backoffIso = new Date(nowErr.getTime() + 2 * 60 * 1000).toISOString()
        await c.env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'CLEANUP_PENDING', error_code = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status IN ('UPLOADING', 'FAILED')`
        )
          .bind(code, backoffIso, nowErrIso, session.id)
          .run()
          .catch(() => undefined)
      } else if (ambiguous) {
        const nowErr = new Date()
        const nowErrIso = nowErr.toISOString()
        const recheckLeaseIso = new Date(
          nowErr.getTime() + 2 * 60 * 1000
        ).toISOString()
        // Preserve a 2-minute recheck grace window; if cron already marked FAILED while PUT was in flight,
        // promote to CLEANUP_PENDING so late-landing R2 objects cannot orphan.
        const updated = await c.env.DB.prepare(
          `UPDATE upload_sessions
           SET error_code = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        )
          .bind(code, recheckLeaseIso, nowErrIso, session.id)
          .run()
          .catch(() => null)

        if ((updated?.meta?.changes ?? 0) === 0) {
          await c.env.DB.prepare(
            `UPDATE upload_sessions
             SET status = 'CLEANUP_PENDING', error_code = ?, lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'FAILED'`
          )
            .bind(code, recheckLeaseIso, nowErrIso, session.id)
            .run()
            .catch(() => undefined)
        }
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
    const existingDuplicate = await findActiveAssetBySha256(c.env, {
      sha256: uploadResult.sha256,
      sizeBytes: uploadResult.sizeBytes,
      mimeType: session.mime_type as AcceptedImageMime,
    })

    if (existingDuplicate) {
      let removedRedundant = false
      try {
        await c.env.BUCKET.delete(session.object_key)
        removedRedundant = true
      } catch {
        // Fall back to committing the newly uploaded object so no R2 orphan can remain
        removedRedundant = false
      }

      if (removedRedundant) {
        const dedupUpdate = await c.env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', asset_id = ?, error_code = NULL, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        )
          .bind(existingDuplicate.id, completedAt, session.id)
          .run()

        if ((dedupUpdate.meta?.changes ?? 0) === 1) {
          return c.json(
            {
              data: { ...existingDuplicate, url: existingDuplicate.publicUrl },
              url: existingDuplicate.publicUrl,
              deduplicated: true,
            },
            200
          )
        }
      }
    }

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
      width: uploadResult.width,
      height: uploadResult.height,
      sha256: uploadResult.sha256,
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
      // Conditionally commit asset ONLY if this session is still in UPLOADING state.
      const [sessionUpdateRes] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE upload_sessions
           SET status = 'COMPLETED', error_code = NULL, updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`
        ).bind(completedAt, session.id),
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO assets (
            id, display_name, object_key, public_url, original_filename,
            mime_type, size_bytes, width, height, sha256, etag, status, version, search_text,
            created_by, created_at, updated_at
          ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, ?
          WHERE changes() = 1`
        ).bind(
          asset.id,
          asset.displayName,
          asset.objectKey,
          asset.publicUrl,
          asset.originalFilename,
          asset.mimeType,
          asset.sizeBytes,
          asset.width ?? null,
          asset.height ?? null,
          asset.sha256 ?? null,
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
      ])

      if ((sessionUpdateRes?.meta?.changes ?? 0) === 1) {
        return c.json(
          { data: { ...asset, url: asset.publicUrl }, url: asset.publicUrl },
          201
        )
      }

      // Session transitioned concurrently (e.g., cron recovered or timed it out).
      const latestSession = await c.env.DB.prepare(
        `SELECT status FROM upload_sessions WHERE id = ?`
      )
        .bind(session.id)
        .first<{ status: string }>()

      if (latestSession?.status === "COMPLETED") {
        const committed = await c.env.DB.prepare(
          `SELECT * FROM assets WHERE id = ?`
        )
          .bind(asset.id)
          .first<AssetRow>()
        if (committed) {
          const dto = toAssetDto(committed)
          return c.json(
            { data: { ...dto, url: dto.publicUrl }, url: dto.publicUrl },
            201
          )
        }
      }

      // Session was marked FAILED before PUT finished: clean up R2 object or schedule CLEANUP_PENDING.
      let deleteOk = true
      try {
        await c.env.BUCKET.delete(session.object_key)
      } catch {
        deleteOk = false
      }
      if (!deleteOk) {
        await c.env.DB.prepare(
          `UPDATE upload_sessions SET status = 'CLEANUP_PENDING', updated_at = ? WHERE id = ? AND status != 'COMPLETED'`
        )
          .bind(new Date().toISOString(), session.id)
          .run()
          .catch(() => undefined)
      }
      return c.json({ error: "MEDIA_UPLOAD_CONFLICT" }, 409)
    } catch {
      try {
        const committed = await c.env.DB.prepare(
          `SELECT * FROM assets WHERE id = ?`
        )
          .bind(asset.id)
          .first<AssetRow>()
        if (committed) {
          const dto = toAssetDto(committed)
          return c.json(
            { data: { ...dto, url: dto.publicUrl }, url: dto.publicUrl },
            201
          )
        }
      } catch {
        // Session stays UPLOADING for scheduled reconciliation.
      }
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
    }
  })

  return router
}

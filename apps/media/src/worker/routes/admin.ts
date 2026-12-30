import { Hono, type Context } from "hono"
import {
  isValidMediaScope,
  MAX_MEDIA_FILE_SIZE,
  MAX_MULTIPART_FILE_SIZE,
  type MediaScope,
} from "@level-insouciant/media-client"

import type { AdminIdentity, AdminIdentityProvider } from "../access"
import {
  assertAdminManagedPool,
  createPoolInDb,
  createUploadSessionInDb,
  deletePoolInDb,
  getAdminObjectRefsFromDb,
  getGlobalStorageStatsFromDb,
  getPoolFromDb,
  getPoolStorageStatsFromDb,
  isPlainObject,
  listAllAdminObjectsFromDb,
  listAllAdminTrashedRefsFromDb,
  listPoolAssetsFromDb,
  listPoolsFromDb,
  MediaAppError,
  renameAssetInDb,
  restoreAssetInDb,
  trashAssetInDb,
  unlinkAssetInDb,
  updatePoolInDb,
} from "../asset-service"
import type { AppVariables } from "../auth"
import { createId, generateToken, sha256Hex } from "../crypto"
import { toTokenDto, type TokenRow } from "../db"
import { isGcEnabled, isImageTransformsEnabled, type Env } from "../env"
import { importImageFromUrl } from "../url-import"

const MAX_BATCH_IDS = 50
const DEFAULT_POOL = "default"

type AdminVariables = AppVariables & {
  adminIdentity: AdminIdentity | null
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

function handleError(
  c: Context<{ Bindings: Env; Variables: AdminVariables }>,
  error: unknown
) {
  if (error instanceof MediaAppError) {
    return c.json({ error: error.code }, error.status)
  }
  return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
}

export type AdminRoutesOptions = {
  trustedDevOrigins?: ReadonlySet<string>
}

export function createAdminRoutes(
  identityProvider: AdminIdentityProvider,
  options?: AdminRoutesOptions
) {
  const router = new Hono<{ Bindings: Env; Variables: AdminVariables }>()
  const trustedDevOrigins = options?.trustedDevOrigins ?? new Set<string>()

  router.use("/admin-api/*", async (c, next) => {
    const identity = await identityProvider.authenticate(c.req.raw, c.env)
    if (!identity) {
      return c.json({ error: "AUTH_REQUIRED" }, 401)
    }

    // Strict same-origin CSRF protection for all mutating admin requests
    // (covers Access cookie auth and Access-injected assertion headers on bodyless POSTs).
    if (!SAFE_METHODS.has(c.req.method.toUpperCase())) {
      const requestOrigin = new URL(c.req.url).origin
      const origin = c.req.header("Origin")?.trim()
      const secFetchSite = c.req.header("Sec-Fetch-Site")?.trim().toLowerCase()

      const allowedOrigin =
        Boolean(origin) &&
        (origin === requestOrigin || trustedDevOrigins.has(origin!))
      if (!allowedOrigin) {
        return c.json({ error: "FORBIDDEN" }, 403)
      }
      if (
        secFetchSite &&
        secFetchSite !== "same-origin" &&
        secFetchSite !== "none"
      ) {
        return c.json({ error: "FORBIDDEN" }, 403)
      }
    }

    c.set("adminIdentity", identity)
    await next()
  })

  router.get("/admin-api/me", async (c) => {
    const identity = c.get("adminIdentity")!
    const pools = await listPoolsFromDb(c.env)
    return c.json({
      email: identity.email,
      publicBaseUrl: c.env.PUBLIC_BASE_URL.replace(/\/+$/, ""),
      imageTransformsEnabled: isImageTransformsEnabled(c.env),
      gcEnabled: isGcEnabled(c.env),
      // Kept temporarily for existing web bundle compatibility until PR 3 updates apps/media/src/web.
      purgePolicy: "standalone" as const,
      maxFileSize: MAX_MEDIA_FILE_SIZE,
      maxMultipartSize: MAX_MULTIPART_FILE_SIZE,
      pools,
    })
  })

  // Dynamic pool management
  router.get("/admin-api/pools", async (c) => {
    const items = await listPoolsFromDb(c.env)
    return c.json({ items })
  })

  router.post("/admin-api/pools", async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "INVALID_MEDIA_POOL" }, 400)
    }
    if (!isPlainObject(rawBody)) {
      return c.json({ error: "INVALID_MEDIA_POOL" }, 400)
    }

    try {
      const pool = await createPoolInDb(c.env, {
        name: typeof rawBody.name === "string" ? rawBody.name : "",
        displayName:
          typeof rawBody.displayName === "string" ? rawBody.displayName : "",
        managedBy:
          typeof rawBody.managedBy === "string" ? rawBody.managedBy : "admin",
      })
      return c.json({ data: pool }, 201)
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.patch("/admin-api/pools/:name", async (c) => {
    const name = c.req.param("name") ?? ""
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "INVALID_MEDIA_POOL" }, 400)
    }
    if (!isPlainObject(rawBody)) {
      return c.json({ error: "INVALID_MEDIA_POOL" }, 400)
    }

    try {
      const pool = await updatePoolInDb(c.env, name, {
        displayName:
          typeof rawBody.displayName === "string"
            ? rawBody.displayName
            : undefined,
        managedBy:
          typeof rawBody.managedBy === "string" ? rawBody.managedBy : undefined,
      })
      return c.json({ data: pool })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.delete("/admin-api/pools/:name", async (c) => {
    const name = c.req.param("name") ?? ""
    try {
      const result = await deletePoolInDb(c.env, name)
      return c.json(result)
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.get("/admin-api/assets", async (c) => {
    const pageRaw = Number(c.req.query("page") ?? "1")
    const pageSizeRaw = Number(c.req.query("pageSize") ?? "24")
    const page = Number.isFinite(pageRaw) ? pageRaw : 1
    const pageSize = Number.isFinite(pageSizeRaw) ? pageSizeRaw : 24
    const poolParam = c.req.query("pool")?.trim().toLowerCase()
    const statusParam = c.req.query("status")?.trim().toLowerCase() ?? "active"

    try {
      if (poolParam) {
        const pool = await getPoolFromDb(c.env, poolParam)
        const result = await listPoolAssetsFromDb(c.env, {
          pool: pool.name,
          query: c.req.query("query"),
          status: statusParam,
          mimeType: c.req.query("mimeType"),
          sort: c.req.query("sort"),
          page,
          pageSize,
        })
        return c.json(result)
      }

      if (statusParam === "trashed") {
        const result = await listAllAdminTrashedRefsFromDb(c.env, {
          query: c.req.query("query"),
          mimeType: c.req.query("mimeType"),
          sort: c.req.query("sort"),
          page,
          pageSize,
        })
        return c.json(result)
      }

      const result = await listAllAdminObjectsFromDb(c.env, {
        query: c.req.query("query"),
        mimeType: c.req.query("mimeType"),
        sort: c.req.query("sort"),
        includeTrashedOnly: statusParam === "all",
        page,
        pageSize,
      })
      return c.json(result)
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.get("/admin-api/objects/:id", async (c) => {
    const id = c.req.param("id") ?? ""
    try {
      const asset = await getAdminObjectRefsFromDb(c.env, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.get("/admin-api/stats", async (c) => {
    const poolParam = c.req.query("pool")?.trim().toLowerCase()
    try {
      if (poolParam) {
        const pool = await getPoolFromDb(c.env, poolParam)
        const stats = await getPoolStorageStatsFromDb(c.env, pool.name)
        return c.json({ data: stats })
      }
      const stats = await getGlobalStorageStatsFromDb(c.env)
      return c.json({ data: stats })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/uploads", async (c) => {
    const identity = c.get("adminIdentity")!
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
    }
    if (!isPlainObject(rawBody)) {
      return c.json({ error: "INVALID_MEDIA_FILE" }, 400)
    }

    const rawPool =
      typeof rawBody.pool === "string" && rawBody.pool.trim()
        ? rawBody.pool
        : DEFAULT_POOL

    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const rotateToken = c.req.header("X-Rotate-Upload-Token") === "1"
      const { session, created } = await createUploadSessionInDb(c.env, {
        pool: pool.name,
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
        createdBy: `admin:${identity.email}`,
        canReadAllAssets: true,
        originUrl: new URL(c.req.url).origin,
        idempotencyKey: c.req.header("Idempotency-Key"),
        rotateToken,
      })
      return c.json({ data: session }, created ? 201 : 200)
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/assets/import-url", async (c) => {
    const identity = c.get("adminIdentity")!
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "INVALID_IMPORT_URL" }, 400)
    }
    if (!isPlainObject(rawBody) || typeof rawBody.url !== "string") {
      return c.json({ error: "INVALID_IMPORT_URL" }, 400)
    }

    const rawPool =
      typeof rawBody.pool === "string" && rawBody.pool.trim()
        ? rawBody.pool
        : DEFAULT_POOL

    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const { asset, deduplicated } = await importImageFromUrl(c.env, {
        pool: pool.name,
        url: rawBody.url,
        displayName:
          typeof rawBody.displayName === "string"
            ? rawBody.displayName
            : undefined,
        createdBy: `admin:${identity.email}`,
        canReadAllAssets: true,
      })
      return c.json(
        { data: asset, deduplicated },
        deduplicated ? 200 : 201
      )
    } catch (error) {
      return handleError(c, error)
    }
  })

  const parseBatchIds = (rawBody: unknown): string[] | null => {
    if (!isPlainObject(rawBody) || !Array.isArray(rawBody.ids)) return null
    const unique: string[] = []
    const seen = new Set<string>()
    for (const item of rawBody.ids) {
      if (typeof item !== "string") return null
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      unique.push(trimmed)
    }
    if (unique.length === 0 || unique.length > MAX_BATCH_IDS) return null
    return unique
  }

  // Pool-explicit asset mutations (canonical multi-pool admin endpoints)
  router.patch("/admin-api/pools/:pool/assets/:id", async (c) => {
    const rawPool = c.req.param("pool") ?? ""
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
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const asset = await renameAssetInDb(
        c.env,
        pool.name,
        id,
        rawBody.displayName
      )
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/pools/:pool/assets/:id/trash", async (c) => {
    const rawPool = c.req.param("pool") ?? ""
    const id = c.req.param("id") ?? ""
    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const asset = await trashAssetInDb(c.env, pool.name, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/pools/:pool/assets/:id/restore", async (c) => {
    const rawPool = c.req.param("pool") ?? ""
    const id = c.req.param("id") ?? ""
    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const asset = await restoreAssetInDb(c.env, pool.name, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/pools/:pool/assets/:id/unlink", async (c) => {
    const rawPool = c.req.param("pool") ?? ""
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
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const result = await unlinkAssetInDb(
        c.env,
        pool.name,
        id,
        rawBody.expectedVersion
      )
      return c.json(result)
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/pools/:pool/assets/batch-trash", async (c) => {
    const rawPool = c.req.param("pool") ?? ""
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const ids = parseBatchIds(rawBody)
    if (!ids) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }

    let pool
    try {
      pool = await assertAdminManagedPool(c.env, rawPool)
    } catch (error) {
      return handleError(c, error)
    }

    const succeeded = []
    const failed: Array<{ id: string; error: string }> = []
    for (const id of ids) {
      try {
        succeeded.push(await trashAssetInDb(c.env, pool.name, id))
      } catch (error) {
        failed.push({
          id,
          error:
            error instanceof MediaAppError
              ? error.code
              : "MEDIA_REQUEST_FAILED",
        })
      }
    }
    return c.json({ succeeded, failed })
  })

  router.post("/admin-api/pools/:pool/assets/batch-restore", async (c) => {
    const rawPool = c.req.param("pool") ?? ""
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const ids = parseBatchIds(rawBody)
    if (!ids) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }

    let pool
    try {
      pool = await assertAdminManagedPool(c.env, rawPool)
    } catch (error) {
      return handleError(c, error)
    }

    const succeeded = []
    const failed: Array<{ id: string; error: string }> = []
    for (const id of ids) {
      try {
        succeeded.push(await restoreAssetInDb(c.env, pool.name, id))
      } catch (error) {
        failed.push({
          id,
          error:
            error instanceof MediaAppError
              ? error.code
              : "MEDIA_REQUEST_FAILED",
        })
      }
    }
    return c.json({ succeeded, failed })
  })

  // Transitional pool-default wrappers for existing web UI until PR 3 switches to /admin-api/pools/:pool/*
  router.post("/admin-api/assets/batch-trash", async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const ids = parseBatchIds(rawBody)
    if (!ids) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const rawPool =
      isPlainObject(rawBody) &&
      typeof rawBody.pool === "string" &&
      rawBody.pool.trim()
        ? rawBody.pool
        : DEFAULT_POOL
    let pool
    try {
      pool = await assertAdminManagedPool(c.env, rawPool)
    } catch (error) {
      return handleError(c, error)
    }

    const succeeded = []
    const failed: Array<{ id: string; error: string }> = []
    for (const id of ids) {
      try {
        succeeded.push(await trashAssetInDb(c.env, pool.name, id))
      } catch (error) {
        failed.push({
          id,
          error:
            error instanceof MediaAppError
              ? error.code
              : "MEDIA_REQUEST_FAILED",
        })
      }
    }
    return c.json({ succeeded, failed })
  })

  router.post("/admin-api/assets/batch-restore", async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const ids = parseBatchIds(rawBody)
    if (!ids) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const rawPool =
      isPlainObject(rawBody) &&
      typeof rawBody.pool === "string" &&
      rawBody.pool.trim()
        ? rawBody.pool
        : DEFAULT_POOL
    let pool
    try {
      pool = await assertAdminManagedPool(c.env, rawPool)
    } catch (error) {
      return handleError(c, error)
    }

    const succeeded = []
    const failed: Array<{ id: string; error: string }> = []
    for (const id of ids) {
      try {
        succeeded.push(await restoreAssetInDb(c.env, pool.name, id))
      } catch (error) {
        failed.push({
          id,
          error:
            error instanceof MediaAppError
              ? error.code
              : "MEDIA_REQUEST_FAILED",
        })
      }
    }
    return c.json({ succeeded, failed })
  })

  router.patch("/admin-api/assets/:id", async (c) => {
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
    const rawPool =
      typeof rawBody.pool === "string" && rawBody.pool.trim()
        ? rawBody.pool
        : DEFAULT_POOL

    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const asset = await renameAssetInDb(
        c.env,
        pool.name,
        id,
        rawBody.displayName
      )
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/assets/:id/trash", async (c) => {
    const id = c.req.param("id") ?? ""
    const rawPool = c.req.query("pool")?.trim() || DEFAULT_POOL
    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const asset = await trashAssetInDb(c.env, pool.name, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  router.post("/admin-api/assets/:id/restore", async (c) => {
    const id = c.req.param("id") ?? ""
    const rawPool = c.req.query("pool")?.trim() || DEFAULT_POOL
    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const asset = await restoreAssetInDb(c.env, pool.name, id)
      return c.json({ data: asset })
    } catch (error) {
      return handleError(c, error)
    }
  })

  // Transitional compatibility alias until PR 3 updates Media Studio web UI to `/admin-api/pools/:pool/assets/:id/unlink`.
  // Strictly enforces admin-managed pool check and delegates to per-pool unlink (never directly purges R2).
  router.post("/admin-api/assets/:id/purge", async (c) => {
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
    const rawPool =
      typeof rawBody.pool === "string" && rawBody.pool.trim()
        ? rawBody.pool
        : c.req.query("pool")?.trim() || DEFAULT_POOL

    try {
      const pool = await assertAdminManagedPool(c.env, rawPool)
      const result = await unlinkAssetInDb(
        c.env,
        pool.name,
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
  })

  router.get("/admin-api/tokens", async (c) => {
    const poolParam = c.req.query("pool")?.trim().toLowerCase()
    if (poolParam) {
      try {
        const pool = await getPoolFromDb(c.env, poolParam)
        const { results } = await c.env.DB.prepare(
          `SELECT id, name, prefix, digest, pool, scopes, expires_at, revoked_at, last_used_at, created_at
           FROM api_tokens
           WHERE pool = ?
           ORDER BY created_at DESC`
        )
          .bind(pool.name)
          .all<TokenRow>()
        return c.json({ items: results.map(toTokenDto) })
      } catch (error) {
        return handleError(c, error)
      }
    }

    const { results } = await c.env.DB.prepare(
      `SELECT id, name, prefix, digest, pool, scopes, expires_at, revoked_at, last_used_at, created_at
       FROM api_tokens
       ORDER BY created_at DESC`
    ).all<TokenRow>()

    return c.json({ items: results.map(toTokenDto) })
  })

  router.post("/admin-api/tokens", async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    if (!isPlainObject(rawBody)) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }
    const body = rawBody

    const name = typeof body.name === "string" ? body.name.trim() : ""
    if (!name || name.length > 80) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }

    const rawPool =
      typeof body.pool === "string" && body.pool.trim()
        ? body.pool
        : DEFAULT_POOL

    let pool
    try {
      pool = await getPoolFromDb(c.env, rawPool)
    } catch (error) {
      return handleError(c, error)
    }

    const rawScopes = Array.isArray(body.scopes) ? body.scopes : []
    const scopes = [
      ...new Set(
        rawScopes.filter(
          (item): item is MediaScope =>
            typeof item === "string" && isValidMediaScope(item)
        )
      ),
    ]
    if (scopes.length === 0) {
      return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
    }

    let expiresAt: string | null = null
    if (body.expiresInDays !== null && body.expiresInDays !== undefined) {
      const days = Number(body.expiresInDays)
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return c.json({ error: "MEDIA_REQUEST_FAILED" }, 400)
      }
      expiresAt = new Date(Date.now() + days * 86_400_000).toISOString()
    }

    const id = createId()
    const { secret, displayPrefix } = generateToken("im")
    const digest = await sha256Hex(secret)
    const createdAt = new Date().toISOString()

    await c.env.DB.prepare(
      `INSERT INTO api_tokens (id, name, prefix, digest, pool, scopes, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        name,
        displayPrefix,
        digest,
        pool.name,
        scopes.join(","),
        expiresAt,
        createdAt
      )
      .run()

    const row: TokenRow = {
      id,
      name,
      prefix: displayPrefix,
      digest,
      pool: pool.name,
      scopes: scopes.join(","),
      expires_at: expiresAt,
      revoked_at: null,
      last_used_at: null,
      created_at: createdAt,
    }

    return c.json({ token: toTokenDto(row), secret }, 201)
  })

  router.post("/admin-api/tokens/:id/revoke", async (c) => {
    const id = c.req.param("id") ?? ""
    const nowIso = new Date().toISOString()
    const result = await c.env.DB.prepare(
      `UPDATE api_tokens
       SET revoked_at = ?
       WHERE id = ? AND revoked_at IS NULL`
    )
      .bind(nowIso, id)
      .run()

    if ((result.meta?.changes ?? 0) === 0) {
      const exists = await c.env.DB.prepare(
        `SELECT id, revoked_at FROM api_tokens WHERE id = ?`
      )
        .bind(id)
        .first<{ id: string; revoked_at: string | null }>()
      if (!exists) {
        return c.json({ error: "MEDIA_ASSET_NOT_FOUND" }, 404)
      }
    }

    return c.json({ id, revoked: true })
  })

  router.all("/admin-api/*", (c) => c.json({ error: "NOT_FOUND" }, 404))

  return router
}

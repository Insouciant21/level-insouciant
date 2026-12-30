import { applyD1Migrations, SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  MAX_MEDIA_FILE_SIZE,
  MEDIA_TOKEN_PRESETS,
  type MediaAssetDto,
  type MediaAssetListResponse,
  type MediaChangesResponse,
  type UploadSessionDto,
} from "@level-insouciant/media-client"

import {
  purgeCdnCacheUrl,
  purgeCdnCacheUrlWithRetryQueue,
  retryQueuedCdnPurges,
} from "../src/worker/cdn-purge"
import {
  generateToken,
  sha256Hex,
  sha256HexBytes,
} from "../src/worker/crypto"
import {
  commitUploadedAssetAtomically,
  saveBufferedImageWithSession,
} from "../src/worker/asset-service"
import { reconcileStaleUploadSessions } from "../src/worker/reconcile"
import {
  streamValidatedImageToR2,
  UploadStreamError,
} from "../src/worker/upload-stream"
import {
  assertSafeImportUrl,
  importImageFromUrl,
} from "../src/worker/url-import"

const VALID_PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
])

function makePngBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  bytes.set(VALID_PNG_HEADER, 0)
  for (let i = VALID_PNG_HEADER.length; i < size; i += 4093) {
    bytes[i] = (i * 31) & 0xff
  }
  return bytes
}

function makeJpegBytes(size = 128): Uint8Array {
  const bytes = new Uint8Array(size)
  bytes[0] = 0xff
  bytes[1] = 0xd8
  bytes[2] = 0xff
  bytes[3] = 0xe0
  return bytes
}

async function seedToken(
  name: string,
  scopes: readonly string[],
  options?: {
    pool?: string
    expiresAt?: string | null
    revokedAt?: string | null
  }
): Promise<{ id: string; secret: string }> {
  const id = crypto.randomUUID()
  const { secret, displayPrefix } = generateToken("im")
  const digest = await sha256Hex(secret)
  const pool = options?.pool ?? "default"
  await env.DB.prepare(
    `INSERT INTO api_tokens (id, name, prefix, digest, pool, scopes, expires_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      name,
      displayPrefix,
      digest,
      pool,
      scopes.join(","),
      options?.expiresAt ?? null,
      options?.revokedAt ?? null,
      new Date().toISOString()
    )
    .run()
  return { id, secret }
}

async function clearDatabase() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM cdn_purge_queue"),
    env.DB.prepare("DELETE FROM asset_events"),
    env.DB.prepare("DELETE FROM upload_sessions"),
    env.DB.prepare("DELETE FROM pool_assets"),
    env.DB.prepare("DELETE FROM media_objects"),
    env.DB.prepare("DELETE FROM api_tokens"),
    env.DB.prepare(
      "DELETE FROM pools WHERE name NOT IN ('default', 'picgo', 'blog')"
    ),
  ])
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

beforeEach(async () => {
  await clearDatabase()
})

describe("media worker core", () => {
  it("reports healthy status and returns JSON 404 for unknown API paths", async () => {
    const health = await SELF.fetch("https://media.test/api/v1/health")
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: "ok" })

    const missing = await SELF.fetch("https://media.test/api/v1/does-not-exist")
    expect(missing.status).toBe(404)
    expect(missing.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(await missing.json()).toEqual({ error: "NOT_FOUND" })
  })

  it("enforces bearer scopes, revocation, and expiration", async () => {
    const picgo = await seedToken("picgo", MEDIA_TOKEN_PRESETS.picgo)
    const revoked = await seedToken("revoked", MEDIA_TOKEN_PRESETS.blog, {
      revokedAt: new Date(Date.now() - 1000).toISOString(),
    })
    const expired = await seedToken("expired", MEDIA_TOKEN_PRESETS.blog, {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    })

    // Unauthenticated -> 401
    expect(
      (await SELF.fetch("https://media.test/api/v1/assets")).status
    ).toBe(401)

    // Upload-only token cannot list assets -> 403
    expect(
      (
        await SELF.fetch("https://media.test/api/v1/assets", {
          headers: { Authorization: `Bearer ${picgo.secret}` },
        })
      ).status
    ).toBe(403)

    // Revoked / expired tokens -> 401
    expect(
      (
        await SELF.fetch("https://media.test/api/v1/assets", {
          headers: { Authorization: `Bearer ${revoked.secret}` },
        })
      ).status
    ).toBe(401)
    expect(
      (
        await SELF.fetch("https://media.test/api/v1/assets", {
          headers: { Authorization: `Bearer ${expired.secret}` },
        })
      ).status
    ).toBe(401)
  })

  it("completes direct streaming upload, verifies R2 bytes & Cache-Control, and blocks double-submit", async () => {
    const blog = await seedToken("blog", MEDIA_TOKEN_PRESETS.blog)
    const payload = makePngBytes(256 * 1024 + 17)

    // 1. Create upload session with idempotency key
    const createRes = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-upload-1",
      },
      body: JSON.stringify({
        filename: "架构图.png",
        mimeType: "image/png",
        sizeBytes: payload.byteLength,
      }),
    })
    expect(createRes.status).toBe(201)
    const { data: session } = (await createRes.json()) as {
      data: UploadSessionDto
    }
    expect(session.uploadToken).toMatch(/^up_/)
    expect(session.status).toBe("PENDING")

    // CORS preflight checks allowed origin
    const preflightAllowed = await SELF.fetch(session.uploadUrl, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:4321" },
    })
    expect(preflightAllowed.status).toBe(204)
    expect(preflightAllowed.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:4321"
    )

    const preflightBlocked = await SELF.fetch(session.uploadUrl, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    })
    expect(preflightBlocked.headers.get("Access-Control-Allow-Origin")).toBeNull()

    // 2. Direct PUT binary stream with short-lived uploadToken
    const putRes = await SELF.fetch(session.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(payload.byteLength),
        Origin: "http://localhost:4321",
      },
      body: payload,
    })
    expect(putRes.status).toBe(201)
    const { data: uploaded } = (await putRes.json()) as {
      data: MediaAssetDto & { url: string }
    }
    expect(uploaded.id).toBe(session.assetId)
    expect(uploaded.sizeBytes).toBe(payload.byteLength)
    expect(uploaded.publicUrl).toContain("https://pic-staging.moeblue.top/images/")

    // 3. Verify exact byte-for-byte content & HTTP metadata in R2
    const stored = await env.BUCKET.get(uploaded.objectKey)
    expect(stored).not.toBeNull()
    expect(stored!.httpMetadata?.contentType).toBe("image/png")
    expect(stored!.httpMetadata?.cacheControl).toBe(
      "public, max-age=86400, s-maxage=31536000"
    )
    const storedBytes = new Uint8Array(await stored!.arrayBuffer())
    expect(storedBytes.byteLength).toBe(payload.byteLength)
    expect(storedBytes[0]).toBe(0x89)
    expect(storedBytes[payload.byteLength - 1]).toBe(
      payload[payload.byteLength - 1]
    )

    // 4. Double PUT on same session returns 409 conflict
    const secondPut = await SELF.fetch(session.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(payload.byteLength),
      },
      body: payload,
    })
    expect(secondPut.status).toBe(409)

    // 5. Idempotency replay returns completed session + asset
    const replay = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-upload-1",
      },
      body: JSON.stringify({
        filename: "架构图.png",
        mimeType: "image/png",
        sizeBytes: payload.byteLength,
      }),
    })
    expect(replay.status).toBe(200)
    const replayData = (await replay.json()) as { data: UploadSessionDto }
    expect(replayData.data.status).toBe("COMPLETED")
    expect(replayData.data.asset?.id).toBe(uploaded.id)
  })

  it("rejects spoofed signatures before touching R2 and enforces 50 MiB limit", async () => {
    const blog = await seedToken("blog", MEDIA_TOKEN_PRESETS.blog)

    // > 50 MiB rejected at session creation
    const tooLarge = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "huge.png",
        mimeType: "image/png",
        sizeBytes: MAX_MEDIA_FILE_SIZE + 1,
      }),
    })
    expect(tooLarge.status).toBe(400)
    expect(await tooLarge.json()).toEqual({ error: "MEDIA_FILE_TOO_LARGE" })

    // Spoofed all-zero PNG rejected at PUT before R2 write
    const fakeBytes = new Uint8Array(1024)
    const createRes = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "fake.png",
        mimeType: "image/png",
        sizeBytes: fakeBytes.byteLength,
      }),
    })
    const { data: session } = (await createRes.json()) as {
      data: UploadSessionDto
    }

    const putRes = await SELF.fetch(session.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(fakeBytes.byteLength),
      },
      body: fakeBytes,
    })
    expect(putRes.status).toBe(400)
    expect(await putRes.json()).toEqual({ error: "INVALID_MEDIA_SIGNATURE" })

    // Zero bytes written to R2
    expect(await env.BUCKET.head(session.objectKey)).toBeNull()
  })

  it("supports PicGo-compatible multipart upload with 5 MiB bound", async () => {
    const picgo = await seedToken("picgo", MEDIA_TOKEN_PRESETS.picgo)
    const jpeg = makeJpegBytes(512)

    const form = new FormData()
    form.set("file", new File([jpeg], "snap.jpg", { type: "image/jpeg" }))

    const res = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${picgo.secret}` },
      body: form,
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      data: MediaAssetDto & { url: string }
      url: string
    }
    expect(body.url).toBe(body.data.publicUrl)
    expect(body.data.url).toBe(body.data.publicUrl)
    expect(await env.BUCKET.head(body.data.objectKey)).not.toBeNull()

    // > 5 MiB rejected on multipart endpoint
    const bigForm = new FormData()
    bigForm.set(
      "file",
      new File([makePngBytes(5 * 1024 * 1024 + 1)], "big.png", {
        type: "image/png",
      })
    )
    const bigRes = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${picgo.secret}` },
      body: bigForm,
    })
    expect(bigRes.status).toBe(400)
    expect(await bigRes.json()).toEqual({ error: "MEDIA_FILE_TOO_LARGE" })
  })

  it("handles long UTF-8 search, rename, trash, restore, guarded unlink, background GC, and monotonic changes", async () => {
    const blog = await seedToken("blog", MEDIA_TOKEN_PRESETS.blog, {
      pool: "blog",
    })
    const longChineseName =
      "这是一张名称非常长超过五十字节用来测试搜索功能的架构示意图最终确认版.jpg"

    const form = new FormData()
    form.set(
      "file",
      new File([makeJpegBytes(256)], longChineseName, { type: "image/jpeg" })
    )
    const uploadRes = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${blog.secret}` },
      body: form,
    })
    const { data: asset } = (await uploadRes.json()) as { data: MediaAssetDto }

    // Search with > 50 byte UTF-8 query (works with instr(), would fail D1 LIKE)
    const searchRes = await SELF.fetch(
      `https://media.test/api/v1/assets?query=${encodeURIComponent(
        "这是一张名称非常长超过五十字节用来测试搜索功能的架构示意图"
      )}`,
      { headers: { Authorization: `Bearer ${blog.secret}` } }
    )
    expect(searchRes.status).toBe(200)
    const list = (await searchRes.json()) as MediaAssetListResponse
    expect(list.total).toBe(1)
    expect(list.items[0]?.id).toBe(asset.id)

    // Rename -> version 2
    const renameRes = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ displayName: "已重命名架构图" }),
      }
    )
    expect(renameRes.status).toBe(200)
    const renamed = ((await renameRes.json()) as { data: MediaAssetDto }).data
    expect(renamed.version).toBe(2)

    // Cannot unlink while ACTIVE -> 409
    const unlinkActive = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/unlink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      }
    )
    expect(unlinkActive.status).toBe(409)

    // Trash -> version 3 (R2 object still present!)
    const trashRes = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/trash`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${blog.secret}` },
      }
    )
    expect(trashRes.status).toBe(200)
    expect(await env.BUCKET.head(asset.objectKey)).not.toBeNull()

    // Restore -> version 4
    const restoreRes = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/restore`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${blog.secret}` },
      }
    )
    expect(restoreRes.status).toBe(200)
    expect(((await restoreRes.json()) as { data: MediaAssetDto }).data.version).toBe(4)

    // Trash again -> version 5
    await SELF.fetch(`https://media.test/api/v1/assets/${asset.id}/trash`, {
      method: "POST",
      headers: { Authorization: `Bearer ${blog.secret}` },
    })

    // Unlink with stale version -> 409
    const staleUnlink = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/unlink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 4 }),
      }
    )
    expect(staleUnlink.status).toBe(409)

    // Transitional /purge compatibility alias delegates to pool unlink (no direct R2 purge) and enforces expectedVersion
    const staleCompatPurge = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/purge`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 4 }),
      }
    )
    expect(staleCompatPurge.status).toBe(409)

    // Unlink with matching version 5 -> REMOVED; R2 object stays alive until background GC grace window passes
    const unlinkOk = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/unlink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 5 }),
      }
    )
    expect(unlinkOk.status).toBe(200)
    expect(await unlinkOk.json()).toEqual({
      assetId: asset.id,
      pool: "blog",
      status: "REMOVED",
      version: 6,
    })
    expect(await env.BUCKET.head(asset.objectKey)).not.toBeNull()

    // Idempotent replay of unlink returns 200 REMOVED without emitting extra events
    const unlinkReplay = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset.id}/unlink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 5 }),
      }
    )
    expect(unlinkReplay.status).toBe(200)

    // Within 5-min grace window -> GC skips
    const gcEarly = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 60_000)
    )
    expect(gcEarly.purged).toBe(0)
    expect(await env.BUCKET.head(asset.objectKey)).not.toBeNull()

    // After grace window -> GC physically purges R2 object
    const gcRun = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 10 * 60_000)
    )
    expect(gcRun.purged).toBe(1)
    expect(await env.BUCKET.head(asset.objectKey)).toBeNull()

    // Verify full ordered change log for blog pool
    const changesRes = await SELF.fetch(
      "https://media.test/api/v1/changes?after=0&limit=50",
      { headers: { Authorization: `Bearer ${blog.secret}` } }
    )
    expect(changesRes.status).toBe(200)
    const changes = (await changesRes.json()) as MediaChangesResponse
    expect(changes.events.map((e) => e.eventType)).toEqual([
      "CREATED",
      "RENAMED",
      "TRASHED",
      "RESTORED",
      "TRASHED",
      "UNLINKED",
    ])
    expect(changes.nextSeq).toBe(changes.events[changes.events.length - 1]!.seq)
  })

  it("reconciles stuck UPLOADING sessions (verifying metadata & magic bytes), expires PENDING, and finalizes stale PURGING objects", async () => {
    const pastIso = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const payload = makePngBytes(128)
    const recoveredKey = "images/2026/12/recovered.png"
    const rogueKey = "images/2026/12/rogue.png"
    const purgingKey = "images/2026/12/purging.png"

    await env.BUCKET.put(recoveredKey, payload, {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sessionId: "sess-recover", assetId: "asset-recover" },
    })
    await env.BUCKET.put(rogueKey, new Uint8Array(128), {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sessionId: "sess-rogue", assetId: "asset-rogue" },
    })
    await env.BUCKET.put(purgingKey, payload, {
      httpMetadata: { contentType: "image/png" },
    })

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, pool, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, created_at, updated_at
        ) VALUES ('sess-recover', 'd1', 'asset-recover', 'default', ?, 'recovered.png', 'recovered.png', 'image/png', ?, 'tok-1', 'UPLOADING', ?, ?, ?)`
      ).bind(recoveredKey, payload.byteLength, pastIso, pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, pool, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, created_at, updated_at
        ) VALUES ('sess-rogue', 'd3', 'asset-rogue', 'default', ?, 'rogue.png', 'rogue.png', 'image/png', 128, 'tok-1', 'UPLOADING', ?, ?, ?)`
      ).bind(rogueKey, pastIso, pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, pool, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, created_at, updated_at
        ) VALUES ('sess-expire', 'd2', 'asset-expire', 'default', 'images/2026/12/never.png', 'never.png', 'never.png', 'image/png', 128, 'tok-1', 'PENDING', ?, ?, ?)`
      ).bind(pastIso, pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO media_objects (
          id, object_key, public_url, mime_type, size_bytes, gc_state, unreferenced_at, created_at, updated_at
        ) VALUES ('asset-purging', ?, 'https://pic-staging.moeblue.top/images/2026/12/purging.png', 'image/png', 128, 'PURGING', ?, ?, ?)`
      ).bind(purgingKey, pastIso, pastIso, pastIso),
    ])

    const summary = await reconcileStaleUploadSessions(env)
    expect(summary).toEqual({ recovered: 1, expired: 1, failed: 1, purged: 1 })

    const recoveredAsset = await env.DB.prepare(
      `SELECT p.status, o.size_bytes FROM pool_assets p INNER JOIN media_objects o ON o.id = p.object_id WHERE p.object_id = 'asset-recover'`
    ).first<{ status: string; size_bytes: number }>()
    expect(recoveredAsset).toEqual({ status: "ACTIVE", size_bytes: 128 })

    expect(await env.BUCKET.head(rogueKey)).toBeNull()
    expect(await env.BUCKET.head(purgingKey)).toBeNull()

    const purgedObj = await env.DB.prepare(
      `SELECT gc_state FROM media_objects WHERE id = 'asset-purging'`
    ).first<{ gc_state: string }>()
    expect(purgedObj).toEqual({ gc_state: "PURGED" })

    const expiredSession = await env.DB.prepare(
      `SELECT status FROM upload_sessions WHERE id = 'sess-expire'`
    ).first<{ status: string }>()
    expect(expiredSession?.status).toBe("EXPIRED")
  })

  it("handles concurrent idempotency creation without invalidating winner, short-stream 400, purge lease, cleanup retry, and upload lease", async () => {
    const blog = await seedToken("blog", MEDIA_TOKEN_PRESETS.blog)

    // 4-way concurrent idempotent session creation -> 1x 201 + 3x 409, and winner's token stays valid!
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        SELF.fetch("https://media.test/api/v1/uploads", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${blog.secret}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "concurrent-key-1",
          },
          body: JSON.stringify({
            filename: "race.png",
            mimeType: "image/png",
            sizeBytes: 128,
          }),
        })
      )
    )
    const winners = responses.filter((r) => r.status === 201)
    const conflicts = responses.filter((r) => r.status === 409)
    expect(winners).toHaveLength(1)
    expect(conflicts).toHaveLength(3)
    const winnerSession = (
      (await winners[0]!.json()) as { data: UploadSessionDto }
    ).data
    expect(winnerSession.uploadToken).toMatch(/^up_/)

    // Winner's token works immediately on GET!
    const getWinner = await SELF.fetch(winnerSession.uploadUrl, {
      headers: { Authorization: `Bearer ${winnerSession.uploadToken}` },
    })
    expect(getWinner.status).toBe(200)

    // Expire that session and verify both idempotent replay and uploadToken GET return 410
    const pastIso = new Date(Date.now() - 60_000).toISOString()
    await env.DB.prepare(
      `UPDATE upload_sessions SET expires_at = ? WHERE id = ?`
    )
      .bind(pastIso, winnerSession.uploadId)
      .run()

    const expiredReplay = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "concurrent-key-1",
      },
      body: JSON.stringify({
        filename: "race.png",
        mimeType: "image/png",
        sizeBytes: 128,
      }),
    })
    expect(expiredReplay.status).toBe(410)

    const expiredRead = await SELF.fetch(winnerSession.uploadUrl, {
      headers: { Authorization: `Bearer ${winnerSession.uploadToken}` },
    })
    expect(expiredRead.status).toBe(410)

    // Short stream (85 bytes vs 128 declared) returns 400 MEDIA_UPLOAD_SIZE_MISMATCH (not 500)
    const shortBody = new ReadableStream({
      type: "bytes",
      start(controller) {
        controller.enqueue(makePngBytes(85))
        controller.close()
      },
    })
    await expect(
      streamValidatedImageToR2({
        body: shortBody,
        bucket: env.BUCKET,
        objectKey: "images/2026/12/short.png",
        assetId: "a-short",
        sessionId: "s-short",
        expectedSize: 128,
        expectedMime: "image/png",
        cacheControl: "public, max-age=86400",
      })
    ).rejects.toMatchObject({
      name: "UploadStreamError",
      code: "MEDIA_UPLOAD_SIZE_MISMATCH",
      status: 400,
    } satisfies Partial<UploadStreamError>)
    expect(await env.BUCKET.head("images/2026/12/short.png")).toBeNull()

    // JSON null rejected cleanly with 400 (not 500)
    const nullBody = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
      },
      body: "null",
    })
    expect(nullBody.status).toBe(400)

    // Active GC PURGING lease blocks concurrent GC claim; expired PURGING lease and PURGE_FAILED are finalized by reconcile
    const nowIso = new Date().toISOString()
    const futureLease = new Date(Date.now() + 120_000).toISOString()
    const staleUpdatedAt = new Date(Date.now() - 10 * 60_000).toISOString()
    await env.BUCKET.put("images/2026/12/busy.png", makePngBytes(128))
    await env.BUCKET.put("images/2026/12/stuck.png", makePngBytes(128))
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO media_objects (
          id, object_key, public_url, mime_type, size_bytes, gc_state, unreferenced_at, purge_lease_expires_at, created_at, updated_at
        ) VALUES ('asset-active-lease', 'images/2026/12/busy.png', 'https://pic-staging.moeblue.top/images/2026/12/busy.png', 'image/png', 128, 'PURGING', ?, ?, ?, ?)`
      ).bind(pastIso, futureLease, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO media_objects (
          id, object_key, public_url, mime_type, size_bytes, gc_state, unreferenced_at, purge_lease_expires_at, created_at, updated_at
        ) VALUES ('asset-stuck', 'images/2026/12/stuck.png', 'https://pic-staging.moeblue.top/images/2026/12/stuck.png', 'image/png', 128, 'PURGING', ?, ?, ?, ?)`
      ).bind(pastIso, pastIso, nowIso, nowIso),
    ])

    const leaseSweep = await reconcileStaleUploadSessions(env)
    expect(leaseSweep.purged).toBe(1) // Only asset-stuck finalized; asset-active-lease protected!
    expect(await env.BUCKET.head("images/2026/12/busy.png")).not.toBeNull()
    expect(await env.BUCKET.head("images/2026/12/stuck.png")).toBeNull()
    await env.BUCKET.delete("images/2026/12/busy.png")
    await env.DB.prepare(
      `DELETE FROM media_objects WHERE id = 'asset-active-lease'`
    ).run()

    // Reconcile respects active upload lease (does not fail in-flight PUT whose expires_at passed)
    // and retries CLEANUP_PENDING when R2 delete fails transiently, plus finishes PURGE_FAILED!
    const rogueRetryKey = "images/2026/12/rogue-retry.png"
    await env.BUCKET.put(rogueRetryKey, new Uint8Array(128), {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sessionId: "sess-cleanup-retry", assetId: "a-cr" },
    })
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, pool, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, lease_expires_at, created_at, updated_at
        ) VALUES ('sess-inflight', 'd-in', 'a-in', 'default', 'images/2026/12/inflight.png', 'in.png', 'in.png', 'image/png', 128, 'tok-1', 'UPLOADING', ?, ?, ?, ?)`
      ).bind(pastIso, futureLease, pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, pool, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, lease_expires_at, created_at, updated_at
        ) VALUES ('sess-cleanup-retry', 'd-cr', 'a-cr', 'default', ?, 'cr.png', 'cr.png', 'image/png', 128, 'tok-1', 'UPLOADING', ?, ?, ?, ?)`
      ).bind(rogueRetryKey, pastIso, pastIso, pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO media_objects (
          id, object_key, public_url, mime_type, size_bytes, gc_state, unreferenced_at, created_at, updated_at
        ) VALUES ('asset-pf', 'images/2026/12/pf.png', 'https://pic-staging.moeblue.top/images/2026/12/pf.png', 'image/png', 128, 'PURGE_FAILED', ?, ?, ?)`
      ).bind(staleUpdatedAt, staleUpdatedAt, staleUpdatedAt),
    ])

    // First reconcile: inject R2 delete failure on rogue object -> transitions to CLEANUP_PENDING (not FAILED)
    const failingDeleteBucket = {
      head: (k: string) => env.BUCKET.head(k),
      get: (k: string, opts?: R2GetOptions) => env.BUCKET.get(k, opts),
      delete: async (k: string) => {
        if (k === rogueRetryKey) throw new Error("transient delete failure")
        return env.BUCKET.delete(k)
      },
    } as unknown as R2Bucket

    const firstReconcile = await reconcileStaleUploadSessions({
      ...env,
      BUCKET: failingDeleteBucket,
    })
    expect(firstReconcile.purged).toBe(1) // PURGE_FAILED finalized!
    const inflightRow = await env.DB.prepare(
      `SELECT status FROM upload_sessions WHERE id = 'sess-inflight'`
    ).first<{ status: string }>()
    expect(inflightRow?.status).toBe("UPLOADING") // Active lease protected!
    const cleanupRow = await env.DB.prepare(
      `SELECT status FROM upload_sessions WHERE id = 'sess-cleanup-retry'`
    ).first<{ status: string }>()
    expect(cleanupRow?.status).toBe("CLEANUP_PENDING")

    // Second reconcile with healthy bucket finishes deleting rogue object and transitions to FAILED
    const secondReconcile = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 20 * 60_000)
    )
    expect(secondReconcile.failed).toBe(1)
    expect(await env.BUCKET.head(rogueRetryKey)).toBeNull()

    // Ambiguous "Unexpected end of JSON input" AFTER full body forwarded MUST be 500 ambiguousR2State: true
    // (never misclassified as 400 MEDIA_UPLOAD_SIZE_MISMATCH)
    const fullPng = makePngBytes(128)
    const fullBody = new ReadableStream({
      type: "bytes",
      start(controller) {
        controller.enqueue(fullPng)
        controller.close()
      },
    })
    const lostAckBucket = {
      async put(key: string, body: ReadableStream<Uint8Array>, opts: R2PutOptions) {
        await env.BUCKET.put(key, body, opts)
        throw new SyntaxError("Unexpected end of JSON input")
      },
    } as unknown as R2Bucket

    await expect(
      streamValidatedImageToR2({
        body: fullBody,
        bucket: lostAckBucket,
        objectKey: "images/2026/12/lost-ack.png",
        assetId: "a-lost",
        sessionId: "s-lost",
        expectedSize: 128,
        expectedMime: "image/png",
        cacheControl: "public, max-age=86400",
      })
    ).rejects.toMatchObject({
      name: "UploadStreamError",
      code: "MEDIA_REQUEST_FAILED",
      status: 500,
      ambiguousR2State: true,
    } satisfies Partial<UploadStreamError>)
    await env.BUCKET.delete("images/2026/12/lost-ack.png")

    // Empty HEAD does not immediately mark UPLOADING as FAILED: late-landing R2 object is recovered on recheck!
    const lateKey = "images/2026/12/late-land.png"
    await env.DB.prepare(
      `INSERT INTO upload_sessions (
        id, token_digest, asset_id, object_key, original_filename,
        display_name, mime_type, expected_size, created_by,
        status, expires_at, lease_expires_at, created_at, updated_at
      ) VALUES ('sess-late', 'd-late', 'asset-late', ?, 'late.png', 'late.png', 'image/png', 128, 'tok-1', 'UPLOADING', ?, ?, ?, ?)`
    )
      .bind(lateKey, pastIso, pastIso, pastIso, pastIso)
      .run()

    const missOnce = await reconcileStaleUploadSessions(env, new Date())
    expect(missOnce.failed).toBe(0)
    const afterFirstMiss = await env.DB.prepare(
      `SELECT status, error_code FROM upload_sessions WHERE id = 'sess-late'`
    ).first<{ status: string; error_code: string | null }>()
    expect(afterFirstMiss).toEqual({
      status: "UPLOADING",
      error_code: "RECONCILE_HEAD_MISS_1",
    })

    // Object lands before the 15-min recheck window elapses -> next reconcile recovers it!
    await env.BUCKET.put(lateKey, makePngBytes(128), {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sessionId: "sess-late", assetId: "asset-late" },
    })
    const afterLanding = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 20 * 60_000)
    )
    expect(afterLanding.recovered).toBe(1)
    const recoveredLate = await env.DB.prepare(
      `SELECT status FROM pool_assets WHERE object_id = 'asset-late'`
    ).first<{ status: string }>()
    expect(recoveredLate?.status).toBe("ACTIVE")
    await env.BUCKET.delete(lateKey)

    // Early R2 rejection cancels upstream stream without hanging & flags ambiguousR2State
    let canceled = false
    const source = new ReadableStream({
      type: "bytes",
      start(controller) {
        controller.enqueue(makePngBytes(128))
      },
      cancel() {
        canceled = true
      },
    })
    const failingBucket = {
      async put() {
        throw new Error("simulated r2 failure")
      },
    } as unknown as R2Bucket

    await expect(
      streamValidatedImageToR2({
        body: source,
        bucket: failingBucket,
        objectKey: "images/2026/12/fail.png",
        assetId: "a-fail",
        sessionId: "s-fail",
        expectedSize: 1024,
        expectedMime: "image/png",
        cacheControl: "public, max-age=86400",
      })
    ).rejects.toMatchObject({
      name: "UploadStreamError",
      ambiguousR2State: true,
    } satisfies Partial<UploadStreamError>)
    expect(canceled).toBe(true)
  })

  it("handles Round 3 race/stream regressions: stale HEAD CAS vs lease renewal, delayed trailing byte, errored short stream, and per-item HEAD failure backoff", async () => {
    const pastIso = new Date(Date.now() - 20 * 60_000).toISOString()

    // 1. Stale second empty HEAD must NOT overwrite a concurrently renewed lease!
    const casKey = "images/2026/12/cas-renew.png"
    await env.DB.prepare(
      `INSERT INTO upload_sessions (
        id, token_digest, asset_id, object_key, original_filename,
        display_name, mime_type, expected_size, created_by,
        status, error_code, expires_at, lease_expires_at, created_at, updated_at
      ) VALUES ('sess-cas', 'd-cas', 'asset-cas', ?, 'cas.png', 'cas.png', 'image/png', 128, 'tok-1', 'UPLOADING', 'RECONCILE_HEAD_MISS_1', ?, ?, ?, ?)`
    )
      .bind(casKey, pastIso, pastIso, pastIso, pastIso)
      .run()

    const renewedAt = new Date().toISOString()
    const renewedLease = new Date(Date.now() + 2 * 60_000).toISOString()
    const racingHeadBucket = {
      async head(key: string) {
        if (key === casKey) {
          // Simulate an in-flight PUT/buffered upload renewing the lease while reconcile's HEAD is in flight.
          await env.DB.prepare(
            `UPDATE upload_sessions
             SET error_code = 'MEDIA_REQUEST_FAILED', lease_expires_at = ?, updated_at = ?
             WHERE id = 'sess-cas' AND status = 'UPLOADING'`
          )
            .bind(renewedLease, renewedAt)
            .run()
          return null
        }
        return env.BUCKET.head(key)
      },
      get: (k: string, opts?: R2GetOptions) => env.BUCKET.get(k, opts),
      delete: (k: string) => env.BUCKET.delete(k),
    } as unknown as R2Bucket

    const raceSummary = await reconcileStaleUploadSessions({
      ...env,
      BUCKET: racingHeadBucket,
    })
    expect(raceSummary.failed).toBe(0)
    const afterRace = await env.DB.prepare(
      `SELECT status, error_code, lease_expires_at FROM upload_sessions WHERE id = 'sess-cas'`
    ).first<{
      status: string
      error_code: string | null
      lease_expires_at: string | null
    }>()
    expect(afterRace).toEqual({
      status: "UPLOADING",
      error_code: "MEDIA_REQUEST_FAILED",
      lease_expires_at: renewedLease,
    })

    // Late R2 object lands and is recovered once the renewed lease expires
    await env.BUCKET.put(casKey, makePngBytes(128), {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sessionId: "sess-cas", assetId: "asset-cas" },
    })
    const recoveredAfterRenew = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 5 * 60_000)
    )
    expect(recoveredAfterRenew.recovered).toBe(1)
    expect(
      (
        await env.DB.prepare(
          `SELECT status FROM pool_assets WHERE object_id = 'asset-cas'`
        ).first<{ status: string }>()
      )?.status
    ).toBe("ACTIVE")
    await env.BUCKET.delete(casKey)

    // 2. Delayed oversized trailing byte after full expectedSize MUST reject with 400 and NEVER commit to R2
    const delayedOversizeKey = "images/2026/12/delayed-oversize.png"
    const full128 = makePngBytes(128)
    const delayedOversizeBody = new ReadableStream({
      type: "bytes",
      async start(controller) {
        controller.enqueue(full128.subarray(0, 64))
        controller.enqueue(full128.subarray(64, 128))
        await new Promise((resolve) => setTimeout(resolve, 25))
        controller.enqueue(new Uint8Array([0x42]))
        controller.close()
      },
    })
    await expect(
      streamValidatedImageToR2({
        body: delayedOversizeBody,
        bucket: env.BUCKET,
        objectKey: delayedOversizeKey,
        assetId: "a-over",
        sessionId: "s-over",
        expectedSize: 128,
        expectedMime: "image/png",
        cacheControl: "public, max-age=86400",
      })
    ).rejects.toMatchObject({
      name: "UploadStreamError",
      code: "MEDIA_UPLOAD_SIZE_MISMATCH",
      status: 400,
    } satisfies Partial<UploadStreamError>)
    expect(await env.BUCKET.head(delayedOversizeKey)).toBeNull()

    // 3. Client short stream aborting via controller.error() MUST return 400 MEDIA_UPLOAD_SIZE_MISMATCH (not 500)
    const erroredShortKey = "images/2026/12/errored-short.png"
    const erroredShortBody = new ReadableStream({
      type: "bytes",
      async start(controller) {
        controller.enqueue(makePngBytes(85))
        await new Promise((resolve) => setTimeout(resolve, 10))
        controller.error(new Error("client connection reset"))
      },
    })
    await expect(
      streamValidatedImageToR2({
        body: erroredShortBody,
        bucket: env.BUCKET,
        objectKey: erroredShortKey,
        assetId: "a-eshort",
        sessionId: "s-eshort",
        expectedSize: 128,
        expectedMime: "image/png",
        cacheControl: "public, max-age=86400",
      })
    ).rejects.toMatchObject({
      name: "UploadStreamError",
      code: "MEDIA_UPLOAD_SIZE_MISMATCH",
      status: 400,
    } satisfies Partial<UploadStreamError>)
    expect(await env.BUCKET.head(erroredShortKey)).toBeNull()

    // Also when all 128 bytes arrived (final byte held) and client errors instead of clean EOF
    const erroredAtBoundaryKey = "images/2026/12/errored-boundary.png"
    const erroredBoundaryBody = new ReadableStream({
      type: "bytes",
      async start(controller) {
        controller.enqueue(makePngBytes(128))
        await new Promise((resolve) => setTimeout(resolve, 10))
        controller.error(new Error("client reset before eof"))
      },
    })
    await expect(
      streamValidatedImageToR2({
        body: erroredBoundaryBody,
        bucket: env.BUCKET,
        objectKey: erroredAtBoundaryKey,
        assetId: "a-ebound",
        sessionId: "s-ebound",
        expectedSize: 128,
        expectedMime: "image/png",
        cacheControl: "public, max-age=86400",
      })
    ).rejects.toMatchObject({
      name: "UploadStreamError",
      code: "MEDIA_UPLOAD_SIZE_MISMATCH",
      status: 400,
    } satisfies Partial<UploadStreamError>)
    expect(await env.BUCKET.head(erroredAtBoundaryKey)).toBeNull()

    // 4. Single-item BUCKET.head() throw in CLEANUP_PENDING backs off ONLY that item and does NOT abort batch
    const badHeadKey = "images/2026/12/head-throws.png"
    const goodCleanupKey = "images/2026/12/good-cleanup.png"
    const purgeOkKey = "images/2026/12/purge-still-runs.png"
    await env.BUCKET.put(goodCleanupKey, new Uint8Array(128), {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { sessionId: "sess-good-c", assetId: "a-good-c" },
    })
    await env.BUCKET.put(purgeOkKey, makePngBytes(128), {
      httpMetadata: { contentType: "image/png" },
    })

    const earlierIso = new Date(Date.now() - 30 * 60_000).toISOString()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, lease_expires_at, created_at, updated_at
        ) VALUES ('sess-bad-head', 'd-bh', 'a-bh', ?, 'bh.png', 'bh.png', 'image/png', 128, 'tok-1', 'CLEANUP_PENDING', ?, ?, ?, ?)`
      ).bind(badHeadKey, earlierIso, earlierIso, earlierIso, earlierIso),
      env.DB.prepare(
        `INSERT INTO upload_sessions (
          id, token_digest, asset_id, object_key, original_filename,
          display_name, mime_type, expected_size, created_by,
          status, expires_at, lease_expires_at, created_at, updated_at
        ) VALUES ('sess-good-c', 'd-gc', 'a-gc', ?, 'gc.png', 'gc.png', 'image/png', 128, 'tok-1', 'CLEANUP_PENDING', ?, ?, ?, ?)`
      ).bind(goodCleanupKey, pastIso, pastIso, pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO media_objects (
          id, object_key, public_url, mime_type, size_bytes, gc_state, unreferenced_at, created_at, updated_at
        ) VALUES ('asset-batch-pf', ?, 'https://pic-staging.moeblue.top/images/2026/12/purge-still-runs.png', 'image/png', 128, 'PURGE_FAILED', ?, ?, ?)`
      ).bind(purgeOkKey, pastIso, pastIso, pastIso),
    ])

    const flakyHeadBucket = {
      async head(key: string) {
        if (key === badHeadKey) throw new Error("transient r2 head outage")
        return env.BUCKET.head(key)
      },
      get: (k: string, opts?: R2GetOptions) => env.BUCKET.get(k, opts),
      delete: (k: string) => env.BUCKET.delete(k),
    } as unknown as R2Bucket

    const batchRes = await reconcileStaleUploadSessions({
      ...env,
      BUCKET: flakyHeadBucket,
    })
    expect(batchRes.failed).toBe(1) // sess-good-c cleaned up!
    expect(batchRes.purged).toBe(1) // asset-batch-pf purged!
    expect(await env.BUCKET.head(goodCleanupKey)).toBeNull()
    expect(await env.BUCKET.head(purgeOkKey)).toBeNull()

    const backedOff = await env.DB.prepare(
      `SELECT status, lease_expires_at FROM upload_sessions WHERE id = 'sess-bad-head'`
    ).first<{ status: string; lease_expires_at: string | null }>()
    expect(backedOff?.status).toBe("CLEANUP_PENDING")
    expect(new Date(backedOff!.lease_expires_at!).getTime()).toBeGreaterThan(
      Date.now() + 5 * 60_000
    )
  })

  it("purges Cloudflare CDN cache URL best-effort when configured and returns null when unconfigured", async () => {
    const targetUrl = "https://pic.moeblue.top/images/2026/12/sample.png"

    // Unconfigured -> null (no HTTP call)
    expect(await purgeCdnCacheUrl({}, targetUrl)).toBeNull()

    // Configured -> calls Zone purge_cache with exact single-file payload
    let capturedUrl = ""
    let capturedBody = ""
    const okFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedBody = String(init?.body ?? "")
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }) as typeof globalThis.fetch

    expect(
      await purgeCdnCacheUrl(
        {
          CF_ZONE_ID: "cddd6b1e1b1cbcda1f531beaacdb9dd7",
          CF_CACHE_PURGE_TOKEN: "cf-test-token",
        },
        targetUrl,
        { fetch: okFetch }
      )
    ).toBe(true)
    expect(capturedUrl).toBe(
      "https://api.cloudflare.com/client/v4/zones/cddd6b1e1b1cbcda1f531beaacdb9dd7/purge_cache"
    )
    expect(JSON.parse(capturedBody)).toEqual({ files: [targetUrl] })

    // Remote 500 or network error -> returns false without throwing
    const failFetch = (async () =>
      new Response(JSON.stringify({ success: false }), {
        status: 500,
      })) as typeof globalThis.fetch
    expect(
      await purgeCdnCacheUrl(
        {
          CF_ZONE_ID: "cddd6b1e1b1cbcda1f531beaacdb9dd7",
          CF_CACHE_PURGE_TOKEN: "cf-test-token",
        },
        targetUrl,
        { fetch: failFetch }
      )
    ).toBe(false)

    // Failed purge persists in cdn_purge_queue and succeeds on later cron retry
    const t0 = new Date("2026-12-26T00:00:00.000Z")
    const cdnEnv = {
      DB: env.DB,
      CF_ZONE_ID: "cddd6b1e1b1cbcda1f531beaacdb9dd7",
      CF_CACHE_PURGE_TOKEN: "cf-test-token",
    }
    expect(
      await purgeCdnCacheUrlWithRetryQueue(cdnEnv, targetUrl, t0, {
        fetch: failFetch,
      })
    ).toBe(false)

    const queued = await env.DB.prepare(
      `SELECT url, attempts FROM cdn_purge_queue WHERE url = ?`
    )
      .bind(targetUrl)
      .first<{ url: string; attempts: number }>()
    expect(queued).toEqual({ url: targetUrl, attempts: 0 })

    // Not due yet at +1 min
    expect(
      await retryQueuedCdnPurges(
        cdnEnv,
        new Date(t0.getTime() + 60_000),
        { fetch: okFetch }
      )
    ).toBe(0)

    // Due at +10 min -> retries and deletes queue entry once Cloudflare returns 200
    expect(
      await retryQueuedCdnPurges(
        cdnEnv,
        new Date(t0.getTime() + 10 * 60_000),
        { fetch: okFetch }
      )
    ).toBe(1)
    const afterRetry = await env.DB.prepare(
      `SELECT url FROM cdn_purge_queue WHERE url = ?`
    )
      .bind(targetUrl)
      .first()
    expect(afterRetry).toBeNull()
  })

  it("extracts lossless PNG/GIF dimensions on upload and purges transform presets when enabled", async () => {
    const token = await seedToken("dims-test", [
      "assets:read",
      "assets:upload",
    ])

    // Valid PNG header with IHDR 640x480
    const pngBytes = new Uint8Array(64)
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    pngBytes.set([0x00, 0x00, 0x00, 0x0d], 8)
    pngBytes.set([0x49, 0x48, 0x44, 0x52], 12)
    const pngView = new DataView(pngBytes.buffer)
    pngView.setUint32(16, 640, false)
    pngView.setUint32(20, 480, false)

    const createRes = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "dims.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
      }),
    })
    expect(createRes.status).toBe(201)
    const { data: session } = (await createRes.json()) as {
      data: { uploadUrl: string; uploadToken: string }
    }

    const putRes = await SELF.fetch(session.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(pngBytes.byteLength),
      },
      body: pngBytes,
    })
    expect(putRes.status).toBe(201)
    const { data: uploaded } = (await putRes.json()) as {
      data: { id: string; width: number | null; height: number | null }
    }
    expect(uploaded.width).toBe(640)
    expect(uploaded.height).toBe(480)

    const getRes = await SELF.fetch(
      `https://media.test/api/v1/assets/${uploaded.id}`,
      {
        headers: { Authorization: `Bearer ${token.secret}` },
      }
    )
    expect(getRes.status).toBe(200)
    const { data: fetched } = (await getRes.json()) as {
      data: { width: number | null; height: number | null }
    }
    expect(fetched.width).toBe(640)
    expect(fetched.height).toBe(480)

    // Cloudflare purges all `/cdn-cgi/image/...` variants automatically when the original URL is purged
    const capturedPayloads: Array<{ files: string[] }> = []
    const okFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedPayloads.push(
        JSON.parse(String(init?.body ?? "{}")) as { files: string[] }
      )
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }) as typeof globalThis.fetch

    const txEnv = {
      DB: env.DB,
      CF_ZONE_ID: "cddd6b1e1b1cbcda1f531beaacdb9dd7",
      CF_CACHE_PURGE_TOKEN: "cf-test-token",
    }
    const pngUrl = "https://pic.moeblue.top/media/2026/12/dims.png"
    expect(
      await purgeCdnCacheUrlWithRetryQueue(txEnv, pngUrl, new Date(), {
        fetch: okFetch,
      })
    ).toBe(true)
    expect(capturedPayloads[0]?.files).toEqual([pngUrl])
  })

  it("deduplicates uploads via pre-flight and streaming SHA-256 without reusing TRASHED assets", async () => {
    const token = await seedToken("dedup-test", [
      "assets:read",
      "assets:upload",
      "assets:trash",
    ])

    // Multi-chunk PNG (>64 bytes so streaming DigestStream path executes)
    const pngBytes = new Uint8Array(256)
    pngBytes.set(VALID_PNG_HEADER, 0)
    pngBytes.fill(0xab, VALID_PNG_HEADER.length)
    const expectedHash = await sha256HexBytes(pngBytes)

    // 1. Initial streaming upload
    const create1 = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "first.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
      }),
    })
    expect(create1.status).toBe(201)
    const { data: s1 } = (await create1.json()) as { data: UploadSessionDto }
    const put1 = await SELF.fetch(s1.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${s1.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(pngBytes.byteLength),
      },
      body: pngBytes,
    })
    expect(put1.status).toBe(201)
    const { data: firstAsset } = (await put1.json()) as {
      data: MediaAssetDto
    }
    expect(firstAsset.sha256).toBe(expectedHash)

    // 2. Pre-flight dedup with sha256 + Idempotency-Key -> 200 COMPLETED, persisted & readable
    const create2 = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "dedup-idem-1",
      },
      body: JSON.stringify({
        filename: "duplicate-copy.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        sha256: expectedHash,
      }),
    })
    expect(create2.status).toBe(200)
    const { data: s2 } = (await create2.json()) as { data: UploadSessionDto }
    expect(s2.status).toBe("COMPLETED")
    expect(s2.deduplicated).toBe(true)
    expect(s2.asset?.id).toBe(firstAsset.id)
    expect(s2.objectKey).toBe(firstAsset.objectKey)

    // Persisted pre-flight dedup session is queryable via GET and Idempotency-Key replay
    const getS2 = await SELF.fetch(s2.uploadUrl, {
      headers: { Authorization: `Bearer ${token.secret}` },
    })
    expect(getS2.status).toBe(200)
    const { data: s2Fetched } = (await getS2.json()) as {
      data: UploadSessionDto
    }
    expect(s2Fetched.status).toBe("COMPLETED")
    expect(s2Fetched.deduplicated).toBe(true)
    expect(s2Fetched.objectKey).toBe(firstAsset.objectKey)
    expect(s2Fetched.asset?.id).toBe(firstAsset.id)

    const replayS2 = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "dedup-idem-1",
      },
      body: JSON.stringify({
        filename: "duplicate-copy.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        sha256: expectedHash,
      }),
    })
    expect(replayS2.status).toBe(200)
    const { data: s2Replay } = (await replayS2.json()) as {
      data: UploadSessionDto
    }
    expect(s2Replay.uploadId).toBe(s2.uploadId)
    expect(s2Replay.deduplicated).toBe(true)
    expect(s2Replay.objectKey).toBe(firstAsset.objectKey)

    // Replaying same Idempotency-Key with a DIFFERENT sha256 must fail with 409
    const otherPng = new Uint8Array(pngBytes)
    otherPng[pngBytes.byteLength - 1] = 0x00
    const otherHash = await sha256HexBytes(otherPng)
    const conflictReplay = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "dedup-idem-1",
      },
      body: JSON.stringify({
        filename: "duplicate-copy.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        sha256: otherHash,
      }),
    })
    expect(conflictReplay.status).toBe(409)

    // Delegated uploadToken must NOT leak another owner's metadata (createdBy / displayName / originalFilename)
    const delegator = await seedToken("delegator-with-read", [
      "assets:read",
      "uploads:delegate",
    ])
    const delCreate = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${delegator.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "delegated-client-name.png",
        displayName: "Delegated Client Title",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
      }),
    })
    expect(delCreate.status).toBe(201)
    const { data: delSess } = (await delCreate.json()) as {
      data: UploadSessionDto
    }
    const delPut = await SELF.fetch(delSess.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${delSess.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(pngBytes.byteLength),
      },
      body: pngBytes,
    })
    expect(delPut.status).toBe(200)
    const delPutJson = (await delPut.json()) as {
      data: MediaAssetDto
      deduplicated?: boolean
    }
    expect(delPutJson.deduplicated).toBe(true)
    expect(delPutJson.data.id).toBe(firstAsset.id)
    expect(delPutJson.data.createdBy).toBeNull()
    expect(delPutJson.data.displayName).toBe("Delegated Client Title")
    expect(delPutJson.data.originalFilename).toBe("delegated-client-name.png")

    // GET with short-lived uploadToken is also redacted
    const delGetToken = await SELF.fetch(delSess.uploadUrl, {
      headers: { Authorization: `Bearer ${delSess.uploadToken}` },
    })
    expect(delGetToken.status).toBe(200)
    const { data: delGetTokenDto } = (await delGetToken.json()) as {
      data: UploadSessionDto
    }
    expect(delGetTokenDto.asset?.createdBy).toBeNull()
    expect(delGetTokenDto.asset?.displayName).toBe("Delegated Client Title")

    // GET with delegator's assets:read Bearer token sees full authoritative metadata
    const delGetFull = await SELF.fetch(delSess.uploadUrl, {
      headers: { Authorization: `Bearer ${delegator.secret}` },
    })
    expect(delGetFull.status).toBe(200)
    const { data: delGetFullDto } = (await delGetFull.json()) as {
      data: UploadSessionDto
    }
    expect(delGetFullDto.asset?.createdBy).toBe(firstAsset.createdBy)
    expect(delGetFullDto.asset?.originalFilename).toBe("first.png")

    // 3. Post-upload streaming dedup without pre-flight sha256 -> reuses asset, cleans temp R2 object,
    //    and GET /uploads/:id exposes live winner objectKey + deduplicated=true
    const create3 = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "no-preflight.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
      }),
    })
    expect(create3.status).toBe(201)
    const { data: s3 } = (await create3.json()) as { data: UploadSessionDto }
    const put3 = await SELF.fetch(s3.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${s3.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(pngBytes.byteLength),
      },
      body: pngBytes,
    })
    expect(put3.status).toBe(200)
    const put3Json = (await put3.json()) as {
      data: MediaAssetDto
      deduplicated?: boolean
    }
    expect(put3Json.deduplicated).toBe(true)
    expect(put3Json.data.id).toBe(firstAsset.id)
    expect(await env.BUCKET.head(s3.objectKey)).toBeNull()

    const getS3 = await SELF.fetch(s3.uploadUrl, {
      headers: { Authorization: `Bearer ${token.secret}` },
    })
    expect(getS3.status).toBe(200)
    const { data: s3Fetched } = (await getS3.json()) as {
      data: UploadSessionDto
    }
    expect(s3Fetched.deduplicated).toBe(true)
    expect(s3Fetched.objectKey).toBe(firstAsset.objectKey)
    expect(await env.BUCKET.head(s3Fetched.objectKey)).not.toBeNull()

    // 4. Permission boundary: upload-only token (without assets:read) MUST NOT pre-flight probe another principal's asset,
    //    and once it proves possession via PUT it deduplicates onto the live object with redacted metadata (same pool)
    const uploadOnly = await seedToken("upload-only", ["assets:upload"])
    const otherPre = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${uploadOnly.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "own-copy.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        sha256: expectedHash,
      }),
    })
    expect(otherPre.status).toBe(201)
    const { data: otherSess } = (await otherPre.json()) as {
      data: UploadSessionDto
    }
    expect(otherSess.status).toBe("PENDING")

    const otherPut = await SELF.fetch(otherSess.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${otherSess.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(pngBytes.byteLength),
      },
      body: pngBytes,
    })
    expect(otherPut.status).toBe(200)
    const { data: dedupedSamePool } = (await otherPut.json()) as {
      data: MediaAssetDto
    }
    expect(dedupedSamePool.id).toBe(firstAsset.id)
    expect(dedupedSamePool.createdBy).toBeNull()
    expect(dedupedSamePool.originalFilename).toBe("own-copy.png")

    // 5. Trash the active copy -> pre-flight sha256 does NOT silently reuse TRASHED asset
    const trashRes = await SELF.fetch(
      `https://media.test/api/v1/assets/${firstAsset.id}/trash`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token.secret}` },
      }
    )
    expect(trashRes.status).toBe(200)

    const create4 = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "after-trash.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        sha256: expectedHash,
      }),
    })
    expect(create4.status).toBe(201)
    const { data: s4 } = (await create4.json()) as { data: UploadSessionDto }
    expect(s4.status).toBe("PENDING")
    expect(s4.deduplicated).toBeUndefined()

    // 6. Declaring expected sha256 of image A but PUTting different same-size bytes B must fail 409 & clean R2
    const mismatchPut = await SELF.fetch(s4.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${s4.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(otherPng.byteLength),
      },
      body: otherPng,
    })
    expect(mismatchPut.status).toBe(409)
    expect(await env.BUCKET.head(s4.objectKey)).toBeNull()
    const failedAsset = await env.DB.prepare(
      `SELECT id FROM media_objects WHERE id = ?`
    )
      .bind(s4.assetId)
      .first()
    expect(failedAsset).toBeNull()

    // 7. Rotating a PENDING session created without sha256 MUST reject adding a new sha256 (409)
    const noHashCreate = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "rotate-hash-guard-1",
      },
      body: JSON.stringify({
        filename: "rotate-guard.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
      }),
    })
    expect(noHashCreate.status).toBe(201)

    const rotateWithNewHash = await SELF.fetch(
      "https://media.test/api/v1/uploads",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.secret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "rotate-hash-guard-1",
          "X-Rotate-Upload-Token": "1",
        },
        body: JSON.stringify({
          filename: "rotate-guard.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
          sha256: otherHash,
        }),
      }
    )
    expect(rotateWithNewHash.status).toBe(409)
  })

  it("atomically deduplicates concurrent identical buffered and streaming uploads and cleans up temp keys", async () => {
    const token = await seedToken("race-test", [
      "assets:read",
      "assets:upload",
    ])

    // 1. Concurrent buffered uploads of identical PNG
    const bufPng = new Uint8Array(256)
    bufPng.set(VALID_PNG_HEADER, 0)
    bufPng.fill(0x55, VALID_PNG_HEADER.length)

    const [b1, b2] = await Promise.all([
      saveBufferedImageWithSession(env, {
        pool: "default",
        filename: "race-a.png",
        mimeType: "image/png",
        bytes: bufPng,
        maxBytes: 1024 * 1024,
        createdBy: "admin:race@example.com",
        canReadAllAssets: true,
      }),
      saveBufferedImageWithSession(env, {
        pool: "default",
        filename: "race-b.png",
        mimeType: "image/png",
        bytes: bufPng,
        maxBytes: 1024 * 1024,
        createdBy: "admin:race@example.com",
        canReadAllAssets: true,
      }),
    ])
    expect(b1.asset.id).toBe(b2.asset.id)
    expect([b1.deduplicated, b2.deduplicated].sort()).toEqual([false, true])

    const bufHash = await sha256HexBytes(bufPng)
    const activeBufCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM media_objects WHERE gc_state = 'LIVE' AND sha256 = ?`
    )
      .bind(bufHash)
      .first<{ n: number }>()
    expect(activeBufCount?.n).toBe(1)

    const createdBufEvents = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM asset_events WHERE asset_id = ? AND event_type = 'CREATED'`
    )
      .bind(b1.asset.id)
      .first<{ n: number }>()
    expect(createdBufEvents?.n).toBe(1)

    // 2. Concurrent streaming PUT uploads of identical PNG
    const streamPng = new Uint8Array(300)
    streamPng.set(VALID_PNG_HEADER, 0)
    streamPng.fill(0x77, VALID_PNG_HEADER.length)

    const mkSession = async (name: string) => {
      const res = await SELF.fetch("https://media.test/api/v1/uploads", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: name,
          mimeType: "image/png",
          sizeBytes: streamPng.byteLength,
        }),
      })
      expect(res.status).toBe(201)
      return ((await res.json()) as { data: UploadSessionDto }).data
    }

    const [sessA, sessB] = await Promise.all([
      mkSession("stream-a.png"),
      mkSession("stream-b.png"),
    ])

    const [putA, putB] = await Promise.all([
      SELF.fetch(sessA.uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${sessA.uploadToken}`,
          "Content-Type": "image/png",
          "Content-Length": String(streamPng.byteLength),
        },
        body: streamPng,
      }),
      SELF.fetch(sessB.uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${sessB.uploadToken}`,
          "Content-Type": "image/png",
          "Content-Length": String(streamPng.byteLength),
        },
        body: streamPng,
      }),
    ])
    expect([putA.status, putB.status].sort()).toEqual([200, 201])
    const [jsonA, jsonB] = (await Promise.all([putA.json(), putB.json()])) as [
      { data: MediaAssetDto; deduplicated?: boolean },
      { data: MediaAssetDto; deduplicated?: boolean },
    ]
    expect(jsonA.data.id).toBe(jsonB.data.id)
    expect([Boolean(jsonA.deduplicated), Boolean(jsonB.deduplicated)].sort()).toEqual(
      [false, true]
    )

    // Winner R2 key exists, loser temp R2 key was removed
    const winnerKey = jsonA.data.objectKey
    const loserKey =
      sessA.objectKey === winnerKey ? sessB.objectKey : sessA.objectKey
    expect(await env.BUCKET.head(winnerKey)).not.toBeNull()
    expect(await env.BUCKET.head(loserKey)).toBeNull()

    // 3. Deferred cleanup_object_key recovery in cron deletes stale temp key safely
    const orphanTempKey = "images/2026/12/deferred-dedup-temp.png"
    await env.BUCKET.put(orphanTempKey, streamPng)
    await env.DB.prepare(
      `UPDATE upload_sessions SET cleanup_object_key = ? WHERE id = ?`
    )
      .bind(orphanTempKey, sessA.uploadId)
      .run()
    await reconcileStaleUploadSessions(env)
    expect(await env.BUCKET.head(orphanTempKey)).toBeNull()
    expect(await env.BUCKET.head(winnerKey)).not.toBeNull()

    // 4. Cron recovery of a stale UPLOADING session whose bytes duplicate an existing ACTIVE asset
    //    must deduplicate atomically, delete the temp R2 object, and emit 0 extra CREATED events
    const staleSess = await mkSession("cron-dup.png")
    await env.BUCKET.put(staleSess.objectKey, streamPng, {
      httpMetadata: { contentType: "image/png" },
      customMetadata: {
        assetId: staleSess.assetId,
        sessionId: staleSess.uploadId,
      },
    })
    const expiredLease = new Date(Date.now() - 60_000).toISOString()
    await env.DB.prepare(
      `UPDATE upload_sessions
       SET status = 'UPLOADING', lease_expires_at = ?
       WHERE id = ?`
    )
      .bind(expiredLease, staleSess.uploadId)
      .run()

    const rec = await reconcileStaleUploadSessions(env)
    expect(rec.recovered).toBe(1)
    expect(await env.BUCKET.head(staleSess.objectKey)).toBeNull()
    expect(await env.BUCKET.head(winnerKey)).not.toBeNull()

    const recoveredSession = await env.DB.prepare(
      `SELECT status, asset_id, deduplicated FROM upload_sessions WHERE id = ?`
    )
      .bind(staleSess.uploadId)
      .first<{ status: string; asset_id: string; deduplicated: number }>()
    expect(recoveredSession).toEqual({
      status: "COMPLETED",
      asset_id: jsonA.data.id,
      deduplicated: 1,
    })

    const streamHash = await sha256HexBytes(streamPng)
    const activeStreamAssets = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM media_objects WHERE gc_state = 'LIVE' AND sha256 = ?`
    )
      .bind(streamHash)
      .first<{ n: number }>()
    expect(activeStreamAssets?.n).toBe(1)
  })

  it("enforces SSRF guards on URL import, handles hotlink 403, and deduplicates imports", async () => {
    const blockedUrls = [
      "http://localhost/a.png",
      "http://127.0.0.1/a.png",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/a.png",
      "http://2130706433/a.png",
      "http://0x7f000001/a.png",
      "https://user:pass@cdn.example.com/a.png",
      "https://cdn.example.com:8443/a.png",
      "https://internal.local/a.png",
      "file:///etc/passwd",
    ]
    for (const bad of blockedUrls) {
      expect(() => assertSafeImportUrl(bad)).toThrow()
    }

    // Blocks redirect to private IP
    const redirectToPrivate = (async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1/secret.png" },
      })) as typeof globalThis.fetch
    await expect(
      importImageFromUrl(env, {
        pool: "default",
        url: "https://cdn.example.com/redirect",
        createdBy: "admin:test@example.com",
        fetch: redirectToPrivate,
      })
    ).rejects.toThrow("IMPORT_URL_BLOCKED")

    // Maps remote 403 to IMPORT_HOTLINK_FORBIDDEN
    const forbiddenFetch = (async () =>
      new Response("Forbidden", { status: 403 })) as typeof globalThis.fetch
    await expect(
      importImageFromUrl(env, {
        pool: "default",
        url: "https://cdn.example.com/hotlink.png",
        createdBy: "admin:test@example.com",
        fetch: forbiddenFetch,
      })
    ).rejects.toThrow("IMPORT_HOTLINK_FORBIDDEN")

    // Rejects HTML page pretending to be image
    const htmlFetch = (async () =>
      new Response("<html><body>not an image</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })) as typeof globalThis.fetch
    await expect(
      importImageFromUrl(env, {
        pool: "default",
        url: "https://cdn.example.com/page.png",
        createdBy: "admin:test@example.com",
        fetch: htmlFetch,
      })
    ).rejects.toThrow("INVALID_MEDIA_SIGNATURE")

    // Maps mid-stream transport error after 200 headers to IMPORT_FETCH_FAILED (502)
    const brokenStreamFetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(VALID_PNG_HEADER.subarray(0, 16))
            controller.error(new Error("connection reset by peer"))
          },
        }),
        { status: 200, headers: { "Content-Type": "image/png" } }
      )) as typeof globalThis.fetch
    await expect(
      importImageFromUrl(env, {
        pool: "default",
        url: "https://cdn.example.com/broken-stream.png",
        createdBy: "admin:test@example.com",
        canReadAllAssets: true,
        fetch: brokenStreamFetch,
      })
    ).rejects.toMatchObject({ code: "IMPORT_FETCH_FAILED", status: 502 })

    // Imports extensionless URL by magic bytes & deduplicates second import
    const pngFetch = (async () =>
      new Response(VALID_PNG_HEADER, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      })) as typeof globalThis.fetch

    const first = await importImageFromUrl(env, {
      pool: "default",
      url: "https://cdn.example.com/media/asset-12345",
      createdBy: "admin:test@example.com",
      canReadAllAssets: true,
      fetch: pngFetch,
    })
    expect(first.deduplicated).toBe(false)
    expect(first.asset.mimeType).toBe("image/png")
    expect(first.asset.originalFilename).toBe("asset-12345.png")
    expect(first.asset.width).toBe(1)
    expect(first.asset.height).toBe(1)

    const second = await importImageFromUrl(env, {
      pool: "default",
      url: "https://cdn.example.com/media/same-bytes",
      createdBy: "admin:test@example.com",
      fetch: pngFetch,
    })
    expect(second.deduplicated).toBe(true)
    expect(second.asset.id).toBe(first.asset.id)
  })

  it("supports format filtering, sorting, and storage stats aggregation", async () => {
    const token = await seedToken("stats-test", [
      "assets:read",
      "assets:upload",
      "assets:trash",
    ])

    const smallPng = new Uint8Array(64)
    smallPng.set(VALID_PNG_HEADER, 0)
    const bigJpeg = makeJpegBytes(512)

    // Upload both via multipart
    const uploadMultipart = async (
      name: string,
      type: string,
      bytes: Uint8Array
    ) => {
      const form = new FormData()
      form.append("file", new File([bytes], name, { type }))
      const res = await SELF.fetch("https://media.test/api/v1/assets", {
        method: "POST",
        headers: { Authorization: `Bearer ${token.secret}` },
        body: form,
      })
      expect(res.status).toBe(201)
      return ((await res.json()) as { data: MediaAssetDto }).data
    }

    const a1 = await uploadMultipart("small.png", "image/png", smallPng)
    const a2 = await uploadMultipart("big.jpg", "image/jpeg", bigJpeg)

    // Filter by mimeType
    const pngOnly = (await (
      await SELF.fetch(
        "https://media.test/api/v1/assets?mimeType=image/png",
        { headers: { Authorization: `Bearer ${token.secret}` } }
      )
    ).json()) as MediaAssetListResponse
    expect(pngOnly.items.map((i) => i.id)).toEqual([a1.id])

    // Sort by size_desc
    const bySizeDesc = (await (
      await SELF.fetch("https://media.test/api/v1/assets?sort=size_desc", {
        headers: { Authorization: `Bearer ${token.secret}` },
      })
    ).json()) as MediaAssetListResponse
    expect(bySizeDesc.items.map((i) => i.id)).toEqual([a2.id, a1.id])

    // Stats endpoint
    const statsJson = (await (
      await SELF.fetch("https://media.test/api/v1/stats", {
        headers: { Authorization: `Bearer ${token.secret}` },
      })
    ).json()) as {
      data: {
        activeCount: number
        activeBytes: number
        trashedCount: number
        byFormat: Array<{ mimeType: string; count: number; sizeBytes: number }>
        largestAssets: MediaAssetDto[]
      }
    }
    expect(statsJson.data.activeCount).toBe(2)
    expect(statsJson.data.activeBytes).toBe(
      smallPng.byteLength + bigJpeg.byteLength
    )
    expect(statsJson.data.trashedCount).toBe(0)
    expect(statsJson.data.largestAssets[0]?.id).toBe(a2.id)
    expect(statsJson.data.byFormat).toHaveLength(2)
  })

  it("isolates pools, deduplicates shared R2 objects via reference counting, resurrects re-uploads, and runs background GC only when ref count hits 0", async () => {
    const picgo = await seedToken(
      "picgo",
      [
        "assets:read",
        "assets:upload",
        "assets:rename",
        "assets:trash",
        "assets:restore",
        "assets:delete",
        "changes:read",
      ],
      { pool: "picgo" }
    )
    const blog = await seedToken("blog", MEDIA_TOKEN_PRESETS.blog, {
      pool: "blog",
    })

    const sharedBytes = makePngBytes(256)
    const sharedHash = await sha256HexBytes(sharedBytes)

    // 1. PicGo uploads image -> stored in R2, refCount = 1 in picgo pool
    const form1 = new FormData()
    form1.set("file", new File([sharedBytes], "picgo-snap.png", { type: "image/png" }))
    const picgoUpload = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${picgo.secret}` },
      body: form1,
    })
    expect(picgoUpload.status).toBe(201)
    const { data: picgoAsset } = (await picgoUpload.json()) as {
      data: MediaAssetDto
    }
    expect(picgoAsset.pool).toBe("picgo")
    expect(picgoAsset.refCount).toBe(1)

    // 2. Pool isolation: blog cannot see, trash, or unlink picgo's asset; changes stream is empty for blog
    expect(
      (
        await SELF.fetch(`https://media.test/api/v1/assets/${picgoAsset.id}`, {
          headers: { Authorization: `Bearer ${blog.secret}` },
        })
      ).status
    ).toBe(404)
    expect(
      (
        await SELF.fetch(
          `https://media.test/api/v1/assets/${picgoAsset.id}/trash`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${blog.secret}` },
          }
        )
      ).status
    ).toBe(404)
    const blogChanges0 = (await (
      await SELF.fetch("https://media.test/api/v1/changes?after=0", {
        headers: { Authorization: `Bearer ${blog.secret}` },
      })
    ).json()) as MediaChangesResponse
    expect(blogChanges0.events).toHaveLength(0)

    // 3. Pre-flight sha256 from blog MUST NOT leak cross-pool existence (returns 201 PENDING)
    const blogSessionRes = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${blog.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "blog-cover.png",
        displayName: "Blog Cover",
        mimeType: "image/png",
        sizeBytes: sharedBytes.byteLength,
        sha256: sharedHash,
      }),
    })
    expect(blogSessionRes.status).toBe(201)
    const { data: blogSess } = (await blogSessionRes.json()) as {
      data: UploadSessionDto
    }
    expect(blogSess.status).toBe("PENDING")

    // PicGo token cannot inspect blog's upload session
    expect(
      (
        await SELF.fetch(blogSess.uploadUrl, {
          headers: { Authorization: `Bearer ${picgo.secret}` },
        })
      ).status
    ).toBe(403)

    // 4. Once blog proves possession via PUT, it deduplicates onto the SAME R2 object with its own metadata & cleans temp key
    const blogPutRes = await SELF.fetch(blogSess.uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${blogSess.uploadToken}`,
        "Content-Type": "image/png",
        "Content-Length": String(sharedBytes.byteLength),
      },
      body: sharedBytes,
    })
    expect(blogPutRes.status).toBe(200)
    const blogPutJson = (await blogPutRes.json()) as {
      data: MediaAssetDto
      deduplicated?: boolean
    }
    expect(blogPutJson.deduplicated).toBe(true)
    expect(blogPutJson.data.id).toBe(picgoAsset.id)
    expect(blogPutJson.data.objectKey).toBe(picgoAsset.objectKey)
    expect(blogPutJson.data.pool).toBe("blog")
    expect(blogPutJson.data.displayName).toBe("Blog Cover")
    expect(blogPutJson.data.refCount).toBe(2)
    expect(await env.BUCKET.head(blogSess.objectKey)).toBeNull()
    expect(await env.BUCKET.head(picgoAsset.objectKey)).not.toBeNull()

    // Renaming in blog does NOT alter picgo's displayName
    const renameBlog = await SELF.fetch(
      `https://media.test/api/v1/assets/${picgoAsset.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ displayName: "Renamed Blog Cover" }),
      }
    )
    expect(renameBlog.status).toBe(200)
    const picgoView = (await (
      await SELF.fetch(`https://media.test/api/v1/assets/${picgoAsset.id}`, {
        headers: { Authorization: `Bearer ${picgo.secret}` },
      })
    ).json()) as { data: MediaAssetDto }
    expect(picgoView.data.displayName).toBe("picgo-snap.png")

    // 5. PicGo trashes & unlinks its ref -> refCount drops to 1, R2 survives GC, blog stays ACTIVE
    await SELF.fetch(`https://media.test/api/v1/assets/${picgoAsset.id}/trash`, {
      method: "POST",
      headers: { Authorization: `Bearer ${picgo.secret}` },
    })
    const unlinkPicgo = await SELF.fetch(
      `https://media.test/api/v1/assets/${picgoAsset.id}/unlink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${picgo.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      }
    )
    expect(unlinkPicgo.status).toBe(200)

    const gcWhileBlogActive = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 24 * 60 * 60_000)
    )
    expect(gcWhileBlogActive.purged).toBe(0)
    expect(await env.BUCKET.head(picgoAsset.objectKey)).not.toBeNull()

    // 6. Resurrection: PicGo re-uploads the same image while blog holds it -> same object_id, version bumps 3 -> 4
    const form2 = new FormData()
    form2.set("file", new File([sharedBytes], "picgo-reupload.png", { type: "image/png" }))
    const picgoReupload = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${picgo.secret}` },
      body: form2,
    })
    expect(picgoReupload.status).toBe(200)
    const { data: resurrected } = (await picgoReupload.json()) as {
      data: MediaAssetDto
    }
    expect(resurrected.id).toBe(picgoAsset.id)
    expect(resurrected.version).toBe(4)
    expect(resurrected.status).toBe("ACTIVE")
    expect(resurrected.refCount).toBe(2)

    // 7. Unlink BOTH pools -> refCount reaches 0 -> GC_ENABLED=false skips, then GC_ENABLED=true purges R2
    await SELF.fetch(`https://media.test/api/v1/assets/${picgoAsset.id}/trash`, {
      method: "POST",
      headers: { Authorization: `Bearer ${picgo.secret}` },
    })
    await SELF.fetch(`https://media.test/api/v1/assets/${picgoAsset.id}/unlink`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${picgo.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedVersion: 5 }),
    })

    await SELF.fetch(`https://media.test/api/v1/assets/${picgoAsset.id}/trash`, {
      method: "POST",
      headers: { Authorization: `Bearer ${blog.secret}` },
    })
    const unlinkBlog = await SELF.fetch(
      `https://media.test/api/v1/assets/${picgoAsset.id}/unlink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 3 }),
      }
    )
    expect(unlinkBlog.status).toBe(200)

    const gcDisabled = await reconcileStaleUploadSessions(
      { ...env, GC_ENABLED: "false" },
      new Date(Date.now() + 24 * 60 * 60_000)
    )
    expect(gcDisabled.purged).toBe(0)
    expect(await env.BUCKET.head(picgoAsset.objectKey)).not.toBeNull()

    const gcEnabled = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 10 * 60_000)
    )
    expect(gcEnabled.purged).toBe(1)
    expect(await env.BUCKET.head(picgoAsset.objectKey)).toBeNull()

    const objState = await env.DB.prepare(
      `SELECT gc_state, purged_at FROM media_objects WHERE id = ?`
    )
      .bind(picgoAsset.id)
      .first<{ gc_state: string; purged_at: string | null }>()
    expect(objState?.gc_state).toBe("PURGED")
    expect(objState?.purged_at).not.toBeNull()
  })

  it("handles re-upload after last unlink, GC fail-closed when active ref exists on PURGE_FAILED, and GC-vs-dedup fallback", async () => {
    const blog = await seedToken("blog", MEDIA_TOKEN_PRESETS.blog, {
      pool: "blog",
    })
    const bytes = makePngBytes(200)
    const hash = await sha256HexBytes(bytes)

    // 1. Upload -> trash -> unlink (now 0 refs, unreferenced_at stamped, waiting for GC)
    const form1 = new FormData()
    form1.set("file", new File([bytes], "first-life.png", { type: "image/png" }))
    const up1 = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${blog.secret}` },
      body: form1,
    })
    expect(up1.status).toBe(201)
    const { data: asset1 } = (await up1.json()) as { data: MediaAssetDto }

    await SELF.fetch(`https://media.test/api/v1/assets/${asset1.id}/trash`, {
      method: "POST",
      headers: { Authorization: `Bearer ${blog.secret}` },
    })
    const compatPurge = await SELF.fetch(
      `https://media.test/api/v1/assets/${asset1.id}/purge`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${blog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      }
    )
    expect(compatPurge.status).toBe(200)
    expect(await compatPurge.json()).toEqual({
      assetId: asset1.id,
      status: "DELETED",
      cachePurged: null,
    })

    // Immediately re-upload identical bytes BEFORE GC runs -> must succeed cleanly with a fresh object
    const form2 = new FormData()
    form2.set("file", new File([bytes], "second-life.png", { type: "image/png" }))
    const up2 = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${blog.secret}` },
      body: form2,
    })
    expect(up2.status).toBe(201)
    const { data: asset2 } = (await up2.json()) as { data: MediaAssetDto }
    expect(asset2.id).not.toBe(asset1.id)
    expect(asset2.objectKey).not.toBe(asset1.objectKey)

    // GC removes ONLY the old unreferenced object; the newly uploaded object remains intact
    const gcRes = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 10 * 60_000)
    )
    expect(gcRes.purged).toBe(1)
    expect(await env.BUCKET.head(asset1.objectKey)).toBeNull()
    expect(await env.BUCKET.head(asset2.objectKey)).not.toBeNull()

    // 2. Fail-closed GC retry: a PURGE_FAILED or expired PURGING object with an ACTIVE ref is NEVER deleted by GC
    const guardedKey = "images/2026/12/guarded-active.png"
    await env.BUCKET.put(guardedKey, bytes)
    const staleIso = new Date(Date.now() - 30 * 60_000).toISOString()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO media_objects (
          id, object_key, public_url, mime_type, size_bytes, gc_state, unreferenced_at, created_at, updated_at
        ) VALUES ('obj-guarded', ?, 'https://pic-staging.moeblue.top/images/2026/12/guarded-active.png', 'image/png', ?, 'PURGE_FAILED', ?, ?, ?)`
      ).bind(guardedKey, bytes.byteLength, staleIso, staleIso, staleIso),
      env.DB.prepare(
        `INSERT INTO pool_assets (
          object_id, pool, display_name, original_filename, search_text,
          status, version, created_by, created_at, updated_at
        ) VALUES ('obj-guarded', 'blog', 'guarded.png', 'guarded.png', 'guarded.png', 'ACTIVE', 1, ?, ?, ?)`
      ).bind(blog.id, staleIso, staleIso),
    ])

    const guardedGc = await reconcileStaleUploadSessions(
      env,
      new Date(Date.now() + 60 * 60_000)
    )
    expect(guardedGc.purged).toBe(0)
    expect(await env.BUCKET.head(guardedKey)).not.toBeNull()

    // 3. Concurrent GC-vs-dedup fallback: if a candidate object is concurrently claimed as PURGING
    //    between dedup lookup and batch commit, commitUploadedAssetAtomically falls back to creating the temp object
    const raceTempKey = "images/2026/12/gc-race-temp.png"
    await env.BUCKET.put(raceTempKey, bytes)
    const nowIso = new Date().toISOString()
    const expIso = new Date(Date.now() + 5 * 60_000).toISOString()
    await env.DB.prepare(
      `INSERT INTO upload_sessions (
        id, token_digest, asset_id, pool, object_key, original_filename,
        display_name, mime_type, expected_size, created_by,
        status, expires_at, created_at, updated_at
      ) VALUES ('sess-gc-race', 'd-gcr', 'asset-gc-race', 'picgo', ?, 'race.png', 'race.png', 'image/png', ?, 'tok-p', 'UPLOADING', ?, ?, ?)`
    )
      .bind(raceTempKey, bytes.byteLength, expIso, nowIso, nowIso)
      .run()

    // Intercept the first batch call after candidate lookup to simulate GC claiming asset2 as PURGING
    let racedOnce = false
    const origBatch = env.DB.batch.bind(env.DB)
    const racingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!racedOnce) {
              racedOnce = true
              await target
                .prepare(
                  `UPDATE media_objects SET gc_state = 'PURGING' WHERE id = ?`
                )
                .bind(asset2.id)
                .run()
            }
            return origBatch(stmts)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as D1Database

    const commitRes = await commitUploadedAssetAtomically(
      { ...env, DB: racingDb },
      {
        sessionId: "sess-gc-race",
        pool: "picgo",
        tempObjectKey: raceTempKey,
        asset: {
          id: "asset-gc-race",
          pool: "picgo",
          displayName: "race.png",
          objectKey: raceTempKey,
          publicUrl: `https://pic-staging.moeblue.top/${raceTempKey}`,
          originalFilename: "race.png",
          mimeType: "image/png",
          sizeBytes: bytes.byteLength,
          sha256: hash,
          etag: "etag-race",
          status: "ACTIVE",
          version: 1,
          createdBy: "tok-p",
          createdAt: nowIso,
          updatedAt: nowIso,
          trashedAt: null,
          deletedAt: null,
        },
        sha256: hash,
        searchText: "race.png",
        completedAt: nowIso,
      }
    )
    expect(commitRes.outcome).toBe("created")
    expect(commitRes.outcome === "created" && commitRes.asset.id).toBe(
      "asset-gc-race"
    )
    expect(await env.BUCKET.head(raceTempKey)).not.toBeNull()
  })
})

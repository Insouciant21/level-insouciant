import { applyD1Migrations, SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  MEDIA_TOKEN_PRESETS,
  type CreateMediaTokenResponse,
  type MediaAssetDto,
  type MediaAssetListResponse,
  type MediaBatchUnlinkResult,
  type MediaGcRunResult,
  type MediaGcStatus,
  type MediaPoolDto,
  type MediaStorageStats,
  type MediaTokenDto,
} from "@level-insouciant/media-client"

import {
  createStaticIdentityProvider,
  verifyAccessJwtWithKeys,
  type AccessJwk,
} from "../src/worker/access"
import { createMediaApp } from "../src/worker/app"
import devWorker from "../src/worker/dev-index"
import { generateToken, sha256Hex } from "../src/worker/crypto"

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
])

function toBase64Url(bytes: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!)
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function signTestJwt(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>
): Promise<string> {
  const headerB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))
  )
  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payload))
  )
  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, data)
  )
  return `${headerB64}.${payloadB64}.${toBase64Url(sig)}`
}

async function seedToken(
  name: string,
  scopes: readonly string[],
  pool = "default"
) {
  const id = crypto.randomUUID()
  const { secret, displayPrefix } = generateToken("im")
  const digest = await sha256Hex(secret)
  await env.DB.prepare(
    `INSERT INTO api_tokens (id, name, prefix, digest, pool, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      name,
      displayPrefix,
      digest,
      pool,
      scopes.join(","),
      new Date().toISOString()
    )
    .run()
  return { id, secret }
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

  beforeEach(async () => {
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
})

describe("Cloudflare Access JWT verification", () => {
  it("accepts valid RS256 Access JWT and rejects expired, wrong-aud, wrong-email, and tampered tokens", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    )) as CryptoKeyPair

    const publicJwk = (await crypto.subtle.exportKey(
      "jwk",
      keyPair.publicKey
    )) as AccessJwk
    publicJwk.kid = "kid-1"

    const now = Math.floor(Date.now() / 1000)
    const allowedEmails = new Set(["insouciant21@outlook.com"])
    const teamDomain = "insouciant21.cloudflareaccess.com"
    const expectedAud = "aud-media-prod"

    const validJwt = await signTestJwt(keyPair.privateKey, "kid-1", {
      iss: `https://${teamDomain}`,
      aud: [expectedAud],
      exp: now + 300,
      nbf: now - 10,
      email: "Insouciant21@outlook.com",
      sub: "user-1",
    })

    const verified = await verifyAccessJwtWithKeys({
      token: validJwt,
      keys: [publicJwk],
      teamDomain,
      expectedAud,
      allowedEmails,
      nowSeconds: now,
    })
    expect(verified).toEqual({
      email: "insouciant21@outlook.com",
      sub: "user-1",
    })

    // Wrong audience
    const wrongAudJwt = await signTestJwt(keyPair.privateKey, "kid-1", {
      iss: `https://${teamDomain}`,
      aud: ["other-aud"],
      exp: now + 300,
      email: "insouciant21@outlook.com",
    })
    expect(
      await verifyAccessJwtWithKeys({
        token: wrongAudJwt,
        keys: [publicJwk],
        teamDomain,
        expectedAud,
        allowedEmails,
        nowSeconds: now,
      })
    ).toBeNull()

    // Expired token
    const expiredJwt = await signTestJwt(keyPair.privateKey, "kid-1", {
      iss: `https://${teamDomain}`,
      aud: [expectedAud],
      exp: now - 120,
      email: "insouciant21@outlook.com",
    })
    expect(
      await verifyAccessJwtWithKeys({
        token: expiredJwt,
        keys: [publicJwk],
        teamDomain,
        expectedAud,
        allowedEmails,
        nowSeconds: now,
      })
    ).toBeNull()

    // Non-allowlisted email
    const outsiderJwt = await signTestJwt(keyPair.privateKey, "kid-1", {
      iss: `https://${teamDomain}`,
      aud: [expectedAud],
      exp: now + 300,
      email: "stranger@example.com",
    })
    expect(
      await verifyAccessJwtWithKeys({
        token: outsiderJwt,
        keys: [publicJwk],
        teamDomain,
        expectedAud,
        allowedEmails,
        nowSeconds: now,
      })
    ).toBeNull()

    // Tampered signature
    const tampered = `${validJwt.slice(0, -4)}AAAA`
    expect(
      await verifyAccessJwtWithKeys({
        token: tampered,
        keys: [publicJwk],
        teamDomain,
        expectedAud,
        allowedEmails,
        nowSeconds: now,
      })
    ).toBeNull()
  })
})

describe("Admin API, Dynamic Pools & Token Lifecycle", () => {
  it("enforces auth/CSRF, manages dynamic pools, blocks admin writes on external pools, and supports global deduplicated views", async () => {
    expect(
      (await SELF.fetch("https://media.test/admin-api/me")).status
    ).toBe(401)

    const adminApp = createMediaApp({
      adminIdentityProvider: createStaticIdentityProvider({
        email: "insouciant21@outlook.com",
      }),
    })

    const meRes = await adminApp.fetch(
      new Request("https://media.test/admin-api/me"),
      env
    )
    expect(meRes.status).toBe(200)
    const meJson = (await meRes.json()) as {
      email: string
      gcEnabled: boolean
      pools: MediaPoolDto[]
      purgePolicy?: unknown
    }
    expect(meJson.email).toBe("insouciant21@outlook.com")
    expect(meJson.gcEnabled).toBe(true)
    expect("purgePolicy" in meJson).toBe(false)
    expect(meJson.pools.map((p) => [p.name, p.managedBy])).toEqual([
      ["default", "admin"],
      ["blog", "external"],
      ["picgo", "admin"],
    ])

    // Cross-origin or missing-Origin mutating requests are rejected (CSRF protection)
    const crossOriginCreate = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://blog.moeblue.top",
        },
        body: JSON.stringify({
          name: "evil",
          pool: "picgo",
          scopes: MEDIA_TOKEN_PRESETS.picgo,
        }),
      }),
      env
    )
    expect(crossOriginCreate.status).toBe(403)

    const missingOriginRevoke = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens/t1/revoke", {
        method: "POST",
      }),
      env
    )
    expect(missingOriginRevoke.status).toBe(403)

    // Dynamic pool CRUD: create -> update -> reject delete while in use -> delete when empty
    const createPoolRes = await adminApp.fetch(
      new Request("https://media.test/admin-api/pools", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          name: "wiki",
          displayName: "知识库",
          managedBy: "admin",
        }),
      }),
      env
    )
    expect(createPoolRes.status).toBe(201)
    expect(((await createPoolRes.json()) as { data: MediaPoolDto }).data).toMatchObject({
      name: "wiki",
      displayName: "知识库",
      managedBy: "admin",
    })

    const dupPool = await adminApp.fetch(
      new Request("https://media.test/admin-api/pools", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          name: "wiki",
          displayName: "Dup",
        }),
      }),
      env
    )
    expect(dupPool.status).toBe(409)

    const updatePoolRes = await adminApp.fetch(
      new Request("https://media.test/admin-api/pools/wiki", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({ displayName: "Wiki Docs" }),
      }),
      env
    )
    expect(updatePoolRes.status).toBe(200)
    expect(((await updatePoolRes.json()) as { data: MediaPoolDto }).data.displayName).toBe(
      "Wiki Docs"
    )

    // Reserved pool name "all" rejected with 400
    expect(
      (
        await adminApp.fetch(
          new Request("https://media.test/admin-api/pools", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://media.test",
            },
            body: JSON.stringify({ name: "all", displayName: "Reserved" }),
          }),
          env
        )
      ).status
    ).toBe(400)

    // Cannot delete built-in default pool or mark it external
    expect(
      (
        await adminApp.fetch(
          new Request("https://media.test/admin-api/pools/default", {
            method: "DELETE",
            headers: { Origin: "https://media.test" },
          }),
          env
        )
      ).status
    ).toBe(400)

    // Create pool-bound tokens (including blog pool token with assets:delete directly from admin API)
    const createBlogTok = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          name: "blog-prod",
          pool: "blog",
          scopes: MEDIA_TOKEN_PRESETS.blog,
        }),
      }),
      env
    )
    expect(createBlogTok.status).toBe(201)
    const blogTok = (await createBlogTok.json()) as CreateMediaTokenResponse
    expect(blogTok.token.pool).toBe("blog")
    expect(blogTok.token.scopes).toContain("assets:delete")

    const createWikiTok = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          name: "wiki-bot",
          pool: "wiki",
          scopes: ["assets:upload", "assets:read", "assets:trash", "assets:delete"],
          expiresInDays: 30,
        }),
      }),
      env
    )
    expect(createWikiTok.status).toBe(201)
    const wikiTok = (await createWikiTok.json()) as CreateMediaTokenResponse
    expect(wikiTok.secret).toMatch(/^im_/)

    // Pool filter on /admin-api/tokens
    const filteredTokens = (await (
      await adminApp.fetch(
        new Request("https://media.test/admin-api/tokens?pool=wiki"),
        env
      )
    ).json()) as { items: MediaTokenDto[] }
    expect(filteredTokens.items.map((t) => t.id)).toEqual([wikiTok.token.id])
    expect("digest" in (filteredTokens.items[0] as Record<string, unknown>)).toBe(false)

    // Cannot delete wiki pool while active token exists -> 409
    expect(
      (
        await adminApp.fetch(
          new Request("https://media.test/admin-api/pools/wiki", {
            method: "DELETE",
            headers: { Origin: "https://media.test" },
          }),
          env
        )
      ).status
    ).toBe(409)

    // Upload the SAME image into both `blog` (external) and `wiki` (admin)
    const formBlog = new FormData()
    formBlog.set("file", new File([VALID_PNG_BYTES], "blog-hero.png", { type: "image/png" }))
    const blogUp = await adminApp.fetch(
      new Request("https://media.test/api/v1/assets", {
        method: "POST",
        headers: { Authorization: `Bearer ${blogTok.secret}` },
        body: formBlog,
      }),
      env
    )
    expect(blogUp.status).toBe(201)
    const { data: sharedAsset } = (await blogUp.json()) as {
      data: MediaAssetDto
    }

    const formWiki = new FormData()
    formWiki.set("file", new File([VALID_PNG_BYTES], "wiki-hero.png", { type: "image/png" }))
    const wikiUp = await adminApp.fetch(
      new Request("https://media.test/api/v1/assets", {
        method: "POST",
        headers: { Authorization: `Bearer ${wikiTok.secret}` },
        body: formWiki,
      }),
      env
    )
    expect(wikiUp.status).toBe(200)

    // Global "All Objects" admin view deduplicates shared R2 object into 1 row with both poolRefs
    const globalList = (await (
      await adminApp.fetch(
        new Request("https://media.test/admin-api/assets"),
        env
      )
    ).json()) as MediaAssetListResponse
    expect(globalList.total).toBe(1)
    expect(globalList.items[0]?.id).toBe(sharedAsset.id)
    expect(globalList.items[0]?.refCount).toBe(2)
    expect(
      globalList.items[0]?.poolRefs?.map((r) => [r.pool, r.poolManagedBy])
    ).toEqual([
      ["blog", "external"],
      ["wiki", "admin"],
    ])

    // Global stats counts 1 physical R2 object (no double counting) + per-pool breakdown
    const statsRes = (await (
      await adminApp.fetch(
        new Request("https://media.test/admin-api/stats"),
        env
      )
    ).json()) as { data: MediaStorageStats }
    expect(statsRes.data.activeCount).toBe(1)
    expect(statsRes.data.activeBytes).toBe(VALID_PNG_BYTES.byteLength)
    const byPoolMap = new Map(
      (statsRes.data.byPool ?? []).map((p) => [p.pool, p.activeCount])
    )
    expect(byPoolMap.get("blog")).toBe(1)
    expect(byPoolMap.get("wiki")).toBe(1)

    // External pool (`blog`) is strictly read-only in Admin API (upload, rename, trash, restore, unlink all 403)
    const blogAdminUpload = await adminApp.fetch(
      new Request("https://media.test/admin-api/uploads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          pool: "blog",
          filename: "blocked.png",
          mimeType: "image/png",
          sizeBytes: 33,
        }),
      }),
      env
    )
    expect(blogAdminUpload.status).toBe(403)
    expect(await blogAdminUpload.json()).toEqual({
      error: "MEDIA_POOL_EXTERNALLY_MANAGED",
    })

    const blogAdminTrash = await adminApp.fetch(
      new Request(
        `https://media.test/admin-api/pools/blog/assets/${sharedAsset.id}/trash`,
        {
          method: "POST",
          headers: { Origin: "https://media.test" },
        }
      ),
      env
    )
    expect(blogAdminTrash.status).toBe(403)
    expect(await blogAdminTrash.json()).toEqual({
      error: "MEDIA_POOL_EXTERNALLY_MANAGED",
    })

    // External pool (`blog`) unlink and batch routes are strictly blocked with 403
    const blogAdminUnlink = await adminApp.fetch(
      new Request(
        `https://media.test/admin-api/pools/blog/assets/${sharedAsset.id}/unlink`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://media.test",
          },
          body: JSON.stringify({ expectedVersion: 1 }),
        }
      ),
      env
    )
    expect(blogAdminUnlink.status).toBe(403)
    expect(await blogAdminUnlink.json()).toEqual({
      error: "MEDIA_POOL_EXTERNALLY_MANAGED",
    })

    const blogAdminBatchTrash = await adminApp.fetch(
      new Request("https://media.test/admin-api/pools/blog/assets/batch-trash", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({ ids: [sharedAsset.id] }),
      }),
      env
    )
    expect(blogAdminBatchTrash.status).toBe(403)
    expect(await blogAdminBatchTrash.json()).toEqual({
      error: "MEDIA_POOL_EXTERNALLY_MANAGED",
    })

    // Deprecated transitional legacy /admin-api/assets/:id/purge route is removed (404)
    const legacyPurgeRes = await adminApp.fetch(
      new Request(
        `https://media.test/admin-api/assets/${sharedAsset.id}/purge`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://media.test",
          },
          body: JSON.stringify({ expectedVersion: 1 }),
        }
      ),
      env
    )
    expect(legacyPurgeRes.status).toBe(404)

    // Admin-managed pool (`wiki`) supports batch trash/restore and explicit unlink without touching `blog`
    const wikiBatchTrash = await adminApp.fetch(
      new Request("https://media.test/admin-api/pools/wiki/assets/batch-trash", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({ ids: [sharedAsset.id] }),
      }),
      env
    )
    expect(wikiBatchTrash.status).toBe(200)
    expect(
      ((await wikiBatchTrash.json()) as { succeeded: MediaAssetDto[] }).succeeded
    ).toHaveLength(1)

    const wikiBatchRestore = await adminApp.fetch(
      new Request(
        "https://media.test/admin-api/pools/wiki/assets/batch-restore",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://media.test",
          },
          body: JSON.stringify({ ids: [sharedAsset.id] }),
        }
      ),
      env
    )
    expect(wikiBatchRestore.status).toBe(200)
    expect(
      ((await wikiBatchRestore.json()) as { succeeded: MediaAssetDto[] })
        .succeeded
    ).toHaveLength(1)

    const wikiAdminTrash = await adminApp.fetch(
      new Request(
        `https://media.test/admin-api/pools/wiki/assets/${sharedAsset.id}/trash`,
        {
          method: "POST",
          headers: { Origin: "https://media.test" },
        }
      ),
      env
    )
    expect(wikiAdminTrash.status).toBe(200)

    const wikiAdminUnlink = await adminApp.fetch(
      new Request(
        `https://media.test/admin-api/pools/wiki/assets/${sharedAsset.id}/unlink`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://media.test",
          },
          body: JSON.stringify({ expectedVersion: 4 }),
        }
      ),
      env
    )
    expect(wikiAdminUnlink.status).toBe(200)

    // Revoke wiki token -> now wiki pool has 0 active/trashed refs & 0 active tokens -> delete succeeds!
    const revokeRes = await adminApp.fetch(
      new Request(
        `https://media.test/admin-api/tokens/${wikiTok.token.id}/revoke`,
        {
          method: "POST",
          headers: { Origin: "https://media.test" },
        }
      ),
      env
    )
    expect(revokeRes.status).toBe(200)

    const afterRevoke = await SELF.fetch("https://media.test/api/v1/assets", {
      headers: { Authorization: `Bearer ${wikiTok.secret}` },
    })
    expect(afterRevoke.status).toBe(401)

    const deleteWikiPool = await adminApp.fetch(
      new Request("https://media.test/admin-api/pools/wiki", {
        method: "DELETE",
        headers: { Origin: "https://media.test" },
      }),
      env
    )
    expect(deleteWikiPool.status).toBe(200)

    // Blog pool ref is completely intact after wiki pool removal
    const objDetails = (await (
      await adminApp.fetch(
        new Request(
          `https://media.test/admin-api/objects/${sharedAsset.id}`
        ),
        env
      )
    ).json()) as { data: MediaAssetDto }
    expect(objDetails.data.refCount).toBe(1)
    expect(objDetails.data.poolRefs?.map((r) => r.pool)).toEqual(["blog"])

    // Dev entry /local-r2/* serves uploaded object bytes & blocks traversal
    await env.BUCKET.put("images/2026/12/dev.png", VALID_PNG_BYTES, {
      httpMetadata: { contentType: "image/png" },
    })
    const localObj = await devWorker.fetch(
      new Request("http://127.0.0.1:8787/local-r2/images/2026/12/dev.png"),
      env
    )
    expect(localObj.status).toBe(200)
    expect(localObj.headers.get("Content-Type")).toBe("image/png")
    expect(new Uint8Array(await localObj.arrayBuffer())).toEqual(VALID_PNG_BYTES)

    const traversal = await devWorker.fetch(
      new Request("http://127.0.0.1:8787/local-r2/images/../secret.txt"),
      env
    )
    expect(traversal.status).toBe(404)

    // Vite dev proxy origin (5173) allowed ONLY on devWorker, rejected on prod adminApp
    const devProxyPost = await devWorker.fetch(
      new Request("http://127.0.0.1:8787/admin-api/uploads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:5173",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          filename: "dev.png",
          mimeType: "image/png",
          sizeBytes: 33,
        }),
      }),
      env
    )
    expect(devProxyPost.status).toBe(201)

    const prodRejectsDevOrigin = await adminApp.fetch(
      new Request("https://media.test/admin-api/uploads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:5173",
        },
        body: JSON.stringify({
          filename: "dev.png",
          mimeType: "image/png",
          sizeBytes: 33,
        }),
      }),
      env
    )
    expect(prodRejectsDevOrigin.status).toBe(403)
  })
})

describe("MCP Streamable HTTP endpoint", () => {
  it("enforces method 405, bearer auth, scope checks, inline small upload, and upload sessions", async () => {
    const getRes = await SELF.fetch("https://media.test/mcp")
    expect(getRes.status).toBe(405)
    expect(getRes.headers.get("Allow")).toBe("POST")

    const slashRes = await SELF.fetch("https://media.test/mcp/")
    expect(slashRes.status).toBe(405)

    const unknownMcpSub = await SELF.fetch("https://media.test/mcp/unknown")
    expect(unknownMcpSub.status).toBe(404)
    expect(unknownMcpSub.headers.get("Content-Type")).toContain("application/json")

    const unauth = await SELF.fetch("https://media.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    })
    expect(unauth.status).toBe(401)

    const agent = await seedToken("agent", MEDIA_TOKEN_PRESETS.agent)
    const picgo = await seedToken("picgo", MEDIA_TOKEN_PRESETS.picgo)
    const delegateOnly = await seedToken("delegate-only", ["uploads:delegate"])

    // Disallowed Origin -> 403, unsupported MCP-Protocol-Version -> 400
    const badOrigin = await SELF.fetch("https://media.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agent.secret}`,
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
    expect(badOrigin.status).toBe(403)

    const badProtocol = await SELF.fetch("https://media.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agent.secret}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "1999-01-01",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
    expect(badProtocol.status).toBe(400)

    // Invalid JSON-RPC IDs (null, float, object) rejected before executing tools
    for (const badId of [null, 1.5, { a: 1 }]) {
      const badIdRes = await SELF.fetch("https://media.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agent.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: badId,
          method: "tools/call",
          params: {
            name: "create_upload",
            arguments: {
              filename: "bad.png",
              mimeType: "image/png",
              sizeBytes: 100,
            },
          },
        }),
      })
      expect(badIdRes.status).toBe(400)
    }
    const createdSessions = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM upload_sessions`
    ).first<{ n: number }>()
    expect(createdSessions?.n).toBe(0)

    // Invalid tool argument field types rejected with -32602 BEFORE writing to D1
    const badArgType = await SELF.fetch("https://media.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agent.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "create_upload",
          arguments: {
            filename: "ok.png",
            mimeType: "image/png",
            sizeBytes: 100,
            idempotencyKey: { bad: true },
          },
        },
      }),
    })
    expect(badArgType.status).toBe(400)
    const badArgJson = (await badArgType.json()) as {
      error: { code: number }
    }
    expect(badArgJson.error.code).toBe(-32602)
    const afterBadArgs = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM upload_sessions`
    ).first<{ n: number }>()
    expect(afterBadArgs?.n).toBe(0)

    // Upload session read isolation: creator with assets:upload CAN read own session,
    // while another uploads:delegate-only token gets 403 FORBIDDEN!
    const picgoCreate = await SELF.fetch("https://media.test/api/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${picgo.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "mine.png",
        mimeType: "image/png",
        sizeBytes: 128,
      }),
    })
    const { data: picgoSess } = (await picgoCreate.json()) as {
      data: { uploadId: string; uploadUrl: string }
    }
    expect(
      (
        await SELF.fetch(picgoSess.uploadUrl, {
          headers: { Authorization: `Bearer ${picgo.secret}` },
        })
      ).status
    ).toBe(200)
    expect(
      (
        await SELF.fetch(picgoSess.uploadUrl, {
          headers: { Authorization: `Bearer ${delegateOnly.secret}` },
        })
      ).status
    ).toBe(403)
    const mcpCrossRead = await SELF.fetch("https://media.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${delegateOnly.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "get_upload_status",
          arguments: { uploadId: picgoSess.uploadId },
        },
      }),
    })
    const mcpCrossJson = (await mcpCrossRead.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(mcpCrossJson.result.isError).toBe(true)
    expect(mcpCrossJson.result.content[0]?.text).toBe("FORBIDDEN")

    const mcpCall = async (token: string, body: Record<string, unknown>) =>
      SELF.fetch("https://media.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      })

    // Initialize + tools/list
    const initRes = await mcpCall(agent.secret, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    })
    expect(initRes.status).toBe(200)
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } }
    }
    expect(initJson.result.protocolVersion).toBe("2025-11-25")

    const toolsRes = await mcpCall(agent.secret, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })
    const toolsJson = (await toolsRes.json()) as {
      result: { tools: Array<{ name: string }> }
    }
    expect(toolsJson.result.tools.map((t) => t.name)).toContain(
      "upload_small_image"
    )
    expect(toolsJson.result.tools.map((t) => t.name)).toContain(
      "import_image_from_url"
    )

    // Inline small image upload
    let bin = ""
    for (let i = 0; i < VALID_PNG_BYTES.length; i += 1) {
      bin += String.fromCharCode(VALID_PNG_BYTES[i]!)
    }
    const uploadRes = await mcpCall(agent.secret, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "upload_small_image",
        arguments: {
          filename: "dot.png",
          mimeType: "image/png",
          base64: btoa(bin),
        },
      },
    })
    const uploadJson = (await uploadRes.json()) as {
      result: { structuredContent: MediaAssetDto & { markdown: string } }
    }
    expect(uploadJson.result.structuredContent.publicUrl).toContain(
      "https://pic-staging.moeblue.top/images/"
    )
    expect(uploadJson.result.structuredContent.markdown).toMatch(/^!\[dot\.png\]\(/)

    // Upload-only token cannot call list_assets via MCP
    const forbiddenRes = await mcpCall(picgo.secret, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "list_assets", arguments: {} },
    })
    const forbiddenJson = (await forbiddenRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(forbiddenJson.result.isError).toBe(true)
    expect(forbiddenJson.result.content[0]?.text).toBe("FORBIDDEN")
  })

  it("supports admin batch-unlink, GC status/manual run, and cross-pool object attach", async () => {
    const app = createMediaApp({
      adminIdentityProvider: createStaticIdentityProvider({
        email: "admin@example.com",
      }),
    })
    const origin = "https://media.moeblue.top"
    const csrfHeaders = {
      Origin: origin,
      "Content-Type": "application/json",
    }

    // Upload two distinct images into default pool (pad 2nd with a trailing comment byte)
    const uploadImage = async (
      pool: string,
      filename: string,
      extraByte: number
    ): Promise<MediaAssetDto> => {
      const bytes = new Uint8Array(VALID_PNG_BYTES.length + 1)
      bytes.set(VALID_PNG_BYTES, 0)
      bytes[VALID_PNG_BYTES.length] = extraByte

      const createRes = await app.fetch(
        new Request(`${origin}/admin-api/uploads`, {
          method: "POST",
          headers: csrfHeaders,
          body: JSON.stringify({
            pool,
            filename,
            mimeType: "image/png",
            sizeBytes: bytes.byteLength,
          }),
        }),
        env
      )
      expect(createRes.status).toBe(201)
      const { data: session } = (await createRes.json()) as {
        data: { uploadUrl: string; uploadToken: string }
      }
      const putRes = await app.fetch(
        new Request(session.uploadUrl, {
          method: "PUT",
          headers: {
            "X-Upload-Token": session.uploadToken,
            "Content-Type": "image/png",
            "Content-Length": String(bytes.byteLength),
          },
          body: bytes,
        }),
        env
      )
      expect(putRes.status).toBe(201)
      const putJson = (await putRes.json()) as { data: MediaAssetDto }
      return putJson.data
    }

    const imgA = await uploadImage("default", "batch-a.png", 0x01)
    const imgB = await uploadImage("default", "batch-b.png", 0x02)

    // Cross-pool attach: attach imgA to picgo pool without re-uploading
    const attachRes = await app.fetch(
      new Request(`${origin}/admin-api/objects/${imgA.id}/attach`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({ pool: "picgo", displayName: "Cross Pool A" }),
      }),
      env
    )
    expect(attachRes.status).toBe(201)
    const attachJson = (await attachRes.json()) as {
      data: MediaAssetDto
      alreadyAttached: boolean
    }
    expect(attachJson.alreadyAttached).toBe(false)
    expect(attachJson.data.pool).toBe("picgo")
    expect(attachJson.data.displayName).toBe("Cross Pool A")
    expect(attachJson.data.refCount).toBe(2)

    // Repeat attach is idempotent (200, alreadyAttached: true)
    const repeatAttachRes = await app.fetch(
      new Request(`${origin}/admin-api/objects/${imgA.id}/attach`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({ pool: "picgo" }),
      }),
      env
    )
    expect(repeatAttachRes.status).toBe(200)
    const repeatAttachJson = (await repeatAttachRes.json()) as {
      alreadyAttached: boolean
    }
    expect(repeatAttachJson.alreadyAttached).toBe(true)

    // Attaching into an externally-managed pool (blog) is forbidden (403)
    const externalAttachRes = await app.fetch(
      new Request(`${origin}/admin-api/objects/${imgA.id}/attach`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({ pool: "blog" }),
      }),
      env
    )
    expect(externalAttachRes.status).toBe(403)

    // Trash imgA in default (leaving imgB active) to test mixed batch-unlink results
    const trashRes = await app.fetch(
      new Request(`${origin}/admin-api/pools/default/assets/${imgA.id}/trash`, {
        method: "POST",
        headers: csrfHeaders,
      }),
      env
    )
    expect(trashRes.status).toBe(200)
    const trashedA = ((await trashRes.json()) as { data: MediaAssetDto }).data

    // batch-unlink rejects external blog pool
    const extBatchRes = await app.fetch(
      new Request(`${origin}/admin-api/pools/blog/assets/batch-unlink`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({
          items: [{ id: imgA.id, expectedVersion: trashedA.version }],
        }),
      }),
      env
    )
    expect(extBatchRes.status).toBe(403)

    // batch-unlink rejects duplicate IDs
    const dupBatchRes = await app.fetch(
      new Request(`${origin}/admin-api/pools/default/assets/batch-unlink`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({
          items: [
            { id: imgA.id, expectedVersion: trashedA.version },
            { id: imgA.id, expectedVersion: trashedA.version },
          ],
        }),
      }),
      env
    )
    expect(dupBatchRes.status).toBe(400)

    // Mixed batch-unlink: trashedA succeeds, active imgB fails with MEDIA_ASSET_NOT_AVAILABLE
    const batchUnlinkRes = await app.fetch(
      new Request(`${origin}/admin-api/pools/default/assets/batch-unlink`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({
          items: [
            { id: imgA.id, expectedVersion: trashedA.version },
            { id: imgB.id, expectedVersion: imgB.version },
          ],
        }),
      }),
      env
    )
    expect(batchUnlinkRes.status).toBe(200)
    const batchUnlinkJson = (await batchUnlinkRes.json()) as MediaBatchUnlinkResult
    expect(batchUnlinkJson.succeeded).toHaveLength(1)
    expect(batchUnlinkJson.succeeded[0]?.assetId).toBe(imgA.id)
    expect(batchUnlinkJson.failed).toEqual([
      { id: imgB.id, error: "MEDIA_ASSET_NOT_AVAILABLE" },
    ])

    // Trash + unlink imgB so its refCount drops to 0 and enters GC queue
    const trashB = await app.fetch(
      new Request(`${origin}/admin-api/pools/default/assets/${imgB.id}/trash`, {
        method: "POST",
        headers: csrfHeaders,
      }),
      env
    )
    const trashedB = ((await trashB.json()) as { data: MediaAssetDto }).data
    const unlinkB = await app.fetch(
      new Request(`${origin}/admin-api/pools/default/assets/batch-unlink`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({
          items: [{ id: imgB.id, expectedVersion: trashedB.version }],
        }),
      }),
      env
    )
    expect(unlinkB.status).toBe(200)

    // Seed a queued CDN purge entry and verify GET /admin-api/gc/status
    await env.DB.prepare(
      `INSERT INTO cdn_purge_queue (url, attempts, next_retry_at, created_at, updated_at)
       VALUES (?, 2, ?, ?, ?)`
    )
      .bind(
        "https://pic-staging.moeblue.top/images/stale.png",
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString(),
        new Date().toISOString()
      )
      .run()

    const statusRes = await app.fetch(
      new Request(`${origin}/admin-api/gc/status`, { method: "GET" }),
      env
    )
    expect(statusRes.status).toBe(200)
    const { data: gcStatus } = (await statusRes.json()) as {
      data: MediaGcStatus
    }
    expect(gcStatus.pendingCount).toBe(1)
    expect(gcStatus.objects[0]?.id).toBe(imgB.id)
    expect(gcStatus.objects[0]?.eligibleAt).not.toBeNull()
    expect(gcStatus.cdnPurgeQueueCount).toBe(1)
    expect(gcStatus.cdnPurgeQueue[0]?.attempts).toBe(2)

    // Backdate unreferenced_at past grace window and trigger POST /admin-api/gc/run
    const pastIso = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    await env.DB.prepare(
      `UPDATE media_objects SET unreferenced_at = ? WHERE id = ?`
    )
      .bind(pastIso, imgB.id)
      .run()

    const runRes = await app.fetch(
      new Request(`${origin}/admin-api/gc/run`, {
        method: "POST",
        headers: { Origin: origin },
      }),
      env
    )
    expect(runRes.status).toBe(200)
    const { data: gcRun } = (await runRes.json()) as {
      data: MediaGcRunResult
    }
    expect(gcRun.purged).toBe(1)
    expect(gcRun.status.pendingCount).toBe(0)

    // Re-attaching a PURGED object must return 404 MEDIA_ASSET_NOT_FOUND
    const purgedAttachRes = await app.fetch(
      new Request(`${origin}/admin-api/objects/${imgB.id}/attach`, {
        method: "POST",
        headers: csrfHeaders,
        body: JSON.stringify({ pool: "default" }),
      }),
      env
    )
    expect(purgedAttachRes.status).toBe(404)
  })
})

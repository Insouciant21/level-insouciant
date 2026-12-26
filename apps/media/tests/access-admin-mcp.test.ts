import { applyD1Migrations, SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  MEDIA_TOKEN_PRESETS,
  type CreateMediaTokenResponse,
  type MediaAssetDto,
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

async function seedToken(name: string, scopes: readonly string[]) {
  const id = crypto.randomUUID()
  const { secret, displayPrefix } = generateToken("im")
  const digest = await sha256Hex(secret)
  await env.DB.prepare(
    `INSERT INTO api_tokens (id, name, prefix, digest, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      name,
      displayPrefix,
      digest,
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
    env.DB.prepare("DELETE FROM asset_events"),
    env.DB.prepare("DELETE FROM upload_sessions"),
    env.DB.prepare("DELETE FROM assets"),
    env.DB.prepare("DELETE FROM api_tokens"),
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

describe("Admin API & Token Lifecycle", () => {
  it("blocks unauthenticated admin requests and lets authenticated admin manage tokens and protected purge", async () => {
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
      { ...env, PURGE_POLICY: "protected" }
    )
    expect(meRes.status).toBe(200)
    expect(await meRes.json()).toMatchObject({
      email: "insouciant21@outlook.com",
      purgePolicy: "protected",
    })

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

    // Protected mode blocks minting assets:purge via Admin UI
    const protectedMintPurge = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          name: "try-purge",
          scopes: ["assets:purge"],
        }),
      }),
      { ...env, PURGE_POLICY: "protected" }
    )
    expect(protectedMintPurge.status).toBe(403)
    expect(await protectedMintPurge.json()).toEqual({
      error: "MEDIA_PURGE_FORBIDDEN",
    })

    // Protected mode blocks non-whitelisted token from calling REST purge, allows configured blog token
    const untrustedPurger = await seedToken("untrusted", ["assets:purge"])
    const trustedBlog = await seedToken("trusted-blog", MEDIA_TOKEN_PRESETS.blog)
    const nowIso = new Date().toISOString()
    await env.DB.prepare(
      `INSERT INTO assets (
        id, display_name, object_key, public_url, original_filename,
        mime_type, size_bytes, status, version, search_text, created_at, updated_at, trashed_at
      ) VALUES ('asset-prot', 'p.png', 'images/2026/12/p.png', 'https://pic-staging.moeblue.top/images/2026/12/p.png', 'p.png', 'image/png', 33, 'TRASHED', 2, 'p.png', ?, ?, ?)`
    )
      .bind(nowIso, nowIso, nowIso)
      .run()

    const blockedPurge = await adminApp.fetch(
      new Request("https://media.test/api/v1/assets/asset-prot/purge", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${untrustedPurger.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      }),
      {
        ...env,
        PURGE_POLICY: "protected",
        PROTECTED_PURGE_TOKEN_IDS: trustedBlog.id,
      }
    )
    expect(blockedPurge.status).toBe(403)

    const allowedPurge = await adminApp.fetch(
      new Request("https://media.test/api/v1/assets/asset-prot/purge", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${trustedBlog.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      }),
      {
        ...env,
        PURGE_POLICY: "protected",
        PROTECTED_PURGE_TOKEN_IDS: trustedBlog.id,
      }
    )
    expect(allowedPurge.status).toBe(200)

    // Create API token via admin API with matching same-origin header
    const createTokRes = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({
          name: "picgo-test",
          scopes: MEDIA_TOKEN_PRESETS.picgo,
          expiresInDays: 30,
        }),
      }),
      env
    )
    expect(createTokRes.status).toBe(201)
    const { token, secret } =
      (await createTokRes.json()) as CreateMediaTokenResponse
    expect(secret).toMatch(/^im_/)

    // Token list does not expose secret/digest
    const listTokRes = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens"),
      env
    )
    const listed = (await listTokRes.json()) as { items: MediaTokenDto[] }
    expect(listed.items.some((t) => t.id === token.id)).toBe(true)
    expect("digest" in (listed.items[0] as Record<string, unknown>)).toBe(false)

    // Revoke token immediately invalidates it on API
    const revokeRes = await adminApp.fetch(
      new Request(`https://media.test/admin-api/tokens/${token.id}/revoke`, {
        method: "POST",
        headers: { Origin: "https://media.test" },
      }),
      env
    )
    expect(revokeRes.status).toBe(200)

    const form = new FormData()
    form.set("file", new File([VALID_PNG_BYTES], "a.png", { type: "image/png" }))
    const afterRevoke = await SELF.fetch("https://media.test/api/v1/assets", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: form,
    })
    expect(afterRevoke.status).toBe(401)

    // Protected mode rejects admin purge with 403
    const protectedPurge = await adminApp.fetch(
      new Request("https://media.test/admin-api/assets/any/purge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://media.test",
        },
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
      { ...env, PURGE_POLICY: "protected" }
    )
    expect(protectedPurge.status).toBe(403)
    expect(await protectedPurge.json()).toEqual({
      error: "MEDIA_PURGE_FORBIDDEN",
    })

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
})

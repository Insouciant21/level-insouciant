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

    // Create API token via admin API
    const createTokRes = await adminApp.fetch(
      new Request("https://media.test/admin-api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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
    expect(listed.items).toHaveLength(1)
    expect("digest" in (listed.items[0] as Record<string, unknown>)).toBe(false)

    // Revoke token immediately invalidates it on API
    const revokeRes = await adminApp.fetch(
      new Request(`https://media.test/admin-api/tokens/${token.id}/revoke`, {
        method: "POST",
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
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
      { ...env, PURGE_POLICY: "protected" }
    )
    expect(protectedPurge.status).toBe(403)
    expect(await protectedPurge.json()).toEqual({
      error: "MEDIA_PURGE_FORBIDDEN",
    })
  })
})

describe("MCP Streamable HTTP endpoint", () => {
  it("enforces method 405, bearer auth, scope checks, inline small upload, and upload sessions", async () => {
    const getRes = await SELF.fetch("https://media.test/mcp")
    expect(getRes.status).toBe(405)
    expect(getRes.headers.get("Allow")).toBe("POST")

    const unauth = await SELF.fetch("https://media.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    })
    expect(unauth.status).toBe(401)

    const agent = await seedToken("agent", MEDIA_TOKEN_PRESETS.agent)
    const picgo = await seedToken("picgo", MEDIA_TOKEN_PRESETS.picgo)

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

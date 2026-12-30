import type { Context, Next } from "hono"
import type { MediaScope } from "@level-insouciant/media-client"

import { sha256Hex } from "./crypto"
import { parseScopes, type TokenRow } from "./db"
import type { Env } from "./env"

export type TokenPrincipal = {
  kind: "token"
  tokenId: string
  name: string
  pool: string
  scopes: Set<MediaScope>
}

export type AppVariables = {
  principal: TokenPrincipal | null
}

const BEARER_TOKEN_PATTERN = /^Bearer\s+(im_[A-Za-z0-9_-]{32,128})$/
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000

export async function authenticateBearerToken(
  c: Context<{ Bindings: Env; Variables: AppVariables }>
): Promise<TokenPrincipal | null> {
  const header = c.req.header("Authorization") ?? ""
  const match = BEARER_TOKEN_PATTERN.exec(header)
  if (!match) {
    return null
  }

  const digest = await sha256Hex(match[1]!)
  const nowIso = new Date().toISOString()

  const row = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.prefix, t.digest, t.pool, t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
     FROM api_tokens t
     INNER JOIN pools p ON p.name = t.pool
     WHERE t.digest = ?
       AND t.revoked_at IS NULL
       AND (t.expires_at IS NULL OR t.expires_at > ?)
     LIMIT 1`
  )
    .bind(digest, nowIso)
    .first<TokenRow>()

  if (!row) {
    return null
  }

  const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : 0
  if (!lastUsedMs || Date.now() - lastUsedMs > LAST_USED_THROTTLE_MS) {
    const updatePromise = c.env.DB.prepare(
      `UPDATE api_tokens SET last_used_at = ? WHERE id = ?`
    )
      .bind(nowIso, row.id)
      .run()
      .catch(() => undefined)

    try {
      c.executionCtx.waitUntil(updatePromise)
    } catch {
      await updatePromise
    }
  }

  return {
    kind: "token",
    tokenId: row.id,
    name: row.name,
    pool: row.pool,
    scopes: new Set(parseScopes(row.scopes)),
  }
}

export function requireAnyScope(...requiredScopes: MediaScope[]) {
  return async (
    c: Context<{ Bindings: Env; Variables: AppVariables }>,
    next: Next
  ) => {
    const principal = await authenticateBearerToken(c)
    if (!principal) {
      return c.json({ error: "AUTH_REQUIRED" }, 401)
    }

    const allowed = requiredScopes.some((scope) => principal.scopes.has(scope))
    if (!allowed) {
      return c.json({ error: "FORBIDDEN" }, 403)
    }

    c.set("principal", principal)
    await next()
  }
}

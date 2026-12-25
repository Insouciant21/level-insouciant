import { Hono } from "hono"

import { createStaticIdentityProvider } from "./access"
import { createMediaApp } from "./app"
import type { Env } from "./env"
import { reconcileStaleUploadSessions } from "./reconcile"

// Local development entry point only — selected only in `development` mode of cloudflare.config.ts.
const devApp = new Hono<{ Bindings: Env }>()

// Serve local Miniflare R2 objects under /local-r2/* so PUBLIC_BASE_URL previews work in dev.
devApp.get("/local-r2/*", async (c) => {
  const prefix = "/local-r2/"
  const pathname = new URL(c.req.url).pathname
  if (!pathname.startsWith(prefix)) {
    return c.json({ error: "NOT_FOUND" }, 404)
  }

  let objectKey: string
  try {
    objectKey = pathname
      .slice(prefix.length)
      .split("/")
      .map((part) => decodeURIComponent(part))
      .join("/")
  } catch {
    return c.json({ error: "NOT_FOUND" }, 404)
  }

  if (
    !objectKey.startsWith("images/") ||
    objectKey.includes("..") ||
    objectKey.includes("\\")
  ) {
    return c.json({ error: "NOT_FOUND" }, 404)
  }

  const object = await c.env.BUCKET.get(objectKey)
  if (!object) {
    return c.json({ error: "NOT_FOUND" }, 404)
  }

  const headers = new Headers()
  headers.set(
    "Content-Type",
    object.httpMetadata?.contentType || "application/octet-stream"
  )
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("ETag", object.httpEtag)
  return new Response(object.body, { status: 200, headers })
})

const mediaApp = createMediaApp({
  adminIdentityProvider: createStaticIdentityProvider({
    email: "admin@local.test",
    sub: "local-dev-admin",
  }),
  trustedDevOrigins: new Set([
    "http://127.0.0.1:5173",
    "http://localhost:5173",
  ]),
})

devApp.route("/", mediaApp)

export default {
  fetch: devApp.fetch,
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ) {
    ctx.waitUntil(reconcileStaleUploadSessions(env))
  },
}

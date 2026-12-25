import { Hono } from "hono"

import {
  createAccessIdentityProvider,
  type AdminIdentityProvider,
} from "./access"
import type { AppVariables } from "./auth"
import type { Env } from "./env"
import { createAdminRoutes } from "./routes/admin"
import { createAssetRoutes } from "./routes/assets"
import { createChangesRoutes } from "./routes/changes"
import { createMcpRoutes } from "./routes/mcp"
import { createUploadRoutes } from "./routes/uploads"

export type CreateMediaAppOptions = {
  adminIdentityProvider?: AdminIdentityProvider
  trustedDevOrigins?: ReadonlySet<string>
}

export function createMediaApp(options?: CreateMediaAppOptions) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>()
  const identityProvider =
    options?.adminIdentityProvider ?? createAccessIdentityProvider()

  app.use("*", async (c, next) => {
    await next()
    c.header("X-Content-Type-Options", "nosniff")
  })

  app.get("/api/v1/health", async (c) => {
    try {
      await c.env.DB.prepare("SELECT 1 AS ok").first()
      return c.json({ status: "ok" })
    } catch {
      return c.json({ status: "error", error: "MEDIA_SERVICE_UNAVAILABLE" }, 503)
    }
  })

  app.route("/", createUploadRoutes())
  app.route("/", createAssetRoutes())
  app.route("/", createChangesRoutes())
  app.route(
    "/",
    createAdminRoutes(identityProvider, {
      trustedDevOrigins: options?.trustedDevOrigins,
    })
  )
  app.route("/", createMcpRoutes())

  app.all("/api/*", (c) => c.json({ error: "NOT_FOUND" }, 404))

  // Serve built static assets when ASSETS binding is present (SPA fallback).
  app.all("*", async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw)
    }
    return c.json({ error: "NOT_FOUND" }, 404)
  })

  app.onError((_error, c) => {
    return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
  })

  return app
}

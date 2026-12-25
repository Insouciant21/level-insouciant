import { Hono } from "hono"

import type { AppVariables } from "./auth"
import type { Env } from "./env"
import { createAssetRoutes } from "./routes/assets"
import { createChangesRoutes } from "./routes/changes"
import { createUploadRoutes } from "./routes/uploads"

export function createMediaApp() {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>()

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

  app.all("/api/*", (c) => c.json({ error: "NOT_FOUND" }, 404))

  app.onError((_error, c) => {
    return c.json({ error: "MEDIA_REQUEST_FAILED" }, 500)
  })

  return app
}

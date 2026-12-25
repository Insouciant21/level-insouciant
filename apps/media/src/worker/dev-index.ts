import { createStaticIdentityProvider } from "./access"
import { createMediaApp } from "./app"
import type { Env } from "./env"
import { reconcileStaleUploadSessions } from "./reconcile"

// Local development entry point only — never bundled into production wrangler.jsonc.
const app = createMediaApp({
  adminIdentityProvider: createStaticIdentityProvider({
    email: "admin@local.test",
    sub: "local-dev-admin",
  }),
})

export default {
  fetch: app.fetch,
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ) {
    ctx.waitUntil(reconcileStaleUploadSessions(env))
  },
}

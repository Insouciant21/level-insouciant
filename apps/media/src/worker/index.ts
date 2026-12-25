import { createMediaApp } from "./app"
import type { Env } from "./env"
import { reconcileStaleUploadSessions } from "./reconcile"

const app = createMediaApp()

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

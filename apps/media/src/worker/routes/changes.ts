import { Hono } from "hono"

import { requireAnyScope, type AppVariables } from "../auth"
import { toChangeEvent, type AssetEventRow } from "../db"
import type { Env } from "../env"

export function createChangesRoutes() {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>()

  router.get("/api/v1/changes", requireAnyScope("changes:read"), async (c) => {
    const principal = c.get("principal")!
    const afterRaw = Number(c.req.query("after") ?? "0")
    const afterSeq =
      Number.isFinite(afterRaw) && afterRaw >= 0 ? Math.floor(afterRaw) : 0
    const limitRaw = Number(c.req.query("limit") ?? "100")
    const limit = Number.isFinite(limitRaw)
      ? Math.min(500, Math.max(1, Math.floor(limitRaw)))
      : 100

    const { results } = await c.env.DB.prepare(
      `SELECT seq, pool, asset_id, asset_version, event_type, payload, created_at
       FROM asset_events
       WHERE pool = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`
    )
      .bind(principal.pool, afterSeq, limit + 1)
      .all<AssetEventRow>()

    const hasMore = results.length > limit
    const pageRows = hasMore ? results.slice(0, limit) : results
    const events = pageRows.map(toChangeEvent)
    const nextSeq =
      events.length > 0 ? events[events.length - 1]!.seq : afterSeq

    return c.json({
      events,
      nextSeq,
      hasMore,
    })
  })

  return router
}

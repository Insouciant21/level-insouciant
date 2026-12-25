import type { APIRoute } from "astro"
import * as handlers from "@/server/endpoints/api/admin/media/[id]/restore"
export const POST: APIRoute = (ctx) =>
  handlers.POST(ctx.request, {
    params: Promise.resolve(ctx.params as { id: string }),
  })

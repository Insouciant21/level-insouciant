import type { APIRoute } from "astro"
import * as handlers from "@/server/endpoints/api/admin/media/upload-complete"
export const POST: APIRoute = (ctx) => handlers.POST(ctx.request)

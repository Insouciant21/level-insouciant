import type { APIRoute } from "astro"
import * as handlers from "@/server/endpoints/api/admin/media/sync"
export const POST: APIRoute = () => handlers.POST()

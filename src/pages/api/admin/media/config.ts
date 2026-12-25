import type { APIRoute } from "astro"
import * as handlers from "@/server/endpoints/api/admin/media/config"
export const GET: APIRoute = () => handlers.GET()

import type { APIRoute } from "astro"
import image from "@/server/opengraph-image"

export const GET: APIRoute = ({ request }) => image({ request })

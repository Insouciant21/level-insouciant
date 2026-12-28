import type { APIRoute } from "astro"
import image from "@/server/article-opengraph-image"
export const GET: APIRoute = ({ params, request }) =>
  image({ params: { slug: params.slug ?? "" }, request })

import type { APIContext } from "astro"
import sitemap from "@/server/sitemap"
import { conditionalResponse, strongEtag } from "@/lib/http-cache"

export async function GET({ request }: Pick<APIContext, "request">) {
  const entries = await sitemap()
  const escape = (s: string) =>
    s
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.map((entry) => `<url><loc>${escape(entry.url)}</loc>${entry.lastModified ? `<lastmod>${entry.lastModified.toISOString()}</lastmod>` : ""}<changefreq>${entry.changeFrequency}</changefreq><priority>${entry.priority}</priority></url>`).join("")}</urlset>`

  return conditionalResponse(xml, request.headers, {
    contentType: "application/xml; charset=utf-8",
    cacheControl:
      "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
    etag: strongEtag(xml),
  })
}

import type { APIContext } from "astro"
import { getSiteConfig } from "@/lib/site-config"
import { absoluteUrl } from "@/lib/seo"
import { conditionalResponse, strongEtag } from "@/lib/http-cache"

export async function GET({ request }: Pick<APIContext, "request">) {
  const config = await getSiteConfig()
  const text = `User-agent: *\nAllow: /\nSitemap: ${absoluteUrl("/sitemap.xml", config)}\nHost: ${absoluteUrl("/", config)}\n`

  return conditionalResponse(text, request.headers, {
    contentType: "text/plain; charset=utf-8",
    cacheControl:
      "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
    etag: strongEtag(text),
  })
}

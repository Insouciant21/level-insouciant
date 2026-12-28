import type { APIContext } from "astro"
import { getAllArticles } from "@/lib/content"
import { buildRssXml } from "@/lib/seo"
import { getSiteConfig } from "@/lib/site-config"
import { conditionalResponse, strongEtag } from "@/lib/http-cache"

export async function GET({ request }: Pick<APIContext, "request">) {
  const [articles, siteConfig] = await Promise.all([
    getAllArticles(),
    getSiteConfig(),
  ])
  const xml = buildRssXml(articles, siteConfig)

  return conditionalResponse(xml, request.headers, {
    contentType: "application/rss+xml; charset=utf-8",
    cacheControl:
      "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
    etag: strongEtag(xml),
  })
}

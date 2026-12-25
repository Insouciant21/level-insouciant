import type { ArticleSummary } from "@/types/blog"
import type { Metadata } from "@/types/seo"
import { getTagAggregates } from "@/lib/content"
import { createPageMetadata } from "@/lib/seo"
import { getSiteConfig } from "@/lib/site-config"

export async function load() {
  const groups = await getTagAggregates()
  const cards = new Map<
    string,
    Pick<ArticleSummary, "slug" | "archiveCode" | "title" | "desc" | "date">
  >()
  const tags = groups.map(({ name, slug, count, articles }) => ({
    name,
    slug,
    count,
    articleSlugs: articles.map(({ slug, archiveCode, title, desc, date }) => {
      if (!cards.has(slug))
        cards.set(slug, { slug, archiveCode, title, desc, date })
      return slug
    }),
  }))
  return { tags, articlesBySlug: Object.fromEntries(cards) }
}
export async function generateMetadata(): Promise<Metadata> {
  const siteConfig = await getSiteConfig()

  return createPageMetadata(
    {
      title: "标签",
      description: "按主题查看文章归档。",
      path: "/tags",
    },
    siteConfig
  )
}

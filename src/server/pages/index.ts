import type { Metadata } from "@/types/seo"
import { getAllArticles, getAllTags } from "@/lib/content"
import { getHitokotoQuotes } from "@/lib/hitokoto"
import { createPageMetadata } from "@/lib/seo"
import { getSiteConfig } from "@/lib/site-config"

export async function load() {
  const [{ hero, profile, email }, allArticles, hitokotoQuotes] =
    await Promise.all([getSiteConfig(), getAllArticles(), getHitokotoQuotes()])
  const tags = await getAllTags(allArticles)
  return {
    heroTitle: hero.title,
    profile,
    email,
    hitokotoQuotes,
    articleCount: allArticles.length,
    articles: allArticles
      .slice(0, 6)
      .map(({ archiveCode, slug, title, desc, date, category }) => ({
        archiveCode,
        slug,
        title,
        desc,
        date,
        category,
      })),
    tags: tags.slice(0, 14),
    tagCount: tags.length,
  }
}

export type HomeArticle = Awaited<ReturnType<typeof load>>["articles"][number]

export async function generateMetadata(): Promise<Metadata> {
  const siteConfig = await getSiteConfig()

  return {
    ...createPageMetadata(
      {
        title: siteConfig.name,
        description: siteConfig.description,
        path: "/",
      },
      siteConfig
    ),
    title: {
      absolute: siteConfig.name,
    },
  }
}

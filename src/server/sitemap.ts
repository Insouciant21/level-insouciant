type Sitemap = Array<{
  url: string
  lastModified?: Date
  changeFrequency: string
  priority: number
}>

import { getArchiveOverview } from "@/lib/content"
import { absoluteUrl } from "@/lib/seo"
import { getSiteConfig } from "@/lib/site-config"

export default async function sitemap(): Promise<Sitemap> {
  const [siteConfig, { articles, tags, categories }] = await Promise.all([
    getSiteConfig(),
    getArchiveOverview(),
  ])

  const staticRoutes: Sitemap = [
    {
      url: absoluteUrl("/", siteConfig),
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: absoluteUrl("/articles", siteConfig),
      changeFrequency: "weekly",
      priority: 0.9,
    },
    {
      url: absoluteUrl("/about", siteConfig),
      changeFrequency: "monthly",
      priority: 0.6,
    },
    {
      url: absoluteUrl("/tags", siteConfig),
      changeFrequency: "weekly",
      priority: 0.7,
    },
    {
      url: absoluteUrl("/categories", siteConfig),
      changeFrequency: "weekly",
      priority: 0.7,
    },
  ]

  const articleRoutes: Sitemap = articles.map((article) => ({
    url: absoluteUrl(`/articles/${article.slug}`, siteConfig),
    lastModified: new Date(article.date),
    changeFrequency: "monthly",
    priority: 0.8,
  }))

  function archiveRoutes(path: string, groups: typeof tags): Sitemap {
    return groups.map(({ slug, latestDate }) => ({
      url: absoluteUrl(`/${path}/${slug}`, siteConfig),
      lastModified: new Date(latestDate),
      changeFrequency: "weekly",
      priority: 0.6,
    }))
  }

  return [
    ...staticRoutes,
    ...articleRoutes,
    ...archiveRoutes("tags", tags),
    ...archiveRoutes("categories", categories),
  ]
}

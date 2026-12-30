type Sitemap = Array<{
  url: string
  lastModified?: Date
  changeFrequency: string
  priority: number
}>

import { getArchiveOverview } from "@/lib/content"
import { absoluteUrl, resolveArticleModifiedTime } from "@/lib/seo"
import { getAllPublicSeries } from "@/lib/series"
import { getSiteConfig } from "@/lib/site-config"

export default async function sitemap(): Promise<Sitemap> {
  const [siteConfig, { articles, tags, categories }, seriesList] =
    await Promise.all([
      getSiteConfig(),
      getArchiveOverview(),
      getAllPublicSeries(),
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
      url: absoluteUrl("/series", siteConfig),
      changeFrequency: "weekly",
      priority: 0.8,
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
    lastModified: new Date(resolveArticleModifiedTime(article)),
    changeFrequency: "monthly",
    priority: 0.8,
  }))

  const seriesRoutes: Sitemap = seriesList.map((series) => ({
    url: absoluteUrl(`/series/${series.slug}`, siteConfig),
    lastModified: new Date(series.updatedAt),
    changeFrequency: "weekly",
    priority: 0.7,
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
    ...seriesRoutes,
    ...articleRoutes,
    ...archiveRoutes("tags", tags),
    ...archiveRoutes("categories", categories),
  ]
}

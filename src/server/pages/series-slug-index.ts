import type { Metadata } from "@/types/seo"
import { createPageMetadata } from "@/lib/seo"
import { getPublicSeriesBySlug } from "@/lib/series"
import { getSiteConfig } from "@/lib/site-config"
import { notFound } from "@/server/request-context"

type SeriesDetailPageProps = {
  params: {
    slug: string
  }
}

export async function load({ params }: SeriesDetailPageProps) {
  const series = await getPublicSeriesBySlug(params.slug)
  if (!series) {
    notFound()
  }
  return { series }
}

export async function generateMetadata({
  params,
}: SeriesDetailPageProps): Promise<Metadata> {
  const [series, siteConfig] = await Promise.all([
    getPublicSeriesBySlug(params.slug),
    getSiteConfig(),
  ])

  if (!series) {
    return createPageMetadata(
      {
        title: "专题不存在",
        description: "请求的专题不存在或暂无已发布文章。",
        path: `/series/${encodeURIComponent(params.slug)}`,
      },
      siteConfig
    )
  }

  return createPageMetadata(
    {
      title: `专题: ${series.title}`,
      description:
        series.desc || `按顺序阅读“${series.title}”专题中的 ${series.articles.length} 篇文章。`,
      path: `/series/${encodeURIComponent(series.slug)}`,
    },
    siteConfig
  )
}

import type { Metadata } from "@/types/seo"
import { notFound } from "@/server/request-context"
import { getManagedArticleBySlug } from "@/lib/content-admin"
import { createPageMetadata } from "@/lib/seo"
import { getManagedSeriesOptions } from "@/lib/series"
import { getSiteConfig } from "@/lib/site-config"
type AdminEditArticlePageProps = {
  params: {
    slug: string
  }
  searchParams: {
    created?: string
    saved?: string
    error?: string
  }
}
export async function load({
  params,
  searchParams,
}: AdminEditArticlePageProps) {
  const { slug } = params
  const [article, seriesOptions] = await Promise.all([
    getManagedArticleBySlug(slug),
    getManagedSeriesOptions(),
  ])

  if (!article) {
    notFound()
  }

  return { slug, query: searchParams, article, seriesOptions }
}
export async function generateMetadata(): Promise<Metadata> {
  const siteConfig = await getSiteConfig()

  return createPageMetadata(
    {
      title: "编辑文章",
      description: "管理员在线编辑文章。",
      path: "/admin/articles",
      noIndex: true,
    },
    siteConfig
  )
}

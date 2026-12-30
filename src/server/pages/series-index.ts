import type { Metadata } from "@/types/seo"
import { createPageMetadata } from "@/lib/seo"
import { getAllPublicSeries } from "@/lib/series"
import { getSiteConfig } from "@/lib/site-config"

export async function load() {
  const seriesList = await getAllPublicSeries()
  return { seriesList }
}

export async function generateMetadata(): Promise<Metadata> {
  const siteConfig = await getSiteConfig()

  return createPageMetadata(
    {
      title: "专题",
      description: "按阅读顺序整理的系统化专题与攻略合集。",
      path: "/series",
    },
    siteConfig
  )
}

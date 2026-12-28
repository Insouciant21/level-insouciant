import type { Metadata } from "@/types/seo"
import { createPageMetadata } from "@/lib/seo"
import { getSiteConfig } from "@/lib/site-config"
import { searchArticles } from "@/lib/content"
import { readSearchQuery } from "@/lib/search-query"
import type { ArticleSummary } from "@/types/blog"

type SearchPageProps = {
  searchParams: URLSearchParams
}

export async function load({ searchParams }: SearchPageProps) {
  const q = readSearchQuery(searchParams)
  let initialResults: ArticleSummary[] | null = null
  let initialError: string | null = null

  if (q) {
    try {
      initialResults = await searchArticles(q)
    } catch {
      initialError = "SEARCH_FAILED"
    }
  }

  return { q, initialResults, initialError }
}

export async function generateMetadata(): Promise<Metadata> {
  const siteConfig = await getSiteConfig()

  return {
    ...createPageMetadata(
      {
        title: "搜索",
        description: "按标题、摘要、正文、分类和标签检索层级档案。",
        path: "/search",
      },
      siteConfig
    ),
    robots: {
      index: false,
      follow: true,
    },
  }
}

import type { Metadata } from "@/types/seo"
import { FORM_ERROR_MESSAGES } from "@/lib/form-error-messages"
import { createPageMetadata } from "@/lib/seo"
import { getManagedSeriesList } from "@/lib/series"
import { getSiteConfig } from "@/lib/site-config"

type AdminSeriesPageProps = {
  searchParams: {
    notice?: string
    error?: string
  }
}

const noticeMessages: Record<string, string> = {
  "series-created": "专题已创建。",
  "series-updated": "专题信息已更新。",
  "series-deleted": "专题已删除，原关联文章已自动解除归属（文章内容保留）。",
}

export async function load({ searchParams }: AdminSeriesPageProps) {
  const seriesList = await getManagedSeriesList()
  const notice = searchParams.notice
    ? (noticeMessages[searchParams.notice] ?? null)
    : null
  const error = searchParams.error
    ? (FORM_ERROR_MESSAGES[searchParams.error] ?? "操作失败，请稍后重试。")
    : null

  return { seriesList, notice, error }
}

export async function generateMetadata(): Promise<Metadata> {
  const siteConfig = await getSiteConfig()
  return createPageMetadata(
    {
      title: "专题管理",
      description: "创建和管理文章专题合集。",
      path: "/admin/series",
      noIndex: true,
    },
    siteConfig
  )
}

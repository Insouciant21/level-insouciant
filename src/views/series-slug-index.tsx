import Link from "@/lib/navigation"
import { ArrowLeft } from "lucide-react"

import { ArticleCard } from "@/components/blog/article-card"
import { PageIntro } from "@/components/blog/page-intro"
import { PageShell } from "@/components/blog/page-shell"
import { MotionReveal } from "@/components/motion/page-transition"
import { formatDisplayDate } from "@/lib/content-presentation"
import { resolveBlogMediaUrl } from "@/lib/media/delivery"
import type { load } from "@/server/pages/series-slug-index"

export function View({ series }: Awaited<ReturnType<typeof load>>) {
  return (
    <PageShell>
      <div>
        <Link
          href="/series"
          className="inline-flex items-center gap-2 font-mono text-xs font-medium tracking-[0.2em] text-muted-foreground uppercase transition duration-200 hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          返回专题列表
        </Link>
      </div>

      <PageIntro
        eyebrow={`Series // ${series.articles.length} 篇 · 更新于 ${formatDisplayDate(series.updatedAt)}`}
        title={series.title}
        description={
          series.desc || `按推荐阅读顺序收录“${series.title}”专题的全部公开文章。`
        }
      />

      {series.cover ? (
        <figure className="overflow-hidden rounded-[0.25rem] border border-[#73766f]/52 bg-[#c6bd99]/45 p-2 shadow-[inset_0_1px_0_rgba(255,252,225,0.16),0_14px_32px_-28px_rgba(0,0,0,0.34)] sm:p-2.5">
          <img
            src={resolveBlogMediaUrl(series.cover, "display")}
            alt={series.title}
            className="aspect-video max-h-[22rem] w-full rounded-[0.1875rem] object-cover"
          />
        </figure>
      ) : null}

      <MotionReveal variant="fadeUp">
        <ol className="grid gap-5">
          {series.articles.map((article, index) => {
            const chapterNumber = String(article.seriesOrder ?? index + 1).padStart(
              2,
              "0"
            )
            return (
              <li key={article.slug} className="grid gap-2">
                <div className="flex items-center gap-2 font-mono text-xs tracking-[0.2em] text-muted-foreground uppercase">
                  <span className="utility-charcoal-chip border border-[#181b17] px-2 py-0.5 text-[0.68rem]">
                    PART {chapterNumber}
                  </span>
                  <span>
                    第 {index + 1} / {series.articles.length} 篇
                  </span>
                </div>
                <ArticleCard article={article} />
              </li>
            )
          })}
        </ol>
      </MotionReveal>
    </PageShell>
  )
}

export default View

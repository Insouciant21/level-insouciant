import Link from "@/lib/navigation"
import { ArrowRight, BookOpen } from "lucide-react"

import { EmptyState } from "@/components/blog/empty-state"
import { PageIntro } from "@/components/blog/page-intro"
import { PageShell } from "@/components/blog/page-shell"
import { MotionReveal } from "@/components/motion/page-transition"
import { formatDisplayDate } from "@/lib/content-presentation"
import { resolveBlogMediaUrl } from "@/lib/media/delivery"
import type { load } from "@/server/pages/series-index"

export function View({ seriesList }: Awaited<ReturnType<typeof load>>) {
  return (
    <PageShell>
      <PageIntro
        eyebrow="Series Index"
        title="专题合集"
        description="按推荐阅读顺序串起的系列文章与长篇攻略。"
      />

      {seriesList.length > 0 ? (
        <MotionReveal variant="fadeUp">
          <section className="grid gap-5 md:grid-cols-2">
            {seriesList.map((series) => (
              <Link
                key={series.id}
                href={`/series/${encodeURIComponent(series.slug)}`}
                className="group public-summary-panel-document flex flex-col justify-between gap-4 p-5 transition duration-200 hover:-translate-y-0.5 sm:p-6"
              >
                <div className="grid gap-3">
                  {series.cover ? (
                    <div className="overflow-hidden rounded-[0.2rem] border border-[#73766f]/45 bg-[#c6bd99]/40">
                      <img
                        src={resolveBlogMediaUrl(series.cover, "display")}
                        alt={series.title}
                        className="aspect-video w-full object-cover transition duration-300 group-hover:scale-[1.02]"
                        loading="lazy"
                      />
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[0.68rem] tracking-[0.18em] text-muted-foreground uppercase">
                    <span className="inline-flex items-center gap-1.5">
                      <BookOpen className="size-3.5" aria-hidden="true" />
                      SERIES // {series.articleCount} 篇
                    </span>
                    <span>更新于 {formatDisplayDate(series.updatedAt)}</span>
                  </div>

                  <h2 className="font-serif text-2xl font-bold tracking-tight text-foreground transition-colors group-hover:text-primary">
                    {series.title}
                  </h2>

                  {series.desc ? (
                    <p className="line-clamp-3 text-sm leading-7 text-foreground/75">
                      {series.desc}
                    </p>
                  ) : null}
                </div>

                <div className="flex items-center justify-between border-t border-[#73766f]/35 pt-3 font-mono text-xs tracking-[0.16em] text-muted-foreground uppercase">
                  <span>按顺序阅读</span>
                  <ArrowRight
                    className="size-4 transition-transform group-hover:translate-x-1"
                    aria-hidden="true"
                  />
                </div>
              </Link>
            ))}
          </section>
        </MotionReveal>
      ) : (
        <EmptyState
          title="暂时还没有公开专题"
          description="创建专题并关联已发布文章后，会按顺序展示在这里。"
        />
      )}
    </PageShell>
  )
}

export default View

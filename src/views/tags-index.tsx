import { Search, X } from "lucide-react"
import Link from "@/lib/navigation"
import { EmptyState } from "@/components/blog/empty-state"
import { PageIntro } from "@/components/blog/page-intro"
import { PageShell } from "@/components/blog/page-shell"
import { TagAggregateSection } from "@/components/blog/tag-aggregate-section"
import { MotionReveal } from "@/components/motion/page-transition"
import { Input } from "@/components/ui/input"

import type { load } from "@/server/pages/tags-index"

const tagOverviewPanelClass = "public-summary-panel"
const tagOverviewLinkClass =
  "public-summary-card-muted inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium transition duration-200 hover:border-foreground/30 hover:bg-[#d9d1ad]/58 hover:text-foreground"

function View({
  tags,
  articlesBySlug,
}: Awaited<ReturnType<typeof load>> & { location?: string }) {
  return (
    <PageShell className="gap-8">
      <PageIntro eyebrow="Tags" title="标签归档" />

      {tags.length > 0 ? (
        <MotionReveal variant="fadeUp">
          <div className="grid gap-6" data-tags-filter>
            <section className={`${tagOverviewPanelClass} px-6 py-6`}>
              <header className="site-section-header">
                <div>
                  <p className="utility-kicker">Overview</p>
                  <h2 className="mt-2 text-2xl font-semibold tracking-tight">
                    标签总览
                  </h2>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="relative flex w-full items-center sm:w-56">
                    <Search
                      className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      type="search"
                      data-tag-query
                      placeholder="过滤标签..."
                      aria-label="过滤标签"
                      className="field-input h-8 pr-7 pl-8 text-xs"
                    />
                    <button
                      type="button"
                      data-tag-clear
                      aria-label="清空标签过滤"
                      style={{ display: "none" }}
                      className="absolute right-2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <span className="chrome-pill" data-tag-count>
                    {`${tags.length} 个主题`}
                  </span>
                </div>
              </header>

              <div className="mt-6 flex flex-wrap gap-2.5" data-tag-links>
                {tags.map((tag) => (
                  <Link
                    key={tag.slug}
                    href={`#${tag.slug}`}
                    data-tag-link
                    data-tag-name={tag.name.toLowerCase()}
                    data-tag-slug={tag.slug.toLowerCase()}
                    className={tagOverviewLinkClass}
                  >
                    <span>{tag.name}</span>
                    <span className="border-l border-border/70 pl-2 font-mono text-xs text-muted-foreground tabular-nums">
                      {tag.count}
                    </span>
                  </Link>
                ))}
              </div>
            </section>

            <div className="grid gap-6" data-tag-sections>
              {tags.map((tag) => (
                <div
                  key={tag.slug}
                  data-tag-section
                  data-tag-name={tag.name.toLowerCase()}
                  data-tag-slug={tag.slug.toLowerCase()}
                >
                  <TagAggregateSection
                    tag={tag}
                    articlesBySlug={articlesBySlug}
                  />
                </div>
              ))}
            </div>

            <div data-tag-empty style={{ display: "none" }}>
              <EmptyState
                title="没有匹配的标签"
                description="当前过滤条件没有匹配到标签主题，可以清空关键词重新查看。"
              />
            </div>
          </div>
        </MotionReveal>
      ) : (
        <EmptyState
          title="暂时还没有标签"
          description="发布文章后，标签会自动从文章元数据中聚合出来。"
        />
      )}
    </PageShell>
  )
}

export default View

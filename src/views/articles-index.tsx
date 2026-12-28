import { Search, X } from "lucide-react"

import { ArticleCard } from "@/components/blog/article-card"
import { EmptyState } from "@/components/blog/empty-state"
import { PageIntro } from "@/components/blog/page-intro"
import { PageShell } from "@/components/blog/page-shell"
import { MotionReveal } from "@/components/motion/page-transition"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import type { load } from "@/server/pages/articles-index"

function buildArchiveSearchIndex(
  articles: Awaited<ReturnType<typeof load>>["articles"]
) {
  return articles.map((article) =>
    [
      article.archiveCode,
      article.title,
      article.desc,
      article.category,
      ...article.tags,
    ]
      .join(" ")
      .toLowerCase()
  )
}

function View({
  articles,
}: Awaited<ReturnType<typeof load>> & { location?: string }) {
  const categories = Array.from(
    new Set(articles.map((article) => article.category))
  )
  const categoryCounts = new Map<string, number>()
  for (const article of articles) {
    categoryCounts.set(
      article.category,
      (categoryCounts.get(article.category) ?? 0) + 1
    )
  }
  const searchIndex = buildArchiveSearchIndex(articles)

  return (
    <PageShell className="gap-8">
      <PageIntro eyebrow="Archive" title="层级档案" />

      {articles.length > 0 ? (
        <MotionReveal variant="fadeUp">
          <div className="grid gap-8" data-archive-filter>
            <section
              aria-label="档案筛选栏"
              className="public-summary-panel flex flex-col gap-4 px-5 py-4 sm:px-6"
            >
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-category-filter="ALL"
                    aria-pressed="true"
                    className="chrome-pill cursor-pointer border-primary/70 bg-primary px-3 py-1.5 text-[0.68rem] text-primary-foreground"
                  >
                    全部 ({articles.length})
                  </button>
                  {categories.map((category) => (
                    <button
                      key={category}
                      type="button"
                      data-category-filter={category}
                      aria-pressed="false"
                      className="chrome-pill cursor-pointer px-3 py-1.5 text-[0.68rem] text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                    >
                      {category} ({categoryCounts.get(category) ?? 0})
                    </button>
                  ))}
                </div>

                <div className="relative flex w-full items-center lg:w-72">
                  <Search
                    className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="search"
                    data-archive-query
                    placeholder="按编号、标题或标签筛选..."
                    aria-label="筛选层级档案"
                    className="field-input h-9 pr-8 pl-9 text-xs"
                  />
                  <button
                    type="button"
                    data-archive-clear-query
                    aria-label="清空筛选条件"
                    style={{ display: "none" }}
                    className="absolute right-2.5 text-muted-foreground transition hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-border/60 pt-3 font-mono text-[0.68rem] tracking-[0.16em] text-muted-foreground uppercase">
                <span data-archive-count aria-live="polite">
                  {`DISPLAYING ${articles.length} / ${articles.length} RECORDS`}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-archive-reset
                  style={{ display: "none" }}
                >
                  重置筛选
                </Button>
              </div>
            </section>

            <section className="grid gap-4" data-archive-list>
              {articles.map((article, index) => (
                <div
                  key={article.slug}
                  data-archive-item
                  data-category={article.category}
                  data-search={searchIndex[index]}
                >
                  <ArticleCard article={article} />
                </div>
              ))}
            </section>

            <div data-archive-empty style={{ display: "none" }}>
              <EmptyState
                title="没有符合条件的档案记录"
                description="当前筛选关键词或分类下没有找到匹配条目，可以重置条件继续浏览。"
              />
            </div>
          </div>
        </MotionReveal>
      ) : (
        <EmptyState
          title="还没有可访问的档案"
          description="入口已经搭好，等第一批层级记录完成整理后这里会显示列表。"
        />
      )}
    </PageShell>
  )
}

export default View

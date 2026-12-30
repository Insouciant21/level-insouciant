import Link from "@/lib/navigation"
import { BookOpen, Plus, Save, Trash2 } from "lucide-react"

import {
  createSeriesAction,
  deleteSeriesAction,
  updateSeriesAction,
} from "@/lib/action-links"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { IslandProvider } from "@/components/providers/island-provider"
import type { load } from "@/server/pages/admin-series-index"

function View({
  seriesList,
  notice,
  error,
}: Awaited<ReturnType<typeof load>>) {
  return (
    <div className="grid gap-6">
      <section className="admin-surface p-4 sm:p-6">
        <div className="flex flex-col gap-2">
          <p className="admin-kicker-accent">Series Operations</p>
          <h1 className="admin-title">专题管理</h1>
          <p className="admin-copy">
            创建专题后，可在文章编辑页为文章指定所属专题和阅读顺序。删除专题不会删除其中的文章。
          </p>
        </div>

        {notice ? (
          <div
            role="status"
            className="mt-4 border border-[var(--safety-exit-green)]/35 bg-[var(--safety-exit-green)]/10 px-4 py-3 text-sm text-[#edf3e9]"
          >
            {notice}
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mt-4 border border-[var(--admin-danger)]/35 bg-[var(--admin-danger)]/10 px-4 py-3 text-sm text-[var(--admin-danger)]"
          >
            {error}
          </div>
        ) : null}

        <form
          method="post"
          data-astro-reload=""
          action={createSeriesAction}
          className="mt-6 grid gap-4 border border-white/10 bg-white/[0.02] p-4 sm:p-5"
        >
          <p className="text-sm font-semibold text-[#edf3e9]">新建专题</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="new-series-title" className="text-[#dce6d8]">
                专题标题
              </Label>
              <Input
                id="new-series-title"
                name="title"
                type="text"
                required
                placeholder="例如：TrueFinalAscent 通关攻略"
                className="admin-input"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="new-series-slug" className="text-[#dce6d8]">
                Slug（URL 路径）
              </Label>
              <Input
                id="new-series-slug"
                name="slug"
                type="text"
                required
                placeholder="例如：true-final-ascent"
                className="admin-input"
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="new-series-desc" className="text-[#dce6d8]">
                简介（可选）
              </Label>
              <Textarea
                id="new-series-desc"
                name="desc"
                rows={2}
                placeholder="概括本专题的阅读主题与顺序"
                className="admin-input"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="new-series-cover" className="text-[#dce6d8]">
                封面链接（可选）
              </Label>
              <Input
                id="new-series-cover"
                name="cover"
                type="text"
                placeholder="https://pic.moeblue.top/..."
                className="admin-input"
              />
            </div>
          </div>

          <div>
            <Button type="submit" size="sm">
              <Plus className="size-3.5" aria-hidden="true" />
              创建专题
            </Button>
          </div>
        </form>
      </section>

      <section className="admin-surface p-4 sm:p-6">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-[#edf3e9]">
            已有专题（{seriesList.length}）
          </h2>
        </div>

        <div className="mt-5 grid gap-4">
          {seriesList.length > 0 ? (
            seriesList.map((series) => (
              <Card
                key={series.id}
                size="sm"
                className="admin-surface-muted px-4 py-4 text-[#edf3e9] sm:px-5 sm:py-5"
              >
                <div className="grid gap-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <BookOpen
                        className="size-4 text-[var(--safety-exit-green-strong)]"
                        aria-hidden="true"
                      />
                      <h3 className="text-base font-semibold text-[#edf3e9]">
                        {series.title}
                      </h3>
                      <span className="admin-status-pill admin-status-muted">
                        /series/{series.slug}
                      </span>
                      <span className="admin-status-pill admin-status-muted">
                        已发布 {series.publishedCount} / 共 {series.totalCount}{" "}
                        篇
                      </span>
                    </div>

                    {series.publishedCount > 0 ? (
                      <Link
                        href={`/series/${encodeURIComponent(series.slug)}`}
                        className="admin-link text-xs"
                      >
                        查看公开专题页 →
                      </Link>
                    ) : null}
                  </div>

                  {series.articles.length > 0 ? (
                    <div className="rounded border border-white/10 bg-[#10130f]/65 px-3 py-2.5 text-xs text-[#9aa79a]">
                      <p className="mb-1.5 font-medium text-[#dce6d8]">
                        当前收录顺序：
                      </p>
                      <ol className="grid gap-1">
                        {series.articles.map((article, idx) => (
                          <li
                            key={article.slug}
                            className="flex items-center justify-between gap-2"
                          >
                            <Link
                              href={`/admin/articles/${encodeURIComponent(article.slug)}/edit`}
                              className="truncate hover:text-[#edf3e9] hover:underline"
                            >
                              {article.seriesOrder ?? idx + 1}. {article.title}
                            </Link>
                            <span className="shrink-0 text-[11px] text-[#748073]">
                              {article.draft ? "草稿" : "已发布"}
                            </span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ) : null}

                  <form
                    method="post"
                    data-astro-reload=""
                    action={updateSeriesAction}
                    className="grid gap-3"
                  >
                    <input type="hidden" name="id" value={series.id} />
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Input
                        name="title"
                        type="text"
                        required
                        defaultValue={series.title}
                        aria-label="专题标题"
                        className="admin-input"
                      />
                      <Input
                        name="slug"
                        type="text"
                        required
                        defaultValue={series.slug}
                        aria-label="专题 Slug"
                        className="admin-input"
                      />
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Input
                        name="desc"
                        type="text"
                        defaultValue={series.desc}
                        placeholder="简介（可选）"
                        aria-label="专题简介"
                        className="admin-input"
                      />
                      <Input
                        name="cover"
                        type="text"
                        defaultValue={series.cover ?? ""}
                        placeholder="封面链接（可选）"
                        aria-label="专题封面"
                        className="admin-input"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="submit" variant="outline" size="sm">
                        <Save className="size-3.5" aria-hidden="true" />
                        保存修改
                      </Button>
                    </div>
                  </form>

                  <form
                    method="post"
                    data-astro-reload=""
                    action={deleteSeriesAction}
                  >
                    <input type="hidden" name="id" value={series.id} />
                    <Button type="submit" variant="destructive" size="sm">
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      删除专题（保留文章）
                    </Button>
                  </form>
                </div>
              </Card>
            ))
          ) : (
            <div className="admin-empty">
              还没有创建任何专题，可在上方表单新建第一个专题。
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

export default function Page(
  props: Awaited<ReturnType<typeof load>> & { location: string }
) {
  return (
    <IslandProvider location={props.location}>
      <View {...props} />
    </IslandProvider>
  )
}

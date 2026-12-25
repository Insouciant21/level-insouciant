// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { load as home } from "@/server/pages/index"
import { load as tags } from "@/server/pages/tags-index"
import sitemap from "@/server/sitemap"
import TagsPage from "@/views/tags-index"
import HomePage from "@/views/index"
import { getAllCategories, getArticlesByTag } from "@/lib/content"

const findMany = vi.hoisted(() => vi.fn())
vi.mock("@/lib/prisma", () => ({ prisma: { article: { findMany } } }))
vi.mock("@/lib/site-config", () => ({
  getSiteConfig: () => ({
    hero: { title: "Home" },
    profile: {},
    email: "a@b.c",
  }),
}))
vi.mock("@/lib/seo", () => ({ absoluteUrl: (path: string) => path }))
vi.mock("@/lib/hitokoto", () => ({ getHitokotoQuotes: () => [] }))

const records = Array.from({ length: 15 }, (_, i) => ({
  archiveNumber: BigInt(i + 1),
  title: "Entry " + i,
  slug: "entry-" + i,
  publishedAt: new Date(Date.UTC(2026, 1, 16 - i)),
  desc: "Description " + i,
  tags: ["Shared", "Topic " + i],
  category: i ? "Other" : "First",
  draft: false,
  cover: null,
}))
findMany.mockResolvedValue(records)
afterEach(() => {
  cleanup()
  findMany.mockClear()
})

it("limits the home island to displayed fields with full totals", async () => {
  const data = await home()
  expect(data).toMatchObject({ articleCount: 15, tagCount: 16 })
  expect(data.articles).toHaveLength(6)
  expect(data.tags).toHaveLength(14)
  expect(data.articles[0]).not.toHaveProperty("tags")
  expect(data).not.toHaveProperty("allArticles")
  render(<HomePage {...data} location="/" />)
  expect(screen.getByText("全部 15 份")).toBeTruthy()
  expect(screen.getByText("16 项")).toBeTruthy()
  expect(screen.queryByText(/Dead End/)).toBeNull()
  expect(screen.getAllByText("Entry 5")).toHaveLength(2)
  expect(findMany).toHaveBeenCalledTimes(1)
})

it("reads summaries once for sitemap and uses the newest matching date", async () => {
  const routes = await sitemap()
  expect(findMany).toHaveBeenCalledTimes(1)
  expect(routes).toHaveLength(5 + 15 + 16 + 2)
  expect(routes.find((r) => r.url === "/tags/shared")?.lastModified).toEqual(
    records[0].publishedAt
  )
  expect(
    routes.find((r) => r.url === "/categories/other")?.lastModified
  ).toEqual(records[1].publishedAt)
})

it("shares card data across all tag sections and preserves filtered anchors", async () => {
  const data = await tags()
  expect(findMany).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(data).split("Description 0")).toHaveLength(2)
  render(<TagsPage {...data} location="/tags" />)
  expect(document.querySelectorAll("#shared h3")).toHaveLength(15)
  expect(screen.getAllByText("Entry 0")).toHaveLength(2)
  fireEvent.change(screen.getByLabelText("过滤标签"), {
    target: { value: "TOPIC-0" },
  })
  expect(document.querySelector('a[href="#topic-0"]')).toBeTruthy()
  expect(document.querySelector("#topic-0 h3")?.textContent).toBe("Entry 0")
  expect(document.querySelector("#shared")).toBeNull()
  fireEvent.click(screen.getByLabelText("清空标签过滤"))
  expect(document.querySelectorAll("h3")).toHaveLength(30)
})

it("keeps normalized route counts consistent with unique cards and detail pages", async () => {
  const rows = [
    { ...records[0], tags: ["Go Lang", "go-lang"], category: "Notes" },
    { ...records[1], tags: ["GO-LANG"], category: "notes" },
  ]
  findMany
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(rows)
  expect((await tags()).tags).toEqual([
    {
      name: "Go Lang",
      slug: "go-lang",
      count: 2,
      articleSlugs: ["entry-0", "entry-1"],
    },
  ])
  expect(await getAllCategories()).toEqual([
    { name: "Notes", slug: "notes", count: 2 },
  ])
  expect(
    (await getArticlesByTag("Go%20Lang"))?.articles.map((a) => a.slug)
  ).toEqual(["entry-0", "entry-1"])
})

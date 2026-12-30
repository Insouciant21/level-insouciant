// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, it, vi } from "vitest"
import { load as home } from "@/server/pages/index"
import { load as tags } from "@/server/pages/tags-index"
import sitemap from "@/server/sitemap"
import TagsPage from "@/views/tags-index"
import { initTagFilters } from "@/lib/archive-filters"
import HomePage from "@/views/index"
import { getAllCategories, getArticlesByTag } from "@/lib/content"

const findMany = vi.hoisted(() => vi.fn())
const seriesFindMany = vi.hoisted(() => vi.fn().mockResolvedValue([]))
vi.mock("@/lib/prisma", () => ({
  prisma: { article: { findMany }, series: { findMany: seriesFindMany } },
}))
vi.mock("@/lib/site-config", () => ({
  getSiteConfig: () => ({
    hero: { title: "Home" },
    profile: {},
    email: "a@b.c",
  }),
}))
vi.mock("@/lib/seo", () => ({
  absoluteUrl: (path: string) => path,
  resolveArticleModifiedTime: (article: { date: string; updatedAt?: string }) =>
    article.updatedAt ?? article.date,
}))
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
  document.body.innerHTML = ""
  findMany.mockClear()
})

it("renders home SSR HTML with full totals and 6 articles without hydration props", async () => {
  const data = await home()
  expect(data).toMatchObject({ articleCount: 15, tagCount: 16 })
  expect(data.articles).toHaveLength(6)
  expect(data.tags).toHaveLength(14)
  expect(data.articles[0]).not.toHaveProperty("tags")
  expect(data).not.toHaveProperty("allArticles")

  document.body.innerHTML = renderToStaticMarkup(<HomePage {...data} />)
  const bodyText = document.body.textContent || ""
  expect(bodyText).toContain("全部 15 份")
  expect(bodyText).toContain("16 项")
  expect(bodyText).not.toMatch(/Dead End/)
  const headings = Array.from(document.querySelectorAll("h2, h3")).map(
    (el) => el.textContent
  )
  expect(headings.filter((t) => t === "Entry 5")).toHaveLength(2)
  expect(findMany).toHaveBeenCalledTimes(1)
})

it("reads summaries once for sitemap and uses the newest matching date", async () => {
  const routes = await sitemap()
  expect(findMany).toHaveBeenCalledTimes(1)
  expect(routes).toHaveLength(6 + 15 + 16 + 2)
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
  document.body.innerHTML = renderToStaticMarkup(<TagsPage {...data} />)
  initTagFilters(document)

  expect(document.querySelectorAll("#shared h3")).toHaveLength(15)
  const sharedWrapper = document.querySelector("#shared")!
    .parentElement as HTMLElement
  expect(sharedWrapper.style.display).not.toBe("none")

  const input = document.querySelector<HTMLInputElement>(
    '[aria-label="过滤标签"]'
  )!
  input.value = "TOPIC-0"
  input.dispatchEvent(new Event("input", { bubbles: true }))

  expect(sharedWrapper.style.display).toBe("none")
  const topicSection = document.querySelector("#topic-0")!
  expect(topicSection.querySelector("h3")?.textContent).toBe("Entry 0")
  const topicWrapper = topicSection.parentElement as HTMLElement
  expect(topicWrapper.style.display).not.toBe("none")
  const topicLink = document.querySelector<HTMLElement>('a[href="#topic-0"]')!
  expect(topicLink.style.display).not.toBe("none")
  expect(document.querySelector("[data-tag-count]")?.textContent).toBe(
    "1 个主题"
  )
  expect(
    (document.querySelector("[data-tag-empty]") as HTMLElement).style.display
  ).toBe("none")

  input.value = "no-such-tag"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  expect(document.querySelector("[data-tag-count]")?.textContent).toBe(
    "0 个主题"
  )
  expect(
    (document.querySelector("[data-tag-empty]") as HTMLElement).style.display
  ).toBe("")
  expect(
    (document.querySelector("[data-tag-sections]") as HTMLElement).style.display
  ).toBe("none")

  const clearBtn = document.querySelector<HTMLButtonElement>(
    '[aria-label="清空标签过滤"]'
  )!
  clearBtn.click()
  expect(input.value).toBe("")
  expect(document.querySelectorAll("#shared h3")).toHaveLength(15)
  expect(document.querySelector("[data-tag-count]")?.textContent).toBe(
    "16 个主题"
  )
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

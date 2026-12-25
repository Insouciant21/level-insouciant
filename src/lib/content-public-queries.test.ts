import { beforeEach, expect, it, vi } from "vitest"

import {
  getAllArticles,
  getArticlePagination,
  getRelatedArticles,
  searchArticles,
} from "./content"

const db = vi.hoisted(() => ({
  article: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  $transaction: vi.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
}))

vi.mock("@/lib/prisma", () => ({ prisma: db }))

const row = {
  archiveNumber: 2n,
  slug: "current",
  title: "Title",
  desc: "Description",
  publishedAt: new Date("2026-08-04T00:00:00Z"),
  tags: ["博客"],
  category: "Notes",
  cover: null,
  draft: false,
}
const orderBy = [{ publishedAt: "desc" }, { archiveNumber: "desc" }]

beforeEach(() => {
  vi.clearAllMocks()
  db.article.findMany.mockResolvedValue([row])
  db.$queryRaw.mockResolvedValue([])
})

it("seeks the closest public article in each direction even on tied dates", async () => {
  db.$queryRaw.mockResolvedValue([
    { ...row, direction: "next", archiveNumber: 1n, slug: "older" },
    { ...row, direction: "previous", archiveNumber: 3n, slug: "newer" },
  ])
  expect(await getArticlePagination(row.slug)).toMatchObject({
    previous: { slug: "newer" },
    next: { slug: "older" },
  })
  expect(db.article.findMany).not.toHaveBeenCalled()
  const sql = db.$queryRaw.mock.calls[0][0].text.replace(/\s+/g, " ")
  expect(sql).toContain('("publishedAt", "archiveNumber") >')
  expect(sql).toContain('("publishedAt", "archiveNumber") <')
  expect(sql).toContain(
    'ORDER BY "publishedAt" ASC, "archiveNumber" ASC LIMIT 1'
  )
  expect(sql).toContain(
    'ORDER BY "publishedAt" DESC, "archiveNumber" DESC LIMIT 1'
  )
  expect(sql.match(/"draft" = false/g)).toHaveLength(3)
})

it("distinguishes missing or draft articles from an only public article", async () => {
  expect(await getArticlePagination("missing")).toBeNull()
  db.$queryRaw.mockResolvedValue([{ direction: null }])
  expect(await getArticlePagination(row.slug)).toEqual({
    previous: null,
    next: null,
  })
})

it("leaves the older side empty at the end of the list", async () => {
  db.$queryRaw.mockResolvedValue([{ ...row, direction: "previous" }])
  expect(await getArticlePagination("oldest")).toMatchObject({
    previous: { slug: row.slug, date: row.publishedAt.toISOString() },
    next: null,
  })
})

it("limits related summaries in the database using the list order", async () => {
  const [article] = await getAllArticles()
  expect(db.article.findMany.mock.calls[0][0].orderBy).toEqual(orderBy)
  await getRelatedArticles(article, 3)
  expect(db.article.findMany.mock.calls[1][0]).toMatchObject({
    where: {
      draft: false,
      slug: { not: row.slug },
      OR: [{ category: row.category }, { tags: { hasSome: row.tags } }],
    },
    orderBy,
    take: 3,
  })
})

it.each(["中", "博客", " Astro "])(
  "keeps all search paths for %s",
  async (query) => {
    db.$queryRaw.mockResolvedValue([row])
    expect(await searchArticles(query)).toMatchObject([{ slug: row.slug }])
    const { text, values } = db.$queryRaw.mock.calls[0][0]
    expect(values).toContain(query.trim().toLowerCase())
    expect(text).toContain("ILIKE")
    expect(text).toContain("@@")
    expect(text).toContain('similarity("searchDocument",')
    expect(text).toContain("> 0.05")
    expect(text).toContain(
      '"rank" DESC, "similarity" DESC, "publishedAt" DESC, "archiveNumber" DESC'
    )
    if (query.trim().length >= 3) {
      expect(text).toContain('"searchDocument" % ')
      expect(db.$executeRaw.mock.calls[0][0].text).toContain(
        "SET LOCAL pg_trgm.similarity_threshold = 0.05"
      )
      expect(db.$transaction).toHaveBeenCalledOnce()
    } else {
      expect(db.$transaction).not.toHaveBeenCalled()
    }
  }
)

it("skips blank searches", async () => {
  expect(await searchArticles("  ")).toEqual([])
  expect(db.$queryRaw).not.toHaveBeenCalled()
})

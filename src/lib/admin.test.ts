import { afterEach, expect, it, vi } from "vitest"
import { prisma } from "@/lib/prisma"
import { load } from "@/server/pages/admin-dashboard-index"
import { load as loadStats } from "@/server/pages/admin-stats-index"

vi.mock("@/lib/content-admin", () => ({
  getManagedArticles: vi.fn(async () => [
    { slug: "a", title: "Z", draft: true, tags: ["x"] },
    { slug: "b", title: "B", draft: false, tags: ["x", "y"] },
  ]),
}))
vi.mock("@/lib/prisma", () => {
  const group = (articleSlug: string, count: number, status?: string) => ({
    articleSlug,
    status,
    _count: { _all: count },
  })
  return {
    prisma: {
      pageView: {
        groupBy: vi.fn(async () => [group("b", 5), group("old", 3)]),
      },
      articleLike: { groupBy: vi.fn(async () => [group("a", 2)]) },
      comment: {
        groupBy: vi.fn(async () => [
          group("a", 1, "APPROVED"),
          group("b", 2, "APPROVED"),
          group("b", 4, "HIDDEN"),
        ]),
      },
      user: { count: vi.fn(async () => 7) },
    },
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it("shares one aggregation per metric and includes historical slugs in totals", async () => {
  vi.stubEnv("DATABASE_URL", "mock")
  const { overview, drafts, topArticles } = await load()
  expect(overview).toEqual({
    publishedCount: 1,
    draftCount: 1,
    tagsCount: 2,
    totalViews: 8,
    totalLikes: 2,
    totalComments: 3,
    hiddenComments: 4,
    usersCount: 7,
  })
  expect(topArticles).toMatchObject([
    { slug: "b", views: 5, comments: 2, hiddenComments: 4 },
    { slug: "a", likes: 2, comments: 1 },
  ])
  expect(drafts).toEqual([topArticles[1]])
  for (const model of [prisma.pageView, prisma.articleLike, prisma.comment])
    expect(model.groupBy).toHaveBeenCalledTimes(1)
})

it("skips user counts on the stats page", async () => {
  vi.stubEnv("DATABASE_URL", "mock")
  await loadStats()
  expect(prisma.user.count).not.toHaveBeenCalled()
})

it("keeps article metadata without a database", async () => {
  vi.stubEnv("DATABASE_URL", "")
  expect((await load()).topArticles.map((item) => item.slug)).toEqual([
    "a",
    "b",
  ])
  expect((await load()).overview).toMatchObject({
    draftCount: 1,
    totalViews: 0,
    usersCount: 0,
  })
  expect(prisma.pageView.groupBy).not.toHaveBeenCalled()
})

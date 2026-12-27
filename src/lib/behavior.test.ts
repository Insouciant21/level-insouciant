import { afterEach, expect, it, vi } from "vitest"
import { GET, POST } from "@/pages/api/articles/[slug]/engagement"
import { GET as getComments } from "@/pages/api/articles/[slug]/comments"
import { POST as legacyView } from "@/pages/api/articles/[slug]/engagement/view"

const db = vi.hoisted(() => ({
  pageView: {
    createMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(async () => 7),
  },
  articleLike: {
    count: vi.fn(async () => 2),
    findUnique: vi.fn(async () => ({ id: "like" })),
  },
  comment: { count: vi.fn(async () => 4) },
  $queryRaw: vi.fn(),
}))
vi.mock("@/lib/prisma", () => ({ prisma: db }))
vi.mock("@/lib/auth", () => ({
  getCurrentUser: async () => ({ id: "account" }),
  getUserDisplayName: () => "reader",
}))
vi.mock("@/lib/content", () => ({ isArticlePublished: async () => true }))
vi.mock("@/lib/behavior-session", () => ({
  getOrCreateBehaviorViewerId: async () => ({
    viewerId: crypto.randomUUID(),
    isNew: true,
  }),
  attachBehaviorViewerCookie: (r: Response) => r,
}))
const params = { slug: "post" }
const request = new Request("https://example.org/", {
  method: "POST",
  headers: { "Idempotency-Key": "a".repeat(32) },
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it("reuses the insert key even if the cookie response was lost", async () => {
  vi.stubEnv("DATABASE_URL", "mock")
  db.pageView.count.mockRejectedValueOnce(new Error("lost"))
  expect((await POST({ request, params })).status).toBe(503)
  const response = await POST({ request, params })
  expect(await response.json()).toEqual({
    viewRecorded: true,
    views: 7,
    likes: 2,
    likedByViewer: true,
    commentsCount: 4,
    isAuthenticated: true,
    currentUserName: "reader",
  })
  const [a, b] = db.pageView.createMany.mock.calls
  expect(a[0].skipDuplicates).toBe(true)
  expect(a[0].data.id).toBeTruthy()
  expect(a[0].data.id).toEqual(b[0].data.id)
  expect(a[0].data.viewerId).not.toBe(b[0].data.viewerId)
  expect(db.pageView.count).toHaveBeenCalledTimes(2)
})
it("retains read-only GET and unkeyed legacy view", async () => {
  vi.stubEnv("DATABASE_URL", "mock")
  const req = new Request("https://example.org/")
  expect((await GET({ params })).status).toBe(200)
  expect((await POST({ request: req, params })).status).toBe(400)
  expect(db.pageView.createMany).not.toHaveBeenCalled()
  expect(db.pageView.create).not.toHaveBeenCalled()
  expect(await (await legacyView({ params })).json()).toEqual({ views: 7 })
})
it("paginates by root and rejects corrupt cursors", async () => {
  vi.stubEnv("DATABASE_URL", "mock")
  const row = (id: string, parentId: string | null) => ({
    id,
    parentId,
    authorName: id,
    createdAt: new Date(1000),
    content: id,
    hasMore: true,
  })
  db.$queryRaw
    .mockResolvedValueOnce([row("a", null), row("b", "a"), row("c", "b")])
    .mockResolvedValueOnce([])
  const read = (query: string) =>
    getComments({
      request: new Request("https://example.org/?limit=1" + query),
      params,
    })
  expect((await read("&cursor=invalid")).status).toBe(400)
  const page = await (await read("")).json()
  expect(page.comments[0].replies[0].replies[0].replyToAuthorName).toBe("b")
  expect(page.nextCursor).toBeTruthy()
  expect(
    await (await read("&cursor=" + encodeURIComponent(page.nextCursor))).json()
  ).toEqual({ comments: [], nextCursor: null })
})

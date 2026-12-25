// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"

import { ArticleEngagementPanel } from "@/components/blog/article-engagement-panel"
import { QueryProvider } from "@/components/providers/query-provider"

vi.mock("@/components/ui/message-provider", () => ({
  useMessage: () => ({ showMessage: vi.fn() }),
}))

const nativeFetch = globalThis.fetch
const server = setupServer()
let interceptedFetch: typeof fetch

const initialSnapshot = {
  views: 42,
  likes: 3,
  commentsCount: 0,
  likedByViewer: false,
  isAuthenticated: true,
  currentUserName: "Test User",
}

const initialComments = {
  comments: [],
}

function renderPanel() {
  return render(
    <QueryProvider>
      <ArticleEngagementPanel slug="test-article" />
    </QueryProvider>
  )
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" })
  interceptedFetch = globalThis.fetch
})

beforeEach(() => {
  sessionStorage.clear()
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input), "http://localhost")
    return interceptedFetch(url, init)
  }

  server.use(
    http.get("http://localhost/api/articles/test-article/engagement", () =>
      HttpResponse.json(initialSnapshot)
    ),
    http.get("http://localhost/api/articles/test-article/comments", () =>
      HttpResponse.json(initialComments)
    ),
    http.post("http://localhost/api/articles/test-article/engagement", () =>
      HttpResponse.json({ ...initialSnapshot, views: 43, viewRecorded: true })
    )
  )
})

afterEach(() => {
  cleanup()
  server.resetHandlers()
  globalThis.fetch = interceptedFetch
})

afterAll(() => {
  server.close()
  globalThis.fetch = nativeFetch
})

describe("ArticleEngagementPanel", () => {
  it("caches engagement and comments while the query provider stays mounted", async () => {
    let engagementCalls = 0
    let reads = 0
    let commentsCalls = 0

    server.use(
      http.get("http://localhost/api/articles/test-article/engagement", () => {
        reads += 1
        return HttpResponse.json(initialSnapshot)
      }),
      http.post("http://localhost/api/articles/test-article/engagement", () => {
        engagementCalls += 1
        return HttpResponse.json({
          ...initialSnapshot,
          views: 43,
          viewRecorded: true,
        })
      }),
      http.get("http://localhost/api/articles/test-article/comments", () => {
        commentsCalls += 1
        return HttpResponse.json(initialComments)
      })
    )

    function Harness({ visible }: { visible: boolean }) {
      return (
        <QueryProvider>
          {visible ? <ArticleEngagementPanel slug="test-article" /> : null}
        </QueryProvider>
      )
    }

    const view = render(<Harness visible />)
    await screen.findByLabelText("阅读次数：43")

    view.rerender(<Harness visible={false} />)
    view.rerender(<Harness visible />)
    await screen.findByLabelText("阅读次数：43")

    expect(reads).toBe(0)
    expect(engagementCalls).toBe(1)
    expect(commentsCalls).toBe(1)
  })

  it("renders comments before likes in the engagement summary", async () => {
    sessionStorage.setItem("level-insouciant:viewed:test-article", "1")
    renderPanel()

    const views = await screen.findByLabelText("阅读次数：42")
    const comments = await screen.findByLabelText("评论数：0")
    const likes = await screen.findByRole("button", { name: "点赞数：3" })

    expect(views.textContent).toBe("42")
    expect(comments.textContent).toBe("0")
    expect(likes.textContent).toBe("3")
    expect(screen.queryByText(/\d+ 次阅读|\d+ 条评论|\d+ 次点赞/)).toBeNull()
    expect(
      views.compareDocumentPosition(comments) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      comments.compareDocumentPosition(likes) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("updates the like snapshot and inserts a newly returned comment", async () => {
    server.use(
      http.post(
        "http://localhost/api/articles/test-article/engagement/like",
        () => HttpResponse.json({ likes: 4, likedByViewer: true })
      ),
      http.post("http://localhost/api/articles/test-article/comments", () =>
        HttpResponse.json(
          {
            comment: {
              id: "comment-1",
              authorName: "Test User",
              content: "A new comment",
              createdAt: "2026-08-02T00:00:00.000Z",
              parentId: null,
              replyToAuthorName: null,
              replies: [],
            },
          },
          { status: 201 }
        )
      )
    )

    renderPanel()
    const likeButton = await screen.findByRole("button", { name: "点赞数：3" })
    fireEvent.click(likeButton)
    await screen.findByRole("button", { name: "点赞数：4" })

    fireEvent.change(screen.getByLabelText("评论内容"), {
      target: { value: "A new comment" },
    })
    fireEvent.click(screen.getByRole("button", { name: "提交评论" }))

    await screen.findByText("A new comment")
    expect(screen.queryByText(/条已加载/)).toBeNull()
  })

  it("maps a 401 like response to the existing login message", async () => {
    server.use(
      http.post(
        "http://localhost/api/articles/test-article/engagement/like",
        () => HttpResponse.json({ error: "AUTH_REQUIRED" }, { status: 401 })
      )
    )

    renderPanel()
    fireEvent.click(await screen.findByRole("button", { name: "点赞数：3" }))

    await waitFor(() => {
      expect(screen.getByText("请先登录，再进行点赞。")).toBeTruthy()
    })
  })
})

it("reuses the pending key on retry and marks only success", async () => {
  const keys: (string | null)[] = []
  const marker = "level-insouciant:viewed:test-article"
  server.use(
    http.post(
      "http://localhost/api/articles/test-article/engagement",
      ({ request }) => {
        keys.push(request.headers.get("Idempotency-Key"))
        expect(sessionStorage.getItem(marker)).not.toBe("1")
        return keys.length === 1
          ? new HttpResponse(null, { status: 503 })
          : HttpResponse.json({ ...initialSnapshot, viewRecorded: true })
      }
    )
  )
  renderPanel()
  await screen.findByLabelText("阅读次数：42", {}, { timeout: 3000 })
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0]])
  expect(sessionStorage.getItem(marker)).toBe("1")
})

it("appends older threads and keeps nested replies", async () => {
  const comment = (id: string) => ({
    id,
    content: id,
    authorName: "reader",
    createdAt: "2026-08-02T00:00:00Z",
    replies: [],
  })
  server.use(
    http.get(
      "http://localhost/api/articles/test-article/comments",
      ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("cursor") === "older"
            ? { comments: [comment("second")], nextCursor: null }
            : {
                comments: [
                  { ...comment("first"), replies: [comment("child")] },
                ],
                nextCursor: "older",
              }
        )
    )
  )
  renderPanel()
  fireEvent.click(await screen.findByText("加载更多评论"))
  await screen.findByText("second")
  expect(screen.getByText("child")).toBeTruthy()
  expect(screen.queryByText("加载更多评论")).toBeNull()
  server.use(
    http.post("http://localhost/api/articles/test-article/comments", () =>
      HttpResponse.json({
        comment: { ...comment("new reply"), parentId: "second" },
      })
    )
  )
  const second = screen.getByText("second").closest("article")!
  fireEvent.click(within(second).getByText("回复"))
  fireEvent.change(within(second).getByRole("textbox"), {
    target: { value: "reply" },
  })
  fireEvent.click(within(second).getByText("发送回复"))
  await within(second).findByText("new reply")
  expect(screen.getByText("first")).toBeTruthy()
})

it("replaces an outstanding first page after a comment is saved", async () => {
  const first = Promise.withResolvers<void>()
  const comment = {
    id: "saved",
    content: "Saved while loading",
    authorName: "Test User",
    createdAt: "2026-08-02T00:00:00.000Z",
    parentId: null,
    replyToAuthorName: null,
    replies: [],
  }
  let reads = 0
  const path = "http://localhost/api/articles/test-article/comments"
  server.use(
    http.get(path, async () => {
      if (++reads === 1) {
        await first.promise
        return HttpResponse.json(initialComments)
      }
      return HttpResponse.json({ comments: [comment], nextCursor: null })
    }),
    http.post(path, () => HttpResponse.json({ comment }, { status: 201 }))
  )
  renderPanel()
  await screen.findByLabelText("阅读次数：43")
  fireEvent.change(screen.getByLabelText("评论内容"), {
    target: { value: comment.content },
  })
  fireEvent.click(screen.getByRole("button", { name: "提交评论" }))
  await screen.findByLabelText("评论数：1")
  first.resolve()
  await screen.findByText(comment.content)
  expect(reads).toBe(2)
})

it("does not duplicate a comment already present in a racing GET", async () => {
  const comment = {
    id: "saved",
    content: "Already visible",
    authorName: "Test User",
    createdAt: "2026-08-02T00:00:00.000Z",
    parentId: null,
    replyToAuthorName: null,
    replies: [],
  }
  const path = "http://localhost/api/articles/test-article/comments"
  server.use(
    http.get(path, () =>
      HttpResponse.json({ comments: [comment], nextCursor: null })
    ),
    http.post(path, () => HttpResponse.json({ comment }, { status: 201 }))
  )
  renderPanel()
  await screen.findByText(comment.content)
  fireEvent.change(await screen.findByLabelText("评论内容"), {
    target: { value: comment.content },
  })
  fireEvent.click(screen.getByRole("button", { name: "提交评论" }))
  await screen.findByLabelText("评论数：1")
  expect(screen.getAllByText(comment.content)).toHaveLength(1)
})

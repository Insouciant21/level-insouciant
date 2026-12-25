import * as React from "react"
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import type { PublicComment as Comment } from "@/lib/behavior"
import Link from "@/lib/navigation"
import { Eye, Heart, MessageSquare, SendHorizonal } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { useMessage } from "@/components/ui/message-provider"
import { Textarea } from "@/components/ui/textarea"

type ArticleEngagementPanelProps = {
  slug: string
}

type EngagementSnapshot = {
  views: number
  likes: number
  commentsCount: number
  likedByViewer: boolean
  isAuthenticated: boolean
  currentUserName: string | null
}

type CommentPage = { comments: Comment[]; nextCursor: string | null }

const outlineActionClass =
  "border-[#73766f]/55 bg-[#d9d1ad]/58 text-foreground shadow-[inset_0_1px_0_rgba(255,252,225,0.22),0_12px_22px_-20px_rgba(0,0,0,0.3)] hover:border-foreground/28 hover:bg-[#c6bd99]/72"
const primaryActionClass =
  "border-primary/65 bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgba(255,252,225,0.22),0_12px_24px_-20px_rgba(0,0,0,0.3)] hover:border-primary/80 hover:bg-primary/85"
const fieldTextareaClass =
  "field-textarea border-[#73766f]/55 bg-[#eee9d6]/70 text-foreground placeholder:text-muted-foreground/80 focus:border-foreground/45 focus:bg-[#eee9d6]/90"
const engagementPanelClass = "public-summary-panel"
const engagementCardClass = "public-summary-card"
const engagementChipClass =
  "public-summary-chip gap-2 border-[#73766f]/55 px-3 py-1.5 text-[0.68rem] font-medium uppercase tracking-[0.2em] text-foreground shadow-[inset_0_1px_0_rgba(255,252,225,0.2),0_10px_20px_-20px_rgba(0,0,0,0.28)]"

type CommentCardProps = {
  comment: Comment
  canReply: boolean
  activeReplyId: string | null
  replyContent: string
  replyPending: boolean
  replyError: string | null
  onReplyStart: (commentId: string) => void
  onReplyCancel: () => void
  onReplyContentChange: (value: string) => void
  onReplySubmit: (commentId: string) => void
}

const commentDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
})

function insertComment(
  data: InfiniteData<CommentPage>,
  incoming: Comment
): InfiniteData<CommentPage> {
  const pages = [...data.pages]
  if (!incoming.parentId) {
    if (
      pages.some((page) =>
        page.comments.some((item) => item.id === incoming.id)
      )
    )
      return data
    pages[0] = { ...pages[0], comments: [incoming, ...pages[0].comments] }
  } else {
    for (const [index, page] of pages.entries()) {
      const [comments, inserted] = insertReply(
        page.comments,
        incoming.parentId,
        incoming
      )
      if (inserted) {
        pages[index] = { ...page, comments }
        break
      }
    }
  }
  return { ...data, pages }
}

function insertReply(
  comments: Comment[],
  parentId: string,
  incoming: Comment
): [Comment[], boolean] {
  let inserted = false

  const nextComments = comments.map((comment) => {
    if (comment.id === parentId) {
      inserted = true
      if (comment.replies.some((reply) => reply.id === incoming.id))
        return comment
      return {
        ...comment,
        replies: [...comment.replies, incoming],
      }
    }

    const [nextReplies, replyInserted] = insertReply(
      comment.replies,
      parentId,
      incoming
    )

    if (!replyInserted) {
      return comment
    }

    inserted = true
    return {
      ...comment,
      replies: nextReplies,
    }
  })

  return [nextComments, inserted]
}

function getCommentErrorMessage(error: unknown) {
  if (error instanceof Error) {
    if (error.message === "AUTH_REQUIRED") {
      return "请先登录，再发表评论。"
    }

    if (error.message === "DATABASE_NOT_CONFIGURED") {
      return "数据库还没有配置好，评论暂时无法提交。"
    }

    if (error.message === "INVALID_REPLY_TARGET") {
      return "这条评论当前无法回复，请刷新页面后再试。"
    }

    if (error.message === "INVALID_COMMENT") {
      return "评论内容不能为空，请补充后再提交。"
    }
  }

  return "评论提交失败，请检查内容后重试。"
}

const EMPTY_ENGAGEMENT_SNAPSHOT: EngagementSnapshot = {
  views: 0,
  likes: 0,
  commentsCount: 0,
  likedByViewer: false,
  isAuthenticated: false,
  currentUserName: null,
}

type CommentSubmission = {
  content: string
  parentId?: string | null
}

type LikePayload = {
  likes: number
  likedByViewer: boolean
}

function engagementQueryKey(slug: string) {
  return ["article-engagement", slug] as const
}

function commentsQueryKey(slug: string) {
  return ["article-comments", slug] as const
}

// Keep pending tokens across reloads, and across remounts when storage is blocked.
const volatileViews = new Map<string, string>()

function saveView(key: string, value: string) {
  try {
    window.sessionStorage.setItem(key, value)
    volatileViews.delete(key)
  } catch {
    volatileViews.set(key, value)
  }
}

function viewToken(key: string) {
  let value = volatileViews.get(key)
  if (!value) {
    try {
      value = window.sessionStorage.getItem(key) ?? undefined
    } catch {
      // Use the in-memory fallback.
    }
  }
  if (value === "1") return null
  if (value && /^pending:[0-9a-f]{32}$/.test(value)) return value.slice(8)
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")
  saveView(key, "pending:" + token)
  return token
}

async function fetchEngagement(slug: string): Promise<EngagementSnapshot> {
  const key = `level-insouciant:viewed:${slug}`
  const token = viewToken(key)
  const response = await fetch(`/api/articles/${slug}/engagement`, {
    cache: "no-store",
    ...(token ? { method: "POST", headers: { "Idempotency-Key": token } } : {}),
  })
  if (!response.ok) throw new Error("ENGAGEMENT_FAILED")
  const snapshot = (await response.json()) as EngagementSnapshot & {
    viewRecorded?: boolean
  }
  if (token && snapshot.viewRecorded === true) saveView(key, "1")
  return snapshot
}

async function fetchComments(
  slug: string,
  cursor: string | null
): Promise<CommentPage> {
  const query = new URLSearchParams({ limit: "10" })
  if (cursor) query.set("cursor", cursor)
  const response = await fetch(`/api/articles/${slug}/comments?${query}`, {
    cache: "no-store",
  })
  if (!response.ok) throw new Error("COMMENTS_FAILED")
  return response.json()
}

async function toggleLike(slug: string): Promise<LikePayload> {
  const response = await fetch(`/api/articles/${slug}/engagement/like`, {
    method: "POST",
  })

  if (!response.ok) {
    if (response.status === 401) {
      throw new Error("AUTH_REQUIRED")
    }

    throw new Error("LIKE_FAILED")
  }

  return (await response.json()) as LikePayload
}

async function submitComment(
  slug: string,
  input: CommentSubmission
): Promise<{ comment: Comment }> {
  const response = await fetch(`/api/articles/${slug}/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: string
    } | null

    if (response.status === 401) {
      throw new Error("AUTH_REQUIRED")
    }

    if (payload?.error) {
      throw new Error(payload.error)
    }

    if (response.status === 503) {
      throw new Error("DATABASE_NOT_CONFIGURED")
    }

    throw new Error("COMMENT_FAILED")
  }

  return (await response.json()) as { comment: Comment }
}

function CommentCard({
  comment,
  canReply,
  activeReplyId,
  replyContent,
  replyPending,
  replyError,
  onReplyStart,
  onReplyCancel,
  onReplyContentChange,
  onReplySubmit,
}: CommentCardProps) {
  const isReplying = activeReplyId === comment.id

  return (
    <article className={`${engagementCardClass} px-5 py-4`}>
      <div className="flex flex-col gap-2.5 border-b border-border/55 pb-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          <p className="font-mono text-xs font-semibold tracking-[0.16em] text-foreground uppercase">
            {comment.authorName}
          </p>
          <span className="font-mono text-[0.65rem] tracking-[0.14em] text-muted-foreground uppercase">
            {comment.replyToAuthorName
              ? `// Reply To ${comment.replyToAuthorName}`
              : "// Field Entry"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <time
            dateTime={comment.createdAt}
            className="font-mono text-xs text-muted-foreground"
          >
            {commentDate.format(new Date(comment.createdAt))}
          </time>
          {canReply ? (
            isReplying ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className={outlineActionClass}
                onClick={onReplyCancel}
              >
                取消回复
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className={outlineActionClass}
                onClick={() => onReplyStart(comment.id)}
              >
                回复
              </Button>
            )
          ) : null}
        </div>
      </div>

      <p className="mt-3.5 text-sm leading-7 break-words whitespace-pre-line text-foreground/84">
        {comment.content}
      </p>

      {isReplying ? (
        <form
          method="post"
          className="mt-4 grid gap-3 border-t border-border/55 pt-4"
          onSubmit={(event) => {
            event.preventDefault()
            void onReplySubmit(comment.id)
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor={`reply-${comment.id}`} className="text-foreground">
              回复 {comment.authorName}
            </Label>
            <Textarea
              id={`reply-${comment.id}`}
              value={replyContent}
              onChange={(event) => onReplyContentChange(event.target.value)}
              maxLength={2000}
              rows={3}
              placeholder={`回复 ${comment.authorName}...`}
              className={fieldTextareaClass}
            />
          </div>

          {replyError ? (
            <div className="border-l-2 border-destructive bg-destructive/8 px-4 py-2.5 text-sm text-destructive">
              {replyError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <span className={engagementChipClass}>
              {replyContent.length}/2000
            </span>
            <Button
              type="submit"
              size="sm"
              className={primaryActionClass}
              disabled={replyPending}
            >
              <SendHorizonal className="size-4" />
              {replyPending ? "提交中..." : "发送回复"}
            </Button>
          </div>
        </form>
      ) : null}

      {comment.replies.length > 0 ? (
        <div className="mt-4 grid gap-2.5 border-l-2 border-primary/35 pl-4 sm:pl-5">
          {comment.replies.map((reply) => (
            <CommentCard
              key={reply.id}
              comment={reply}
              canReply={canReply}
              activeReplyId={activeReplyId}
              replyContent={replyContent}
              replyPending={replyPending}
              replyError={replyError}
              onReplyStart={onReplyStart}
              onReplyCancel={onReplyCancel}
              onReplyContentChange={onReplyContentChange}
              onReplySubmit={onReplySubmit}
            />
          ))}
        </div>
      ) : null}
    </article>
  )
}

function ArticleEngagementPanel({ slug }: ArticleEngagementPanelProps) {
  const { showMessage } = useMessage()
  const queryClient = useQueryClient()
  const [content, setContent] = React.useState("")
  const [replyContent, setReplyContent] = React.useState("")
  const [activeReplyId, setActiveReplyId] = React.useState<string | null>(null)
  const [commentError, setCommentError] = React.useState<string | null>(null)
  const [replyError, setReplyError] = React.useState<string | null>(null)

  const engagementQuery = useQuery({
    queryKey: engagementQueryKey(slug),
    queryFn: () => fetchEngagement(slug),
    retry: 1,
    retryDelay: 500,
  })
  const commentsQuery = useInfiniteQuery({
    queryKey: commentsQueryKey(slug),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => fetchComments(slug, pageParam),
    getNextPageParam: (page) => page.nextCursor,
  })

  const snapshot = engagementQuery.data ?? EMPTY_ENGAGEMENT_SNAPSHOT
  const comments = React.useMemo(
    () => commentsQuery.data?.pages.flatMap((page) => page.comments) ?? [],
    [commentsQuery.data]
  )
  const loading = engagementQuery.isPending

  function addComment(comment: Comment) {
    const queryKey = commentsQueryKey(slug)
    // Invalidation alone can reuse a first page read started before the write.
    const cancelled = queryClient.cancelQueries({ queryKey })
    if (!queryClient.getQueryData(queryKey)) {
      void cancelled.then(() => queryClient.invalidateQueries({ queryKey }))
    } else {
      queryClient.setQueryData<InfiniteData<CommentPage>>(
        queryKey,
        (current) => current && insertComment(current, comment)
      )
    }
    queryClient.setQueryData<EngagementSnapshot>(
      engagementQueryKey(slug),
      (current) =>
        current && { ...current, commentsCount: current.commentsCount + 1 }
    )
  }

  const likeMutation = useMutation<LikePayload, Error>({
    mutationFn: () => toggleLike(slug),
    onSuccess: (payload) => {
      queryClient.setQueryData<EngagementSnapshot>(
        engagementQueryKey(slug),
        (current) => ({
          ...(current ?? EMPTY_ENGAGEMENT_SNAPSHOT),
          likes: payload.likes,
          likedByViewer: payload.likedByViewer,
        })
      )
      showMessage({
        title: payload.likedByViewer ? "已记录点赞" : "已取消点赞",
        description: "互动数据已经同步。",
        tone: payload.likedByViewer ? "success" : "info",
      })
    },
    onError: (likeError) => {
      if (likeError.message === "AUTH_REQUIRED") {
        const message = "请先登录，再进行点赞。"
        setCommentError(message)
        showMessage({
          title: "互动未发送",
          description: message,
          tone: "warning",
        })
      } else {
        const message = "点赞失败，请稍后再试。"
        setCommentError(message)
        showMessage({
          title: "互动失败",
          description: message,
          tone: "error",
        })
      }
    },
  })

  const commentMutation = useMutation<
    { comment: Comment },
    Error,
    CommentSubmission
  >({
    mutationFn: (input) => submitComment(slug, input),
    onSuccess: (payload) => {
      addComment(payload.comment)
      setContent("")
      showMessage({
        title: "评论已提交",
        description: "评论已经写入当前文章的互动记录。",
        tone: "success",
      })
    },
    onError: (submitError) => {
      const message = getCommentErrorMessage(submitError)
      setCommentError(message)
      showMessage({
        title: "评论未提交",
        description: message,
        tone: "error",
      })
    },
  })

  const replyMutation = useMutation<
    { comment: Comment },
    Error,
    CommentSubmission
  >({
    mutationFn: (input) => submitComment(slug, input),
    onSuccess: (payload) => {
      addComment(payload.comment)
      setReplyContent("")
      setActiveReplyId(null)
      showMessage({
        title: "回复已提交",
        description: "回复已经加入当前评论线程。",
        tone: "success",
      })
    },
    onError: (submitError) => {
      const message = getCommentErrorMessage(submitError)
      setReplyError(message)
      showMessage({
        title: "回复未提交",
        description: message,
        tone: "error",
      })
    },
  })

  async function handleToggleLike() {
    if (!snapshot.isAuthenticated) {
      const message = "请先登录，再进行点赞。"
      setCommentError(message)
      showMessage({
        title: "互动未发送",
        description: message,
        tone: "warning",
      })
      return
    }

    setCommentError(null)
    setReplyError(null)
    likeMutation.mutate()
  }

  function handleSubmitComment(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    setCommentError(null)
    commentMutation.mutate({ content })
  }

  function handleSubmitReply(commentId: string) {
    setReplyError(null)
    replyMutation.mutate({
      content: replyContent,
      parentId: commentId,
    })
  }

  const loginHref = `/login?next=${encodeURIComponent(`/articles/${slug}#article-engagement`)}`

  return (
    <section
      id="article-engagement"
      className={`${engagementPanelClass} mx-auto w-full max-w-4xl scroll-mt-28 px-5 py-6 sm:px-8 sm:py-8`}
    >
      <div className="flex flex-col gap-4 border-b border-border/70 pb-5 md:flex-row md:items-end md:justify-between">
        <div>
          <p className="utility-kicker">Engagement</p>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight text-foreground">
            互动记录
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            className={engagementChipClass}
            role="status"
            title="阅读次数"
            aria-label={`阅读次数：${loading ? "加载中" : snapshot.views}`}
          >
            <span className="inline-flex items-center gap-2">
              <Eye
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <span aria-hidden="true">{loading ? "..." : snapshot.views}</span>
            </span>
          </div>

          <div
            className={engagementChipClass}
            role="status"
            title="评论数"
            aria-label={`评论数：${loading ? "加载中" : snapshot.commentsCount}`}
          >
            <span className="inline-flex items-center gap-2">
              <MessageSquare
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <span aria-hidden="true">
                {loading ? "..." : snapshot.commentsCount}
              </span>
            </span>
          </div>

          {snapshot.isAuthenticated ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              title="点赞支持"
              className={
                snapshot.likedByViewer ? primaryActionClass : outlineActionClass
              }
              disabled={likeMutation.isPending}
              aria-label={`点赞数：${snapshot.likes}`}
              onClick={() => {
                void handleToggleLike()
              }}
            >
              <Heart className="size-4" aria-hidden="true" />
              <span aria-hidden="true">{snapshot.likes}</span>
            </Button>
          ) : (
            <div
              className={engagementChipClass}
              role="status"
              title="点赞数"
              aria-label={`点赞数：${loading ? "加载中" : snapshot.likes}`}
            >
              <span className="inline-flex items-center gap-2">
                <Heart
                  className="size-4 text-muted-foreground"
                  aria-hidden="true"
                />
                <span aria-hidden="true">
                  {loading ? "..." : snapshot.likes}
                </span>
              </span>
            </div>
          )}
        </div>
      </div>

      <div className="mt-6 grid gap-6">
        {engagementQuery.isLoadingError ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => void engagementQuery.refetch()}
          >
            互动数据加载失败，点击重试
          </Button>
        ) : snapshot.isAuthenticated ? (
          <div className={`${engagementCardClass} px-5 py-5`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/55 pb-3.5">
              <div>
                <p className="utility-kicker">Transmission</p>
                <h3 className="mt-1.5 text-lg font-semibold tracking-tight text-foreground">
                  写一条评论
                </h3>
              </div>
              <p className="font-mono text-xs text-muted-foreground">
                当前身份：{snapshot.currentUserName ?? "已登录用户"}
              </p>
            </div>

            <form
              method="post"
              className="mt-4 grid gap-4"
              onSubmit={handleSubmitComment}
            >
              <div className="grid gap-2">
                <Label htmlFor="article-comment" className="text-foreground">
                  评论内容
                </Label>
                <Textarea
                  id="article-comment"
                  value={content}
                  onChange={(event) => {
                    setContent(event.target.value)
                    if (commentError) {
                      setCommentError(null)
                    }
                  }}
                  maxLength={2000}
                  rows={4}
                  placeholder="欢迎分享你的想法、问题或者补充。"
                  className={fieldTextareaClass}
                />
              </div>

              {commentError ? (
                <div className="border-l-2 border-destructive bg-destructive/8 px-4 py-2.5 text-sm text-destructive">
                  {commentError}
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-3">
                <span className={engagementChipClass}>
                  {content.length}/2000
                </span>
                <Button
                  type="submit"
                  size="sm"
                  className={primaryActionClass}
                  disabled={commentMutation.isPending}
                >
                  <SendHorizonal className="size-4" />
                  {commentMutation.isPending ? "提交中..." : "提交评论"}
                </Button>
              </div>
            </form>
          </div>
        ) : (
          <div className={`${engagementCardClass} border-dashed px-5 py-5`}>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="utility-kicker">Access Gate</p>
                <h3 className="mt-1.5 text-lg font-semibold tracking-tight text-foreground">
                  登录后参与互动
                </h3>
                <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
                  游客只能查看评论、点赞数和阅读数。登录后才能点赞与评论。
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap gap-2.5">
                <Button asChild size="sm" className={primaryActionClass}>
                  <Link href={loginHref}>登录后评论</Link>
                </Button>
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className={outlineActionClass}
                >
                  <Link href={loginHref}>登录后点赞</Link>
                </Button>
              </div>
            </div>

            {commentError ? (
              <div className="mt-4 border-l-2 border-destructive bg-destructive/8 px-4 py-2.5 text-sm text-destructive">
                {commentError}
              </div>
            ) : null}
          </div>
        )}

        <div className="grid gap-4">
          <div className="flex items-baseline justify-between gap-3">
            <div>
              <p className="utility-kicker">Field Notes</p>
              <h3 className="mt-1.5 text-lg font-semibold tracking-tight text-foreground">
                最新评论
              </h3>
            </div>
            <span className="font-mono text-xs text-muted-foreground">
              已加载 {comments.length} 条主题留言
            </span>
          </div>

          {commentsQuery.isPending ? (
            <p role="status">评论加载中...</p>
          ) : commentsQuery.isLoadingError ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => void commentsQuery.refetch()}
            >
              评论加载失败，点击重试
            </Button>
          ) : comments.length > 0 ? (
            <div className="grid gap-3">
              {comments.map((comment) => (
                <CommentCard
                  key={comment.id}
                  comment={comment}
                  canReply={snapshot.isAuthenticated}
                  activeReplyId={activeReplyId}
                  replyContent={replyContent}
                  replyPending={replyMutation.isPending}
                  replyError={replyError}
                  onReplyStart={(commentId) => {
                    setActiveReplyId(commentId)
                    setReplyContent("")
                    setReplyError(null)
                    setCommentError(null)
                  }}
                  onReplyCancel={() => {
                    setActiveReplyId(null)
                    setReplyContent("")
                    setReplyError(null)
                  }}
                  onReplyContentChange={(value) => {
                    setReplyContent(value)
                    if (replyError) {
                      setReplyError(null)
                    }
                  }}
                  onReplySubmit={handleSubmitReply}
                />
              ))}
            </div>
          ) : (
            <div
              className={`${engagementCardClass} border-dashed px-5 py-8 text-center text-sm text-muted-foreground`}
            >
              还没有评论，欢迎留下第一条反馈。
            </div>
          )}
          {commentsQuery.hasNextPage ? (
            <Button
              type="button"
              variant="outline"
              className={outlineActionClass}
              disabled={commentsQuery.isFetching}
              onClick={() => void commentsQuery.fetchNextPage()}
            >
              {commentsQuery.isFetchingNextPage
                ? "加载中..."
                : commentsQuery.isFetchNextPageError
                  ? "加载失败，点击重试"
                  : "加载更多评论"}
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  )
}

export { ArticleEngagementPanel }

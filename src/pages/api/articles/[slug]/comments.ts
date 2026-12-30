import type { APIContext } from "astro"
import { ZodError } from "zod"

import { getCurrentUser, getUserDisplayName } from "@/lib/auth"
import {
  createComment,
  isBehaviorStorageEnabled,
  listComments,
} from "@/lib/behavior"
import { getArticleSummaryBySlug, isArticlePublished } from "@/lib/content"
import { notifyNewComment } from "@/lib/notifications/comment-webhook"
import { parseCommentRequestBody } from "@/lib/validation/form-data"

export async function GET({
  request,
  params,
}: Pick<APIContext, "request" | "params">) {
  const slug = params.slug ?? ""
  if (!(await isArticlePublished(slug))) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 })
  }

  const query = new URL(request.url).searchParams
  const paged = query.has("limit") || query.has("cursor")
  const limit = Number(query.get("limit") ?? 10)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    return Response.json({ error: "INVALID_LIMIT" }, { status: 400 })
  }
  let cursor = null
  if (query.has("cursor")) {
    const match = /^(\d{1,15})\.([a-zA-Z0-9_-]{1,128})$/.exec(
      query.get("cursor") ?? ""
    )
    if (!match)
      return Response.json({ error: "INVALID_CURSOR" }, { status: 400 })
    cursor = { createdAt: new Date(Number(match[1])), id: match[2] }
  }

  try {
    const page = await listComments(slug, paged ? limit : null, cursor)
    return Response.json(paged ? page : { comments: page.comments })
  } catch {
    return Response.json({ error: "COMMENTS_UNAVAILABLE" }, { status: 503 })
  }
}

export async function POST({
  request,
  params,
}: Pick<APIContext, "request" | "params">) {
  const slug = params.slug ?? ""
  const article = await getArticleSummaryBySlug(slug)
  if (!article) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 })
  }

  if (!isBehaviorStorageEnabled()) {
    return Response.json({ error: "DATABASE_NOT_CONFIGURED" }, { status: 503 })
  }

  const user = await getCurrentUser()

  if (!user) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  let body

  try {
    body = parseCommentRequestBody(await request.json())
  } catch (error) {
    if (error instanceof ZodError) {
      return Response.json({ error: "INVALID_COMMENT" }, { status: 400 })
    }

    throw error
  }

  try {
    const comment = await createComment(slug, {
      userId: user.id,
      authorName: getUserDisplayName(user),
      content: body.content ?? "",
      parentId: body.parentId ?? null,
    })

    void notifyNewComment({
      commentId: comment.id,
      articleSlug: slug,
      articleTitle: article.title,
      authorName: comment.authorName,
      content: comment.content,
      parentId: comment.parentId,
    })

    return Response.json({ comment }, { status: 201 })
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_COMMENT") {
      return Response.json({ error: "INVALID_COMMENT" }, { status: 400 })
    }

    if (error instanceof Error && error.message === "INVALID_REPLY_TARGET") {
      return Response.json({ error: "INVALID_REPLY_TARGET" }, { status: 400 })
    }

    return Response.json({ error: "FAILED_TO_CREATE_COMMENT" }, { status: 500 })
  }
}

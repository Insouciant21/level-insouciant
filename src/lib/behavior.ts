import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"

export const BEHAVIOR_VISITOR_COOKIE = "level_insouciant_behavior_id"

const APPROVED_COMMENT_STATUS = "APPROVED" as const

export type EngagementSnapshot = {
  views: number
  likes: number
  commentsCount: number
  likedByViewer: boolean
}

export type PublicComment = {
  id: string
  authorName: string
  content: string
  createdAt: string
  parentId: string | null
  replyToAuthorName: string | null
  replies: PublicComment[]
}

type PublicCommentRecord = {
  id: string
  authorName: string
  content: string
  createdAt: Date
  parentId: string | null
  hasMore: boolean
}

type CreatedCommentRecord = {
  id: string
  authorName: string
  content: string
  createdAt: Date
  parentId: string | null
  parent: {
    authorName: string
  } | null
}

export function isBehaviorStorageEnabled() {
  return Boolean(process.env.DATABASE_URL)
}

export async function getEngagementSnapshot(
  articleSlug: string,
  viewerId?: string
): Promise<EngagementSnapshot> {
  if (!isBehaviorStorageEnabled()) {
    return emptySnapshot()
  }

  const [views, likes, commentsCount, existingLike] = await Promise.all([
    prisma.pageView.count({
      where: { articleSlug },
    }),
    prisma.articleLike.count({
      where: { articleSlug },
    }),
    prisma.comment.count({
      where: {
        articleSlug,
        status: APPROVED_COMMENT_STATUS,
      },
    }),
    viewerId
      ? prisma.articleLike.findUnique({
          where: {
            articleSlug_viewerId: {
              articleSlug,
              viewerId,
            },
          },
          select: {
            id: true,
          },
        })
      : Promise.resolve(null),
  ])

  return {
    views,
    likes,
    commentsCount,
    likedByViewer: Boolean(existingLike),
  } satisfies EngagementSnapshot
}

// The response (including a new viewer cookie) can be lost after commit.
// Use the existing primary key to make retries atomic across server instances.
export async function recordViewOnce(
  articleSlug: string,
  viewerId: string,
  token: string
) {
  await prisma.pageView.createMany({
    data: { id: `view:${articleSlug}:${token}`, articleSlug, viewerId },
    skipDuplicates: true,
  })
}

export async function recordPageView(
  articleSlug: string,
  viewerId: string
): Promise<{ views: number }> {
  if (!isBehaviorStorageEnabled()) {
    return { views: 0 }
  }

  try {
    await prisma.pageView.create({
      data: {
        articleSlug,
        viewerId,
      },
    })

    const views = await prisma.pageView.count({
      where: { articleSlug },
    })

    return { views }
  } catch {
    return { views: 0 }
  }
}

export async function toggleLike(
  articleSlug: string,
  viewerId: string
): Promise<{ likes: number; likedByViewer: boolean }> {
  if (!isBehaviorStorageEnabled()) {
    return {
      likes: 0,
      likedByViewer: false,
    }
  }

  try {
    const existing = await prisma.articleLike.findUnique({
      where: {
        articleSlug_viewerId: {
          articleSlug,
          viewerId,
        },
      },
      select: {
        id: true,
      },
    })

    if (existing) {
      await prisma.articleLike.delete({
        where: {
          articleSlug_viewerId: {
            articleSlug,
            viewerId,
          },
        },
      })
    } else {
      await prisma.articleLike.create({
        data: {
          articleSlug,
          viewerId,
        },
      })
    }

    const likes = await prisma.articleLike.count({
      where: { articleSlug },
    })

    return {
      likes,
      likedByViewer: !existing,
    }
  } catch {
    return {
      likes: 0,
      likedByViewer: false,
    }
  }
}

export async function listComments(
  articleSlug: string,
  limit: number | null,
  cursor: { createdAt: Date; id: string } | null
) {
  if (!isBehaviorStorageEnabled()) return { comments: [], nextCursor: null }

  const before = cursor
    ? Prisma.sql`AND (c."createdAt", c.id) < (${cursor.createdAt}::timestamp, ${cursor.id})`
    : Prisma.empty

  // Fetch one extra root for hasMore, but never expand its replies. Approved
  // children of hidden parents remain visible as independent threads.
  const rows = await prisma.$queryRaw<PublicCommentRecord[]>(Prisma.sql`
    WITH RECURSIVE roots AS (
      SELECT c.id, c."createdAt"
      FROM "Comment" c
      WHERE c."articleSlug" = ${articleSlug} AND c.status = 'APPROVED'
        AND (c."parentId" IS NULL OR NOT EXISTS (
          SELECT 1 FROM "Comment" p WHERE p.id = c."parentId"
            AND p."articleSlug" = c."articleSlug" AND p.status = 'APPROVED'
        ))
        ${before}
      ORDER BY c."createdAt" DESC, c.id DESC
      LIMIT ${limit === null ? null : limit + 1}
    ), thread AS (
      (SELECT id FROM roots ORDER BY "createdAt" DESC, id DESC LIMIT ${limit})
      UNION ALL
      SELECT c.id FROM "Comment" c JOIN thread t ON c."parentId" = t.id
      WHERE c."articleSlug" = ${articleSlug} AND c.status = 'APPROVED'
    )
    SELECT c.id, c."parentId", c."authorName", c.content, c."createdAt",
      EXISTS(SELECT 1 FROM roots OFFSET ${limit}) AS "hasMore"
    FROM thread t JOIN "Comment" c ON c.id = t.id
    ORDER BY c."createdAt" ASC, c.id ASC
  `)
  const comments = buildCommentTree(rows)
  const last = comments.at(-1)
  return {
    comments,
    nextCursor:
      limit && rows[0]?.hasMore && last
        ? `${Date.parse(last.createdAt)}.${last.id}`
        : null,
  }
}

export async function createComment(
  articleSlug: string,
  input: {
    userId: string
    authorName: string
    content: string
    parentId?: string | null
  }
): Promise<PublicComment> {
  const userId = input.userId.trim()
  const authorName = input.authorName.trim().slice(0, 40)
  const content = input.content.trim().slice(0, 2000)
  const parentId = input.parentId?.trim() || null

  if (!userId || !authorName || !content) {
    throw new Error("INVALID_COMMENT")
  }

  if (!isBehaviorStorageEnabled()) {
    throw new Error("DATABASE_NOT_CONFIGURED")
  }

  if (parentId) {
    const parent = await prisma.comment.findUnique({
      where: { id: parentId },
      select: {
        id: true,
        articleSlug: true,
        status: true,
      },
    })

    if (
      !parent ||
      parent.articleSlug !== articleSlug ||
      parent.status !== APPROVED_COMMENT_STATUS
    ) {
      throw new Error("INVALID_REPLY_TARGET")
    }
  }

  const comment: CreatedCommentRecord = await prisma.comment.create({
    data: {
      articleSlug,
      userId,
      authorName,
      content,
      parentId,
    },
    select: {
      id: true,
      authorName: true,
      content: true,
      createdAt: true,
      parentId: true,
      parent: {
        select: {
          authorName: true,
        },
      },
    },
  })

  return toPublicComment(comment)
}

function buildCommentTree(records: PublicCommentRecord[]): PublicComment[] {
  const nodes = new Map<string, PublicComment>()

  for (const record of records) {
    nodes.set(record.id, toPublicComment(record))
  }

  const roots: PublicComment[] = []

  for (const record of records) {
    const node = nodes.get(record.id)

    if (!node) {
      continue
    }

    if (record.parentId) {
      const parent = nodes.get(record.parentId)

      if (parent) {
        node.replyToAuthorName = parent.authorName
        parent.replies.push(node)
        continue
      }
    }

    roots.push(node)
  }

  return roots.reverse()
}

function toPublicComment(
  record: PublicCommentRecord | CreatedCommentRecord
): PublicComment {
  return {
    id: record.id,
    authorName: record.authorName,
    content: record.content,
    createdAt: record.createdAt.toISOString(),
    parentId: record.parentId,
    replyToAuthorName:
      "parent" in record ? (record.parent?.authorName ?? null) : null,
    replies: [],
  }
}

function emptySnapshot(): EngagementSnapshot {
  return {
    views: 0,
    likes: 0,
    commentsCount: 0,
    likedByViewer: false,
  }
}

import type {
  Article,
  MediaAsset as MediaAssetRecord,
  Prisma,
} from "@prisma/client"

import {
  buildSearchDocument,
  createArticleRevisionSnapshot,
} from "@/lib/content-search"
import { prisma } from "@/lib/prisma"
import { canonicalizeAssetUrl } from "@/lib/media/reference-sync"
import { removeImageReferences } from "@/lib/media/references"
import { invalidatePublicPages } from "@/server/public-page-cache"

export type ArticleForMedia = Pick<
  Article,
  | "id"
  | "slug"
  | "title"
  | "desc"
  | "category"
  | "tags"
  | "content"
  | "cover"
  | "draft"
  | "publishedAt"
> & {
  version?: string
}

export type ArticleRewrite = {
  article: ArticleForMedia
  content: string
  cover: string | null
}

export const articleForMediaSelect = {
  id: true,
  version: true,
  slug: true,
  title: true,
  desc: true,
  category: true,
  tags: true,
  content: true,
  cover: true,
  draft: true,
  publishedAt: true,
} as const

export function isPrismaRecordNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2025"
  )
}

export async function buildArticleRewrites(
  asset: MediaAssetRecord,
  articles: ArticleForMedia[]
): Promise<ArticleRewrite[]> {
  return articles.flatMap((article) => {
    let rewrittenContent: string

    try {
      rewrittenContent = removeImageReferences(
        article.content,
        asset.publicUrl
      ).source
    } catch {
      throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
    }

    const coverMatches =
      article.cover !== null &&
      canonicalizeAssetUrl(article.cover) ===
        canonicalizeAssetUrl(asset.publicUrl)

    if (rewrittenContent === article.content && !coverMatches) {
      return []
    }

    return [
      {
        article,
        content: rewrittenContent,
        cover: coverMatches ? null : article.cover,
      },
    ]
  })
}

function buildCanonicalUrlCandidates(publicUrl: string): string[] {
  const canonical = canonicalizeAssetUrl(publicUrl)
  if (!canonical) return []
  return canonical.endsWith("://") ? [canonical] : [canonical, `${canonical}/`]
}

/**
 * After Worker has authoritatively confirmed `DELETED`, rewrite all linked articles
 * (both resolved `ArticleMediaReference` and any matching `UnresolvedMediaReference`
 * rows) with `Article.version` CAS retries, remove cleaned references, and mark the
 * local MediaAsset tombstone as `DELETED`.
 *
 * If any linked article cannot be rewritten (e.g. broken MDX), rewritable articles
 * and the `DELETED` tombstone are still persisted while the unrewritable article's
 * `ArticleMediaReference` is preserved and `MEDIA_REFERENCE_REWRITE_FAILED` is
 * thrown so the asset stays visible & retryable instead of silently succeeding.
 */
export async function finalizeRemotePurgedAsset(input: {
  id: string
  asset: MediaAssetRecord
  expectedVersion: number
  claimTime: Date | null
  editorUserId: string | null
  cachePurged?: boolean | null
}): Promise<{
  assetId: string
  status: "DELETED"
  affectedArticleCount: number
  cachePurged?: boolean | null
}> {
  const { id, asset, expectedVersion, claimTime, editorUserId, cachePurged } =
    input
  const maxAttempts = 4
  const urlCandidates = buildCanonicalUrlCandidates(asset.publicUrl)
  let rewrittenCount = 0
  let finalUnrewritableIds = new Set<string>()

  const prismaWithOptional = prisma as typeof prisma & {
    unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const linkedArticles = await prisma.article.findMany({
      where: {
        mediaReferences: {
          some: {
            mediaAssetId: id,
          },
        },
      },
      select: articleForMediaSelect,
    })

    const articleById = new Map<string, ArticleForMedia>(
      linkedArticles.map((article) => [article.id, article])
    )
    const unresolvedArticleIds = new Set<string>()

    if (
      urlCandidates.length > 0 &&
      typeof prismaWithOptional.unresolvedMediaReference?.findMany === "function"
    ) {
      const unresolvedRefs =
        await prismaWithOptional.unresolvedMediaReference.findMany({
          where: { publicUrl: { in: urlCandidates } },
          select: { articleId: true },
        })
      const missingArticleIds: string[] = []
      for (const ref of unresolvedRefs ?? []) {
        unresolvedArticleIds.add(ref.articleId)
        if (!articleById.has(ref.articleId)) {
          missingArticleIds.push(ref.articleId)
        }
      }
      if (missingArticleIds.length > 0) {
        const extraArticles = await prisma.article.findMany({
          where: { id: { in: missingArticleIds } },
          select: articleForMediaSelect,
        })
        for (const extra of extraArticles ?? []) {
          articleById.set(extra.id, extra)
        }
      }
    }

    const rewritable: ArticleRewrite[] = []
    const unrewritableArticleIds = new Set<string>()
    for (const candidate of articleById.values()) {
      try {
        const [rewrite] = await buildArticleRewrites(asset, [candidate])
        if (rewrite) {
          rewritable.push(rewrite)
        }
      } catch {
        unrewritableArticleIds.add(candidate.id)
      }
    }

    let versionConflict = false
    await prisma
      .$transaction(async (tx) => {
        for (const rewrite of rewritable) {
          const hasVersion = typeof rewrite.article.version === "string"
          let updated: Article
          try {
            updated = await tx.article.update({
              where: hasVersion
                ? { id: rewrite.article.id, version: rewrite.article.version }
                : { id: rewrite.article.id },
              data: {
                content: rewrite.content,
                cover: rewrite.cover,
                searchDocument: buildSearchDocument({
                  title: rewrite.article.title,
                  desc: rewrite.article.desc,
                  category: rewrite.article.category,
                  tags: rewrite.article.tags,
                  content: rewrite.content,
                }),
                ...(editorUserId ? { lastEditedByUserId: editorUserId } : {}),
              },
            })
          } catch (error) {
            if (isPrismaRecordNotFound(error)) {
              versionConflict = true
              throw new Error("RETRY_FINALIZE_ARTICLE_VERSION", {
                cause: error,
              })
            }
            throw error
          }

          await createArticleRevisionSnapshot(
            tx,
            updated,
            editorUserId ?? null,
            `Media asset permanently deleted: ${asset.displayName}`
          )
        }

        const txWithOptional = tx as Prisma.TransactionClient & {
          unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
        }

        // Preserve any unrewritable article discovered via UnresolvedMediaReference
        // as an ArticleMediaReference so listMediaAssets keeps surfacing this DELETED
        // asset with a visible retry/cleanup entry.
        const txRef = tx.articleMediaReference as typeof tx.articleMediaReference & {
          upsert?: typeof tx.articleMediaReference.upsert
        }
        if (unrewritableArticleIds.size > 0 && typeof txRef.upsert === "function") {
          for (const articleId of unrewritableArticleIds) {
            if (unresolvedArticleIds.has(articleId)) {
              await txRef.upsert({
                where: {
                  articleId_mediaAssetId: {
                    articleId,
                    mediaAssetId: id,
                  },
                },
                create: {
                  articleId,
                  mediaAssetId: id,
                  contentReferenceCount: 1,
                  coverReference: false,
                },
                update: {},
              })
            }
          }
        }

        if (unrewritableArticleIds.size > 0) {
          await tx.articleMediaReference.deleteMany({
            where: {
              mediaAssetId: id,
              articleId: { notIn: [...unrewritableArticleIds] },
            },
          })
        } else {
          await tx.articleMediaReference.deleteMany({
            where: { mediaAssetId: id },
          })
        }

        if (
          urlCandidates.length > 0 &&
          typeof txWithOptional.unresolvedMediaReference?.deleteMany ===
            "function"
        ) {
          await txWithOptional.unresolvedMediaReference.deleteMany({
            where: { publicUrl: { in: urlCandidates } },
          })
        }

        const now = new Date()
        const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
          updateMany?: typeof tx.mediaAsset.updateMany
        }
        if (typeof txMedia.updateMany === "function") {
          await txMedia.updateMany({
            where: claimTime
              ? {
                  id,
                  status: "DELETING",
                  remoteVersion: expectedVersion,
                  updatedAt: claimTime,
                }
              : { id, status: { not: "DELETED" } },
            data: {
              status: "DELETED",
              remoteVersion: Math.max(asset.remoteVersion, expectedVersion + 1),
              deletedAt: now,
              syncedAt: now,
            },
          })
        } else {
          await tx.mediaAsset.update({
            where: { id },
            data: {
              status: "DELETED",
              remoteVersion: Math.max(asset.remoteVersion, expectedVersion + 1),
              deletedAt: now,
              syncedAt: now,
            },
          })
        }
      })
      .catch((error: unknown) => {
        if (
          versionConflict &&
          error instanceof Error &&
          error.message === "RETRY_FINALIZE_ARTICLE_VERSION" &&
          attempt < maxAttempts - 1
        ) {
          return
        }
        if (
          versionConflict &&
          error instanceof Error &&
          error.message === "RETRY_FINALIZE_ARTICLE_VERSION"
        ) {
          throw new Error("ARTICLE_VERSION_CONFLICT", { cause: error })
        }
        throw error
      })

    if (!versionConflict) {
      rewrittenCount = rewritable.length
      finalUnrewritableIds = unrewritableArticleIds
      break
    }
  }

  if (rewrittenCount > 0) {
    invalidatePublicPages()
  }

  if (finalUnrewritableIds.size > 0) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  return {
    assetId: id,
    status: "DELETED",
    affectedArticleCount: rewrittenCount,
    ...(cachePurged !== undefined ? { cachePurged } : {}),
  }
}

/**
 * Best-effort background cleanup for `DELETED` tombstones that still have linked
 * articles (e.g. a delayed `PURGED` event arrived after `/purge` dropped, or a
 * Worker cron reconcile completed a failed R2 delete). Any asset whose cleanup
 * fails keeps its `ArticleMediaReference` rows so it remains visible and retryable
 * in the admin media library.
 */
export async function reconcilePendingDeletedAssetCleanups(): Promise<number> {
  const prismaWithOptional = prisma as typeof prisma & {
    mediaAsset?: typeof prisma.mediaAsset
    article?: typeof prisma.article
  }
  if (
    typeof prismaWithOptional.mediaAsset?.findMany !== "function" ||
    typeof prismaWithOptional.article?.findMany !== "function"
  ) {
    return 0
  }

  const pendingAssets = await prisma.mediaAsset.findMany({
    where: {
      status: "DELETED",
      articleReferences: {
        some: {},
      },
    },
    take: 50,
  })
  if (!Array.isArray(pendingAssets) || pendingAssets.length === 0) {
    return 0
  }

  let cleanedCount = 0
  for (const asset of pendingAssets) {
    try {
      await finalizeRemotePurgedAsset({
        id: asset.id,
        asset,
        expectedVersion: asset.remoteVersion,
        claimTime: null,
        editorUserId: null,
      })
      cleanedCount += 1
    } catch {
      // Keep ArticleMediaReference rows intact so the admin UI keeps showing a
      // retryable cleanup entry after fixing any broken MDX or CAS storm.
    }
  }

  return cleanedCount
}

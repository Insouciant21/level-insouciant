import {
  Prisma,
  type Article,
  type MediaAsset as MediaAssetRecord,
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

export function isRetryableTransactionConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const seen = new Set<unknown>()
  const queue: unknown[] = [error]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || typeof current !== "object" || seen.has(current)) {
      continue
    }
    seen.add(current)
    const rec = current as Record<string, unknown>
    const code = rec.code
    const originalCode = rec.originalCode
    const kind = rec.kind
    if (
      code === "P2034" ||
      code === "40P01" ||
      code === "40001" ||
      originalCode === "40P01" ||
      originalCode === "40001" ||
      kind === "TransactionWriteConflict"
    ) {
      return true
    }
    if (rec.meta && typeof rec.meta === "object") {
      queue.push(rec.meta)
    }
    if (rec.driverAdapterError && typeof rec.driverAdapterError === "object") {
      queue.push(rec.driverAdapterError)
    }
    if (rec.cause && typeof rec.cause === "object") {
      queue.push(rec.cause)
    }
  }
  return false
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
 * After Worker has authoritatively confirmed `DELETED`, discover ALL linked articles
 * (both resolved `ArticleMediaReference` and any matching `UnresolvedMediaReference`
 * rows) inside a single locked transaction snapshot, rewrite them with `Article.version`
 * CAS retries, delete ONLY the specific reference rows verified in that transaction,
 * and mark the local MediaAsset tombstone as `DELETED`.
 *
 * Locking `MediaAsset FOR UPDATE` + advisory URL lock inside the transaction serializes
 * cleanly with `scripts/sync-media-references.mjs` so an `UnresolvedMediaReference` ->
 * `ArticleMediaReference` conversion can NEVER slip between two reads or get bulk-deleted
 * without rewriting the article.
 */
export async function finalizeRemotePurgedAsset(input: {
  id: string
  asset: MediaAssetRecord
  expectedVersion: number
  claimTime: Date | null
  editorUserId: string | null
  cachePurged?: boolean | null
  requirePendingReferences?: boolean
}): Promise<{
  assetId: string
  status: "DELETED"
  affectedArticleCount: number
  cachePurged?: boolean | null
}> {
  const {
    id,
    asset,
    expectedVersion,
    claimTime,
    editorUserId,
    cachePurged,
    requirePendingReferences,
  } = input
  const maxAttempts = 4
  const canonicalUrl = canonicalizeAssetUrl(asset.publicUrl)
  const urlCandidates = buildCanonicalUrlCandidates(asset.publicUrl)
  let rewrittenCount = 0
  let finalUnrewritableIds = new Set<string>()

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let shouldRetry = false
    let attemptRewrittenCount = 0
    let attemptUnrewritableIds = new Set<string>()

    await prisma
      .$transaction(async (tx) => {
        const txWithOptional = tx as Prisma.TransactionClient & {
          unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
          $queryRaw?: Prisma.TransactionClient["$queryRaw"]
          $executeRaw?: Prisma.TransactionClient["$executeRaw"]
        }

        // Acquire locks in the EXACT same global order as upsertProjectedMediaAsset
        // and PURGED sync: (1) URL advisory lock FIRST, (2) MediaAsset FOR UPDATE
        // SECOND — eliminating lock-order deadlocks with concurrent sync projections
        // while serializing against sync-media-references conversions.
        if (canonicalUrl && typeof txWithOptional.$executeRaw === "function") {
          await txWithOptional.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-url:' || ${canonicalUrl}))`
          )
        }
        if (typeof txWithOptional.$queryRaw === "function") {
          await txWithOptional.$queryRaw(
            Prisma.sql`SELECT "id" FROM "MediaAsset" WHERE "id" = ${id} FOR UPDATE`
          )
        }

        const linkedArticles = await tx.article.findMany({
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
          (linkedArticles ?? []).map((article) => [article.id, article])
        )
        const unresolvedArticleIds = new Set<string>()
        const discoveredUnresolvedIds = new Set<string>()

        if (
          urlCandidates.length > 0 &&
          typeof txWithOptional.unresolvedMediaReference?.findMany === "function"
        ) {
          const unresolvedRefs =
            await txWithOptional.unresolvedMediaReference.findMany({
              where: { publicUrl: { in: urlCandidates } },
              select: { id: true, articleId: true },
            })
          const missingArticleIds: string[] = []
          for (const ref of unresolvedRefs ?? []) {
            if (typeof ref.id === "string") {
              discoveredUnresolvedIds.add(ref.id)
            }
            unresolvedArticleIds.add(ref.articleId)
            if (!articleById.has(ref.articleId)) {
              missingArticleIds.push(ref.articleId)
            }
          }
          if (missingArticleIds.length > 0) {
            const extraArticles = await tx.article.findMany({
              where: { id: { in: missingArticleIds } },
              select: articleForMediaSelect,
            })
            for (const extra of extraArticles ?? []) {
              articleById.set(extra.id, extra)
            }
          }
        }

        if (
          requirePendingReferences &&
          articleById.size === 0 &&
          discoveredUnresolvedIds.size === 0
        ) {
          throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
        }

        const rewritable: ArticleRewrite[] = []
        const cleanableArticleIds = new Set<string>()
        const unrewritableArticleIds = new Set<string>()

        for (const candidate of articleById.values()) {
          try {
            const [rewrite] = await buildArticleRewrites(asset, [candidate])
            if (rewrite) {
              rewritable.push(rewrite)
            }
            cleanableArticleIds.add(candidate.id)
          } catch {
            unrewritableArticleIds.add(candidate.id)
          }
        }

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
              shouldRetry = true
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

        // Preserve any unrewritable article discovered via UnresolvedMediaReference
        // as an ArticleMediaReference so listMediaAssets keeps surfacing this DELETED
        // asset with a visible retry/cleanup entry.
        const txRef = tx.articleMediaReference as typeof tx.articleMediaReference & {
          upsert?: typeof tx.articleMediaReference.upsert
        }
        if (
          unrewritableArticleIds.size > 0 &&
          typeof txRef.upsert === "function"
        ) {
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

        // ONLY consume references for the exact articles verified/rewritten in this
        // transaction — never bulk-delete refs that were not inspected!
        if (cleanableArticleIds.size > 0) {
          await tx.articleMediaReference.deleteMany({
            where: {
              mediaAssetId: id,
              articleId: { in: [...cleanableArticleIds] },
            },
          })
        }

        if (
          discoveredUnresolvedIds.size > 0 &&
          typeof txWithOptional.unresolvedMediaReference?.deleteMany ===
            "function"
        ) {
          await txWithOptional.unresolvedMediaReference.deleteMany({
            where: { id: { in: [...discoveredUnresolvedIds] } },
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

        attemptRewrittenCount = rewritable.length
        attemptUnrewritableIds = unrewritableArticleIds
      })
      .catch((error: unknown) => {
        if (
          (shouldRetry &&
            error instanceof Error &&
            error.message === "RETRY_FINALIZE_ARTICLE_VERSION") ||
          isRetryableTransactionConflict(error)
        ) {
          shouldRetry = true
          if (attempt < maxAttempts - 1) {
            return
          }
          throw new Error("ARTICLE_VERSION_CONFLICT", { cause: error })
        }
        throw error
      })

    if (!shouldRetry) {
      rewrittenCount = attemptRewrittenCount
      finalUnrewritableIds = attemptUnrewritableIds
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

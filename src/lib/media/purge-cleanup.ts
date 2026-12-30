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
import {
  mayContainImageSyntax,
  removeImageReferences,
} from "@/lib/media/references"
import { invalidatePublicPages } from "@/server/public-page-cache"

const CLEANUP_BATCH_SIZE = 25
const CLEANUP_BATCH_TX_TIMEOUT_MS = 15_000
const DEFAULT_MAX_CLEANUP_BATCHES = 200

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

function isPrismaRecordNotFound(error: unknown): boolean {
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
  articles: ArticleForMedia[],
  options?: { skipMdxWhenNoImageSyntax?: boolean }
): Promise<ArticleRewrite[]> {
  return articles.flatMap((article) => {
    let rewrittenContent = article.content

    if (
      !options?.skipMdxWhenNoImageSyntax ||
      mayContainImageSyntax(article.content)
    ) {
      try {
        rewrittenContent = removeImageReferences(
          article.content,
          asset.publicUrl
        ).source
      } catch {
        throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
      }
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

export async function writeDeletedTombstone(
  tx: Prisma.TransactionClient,
  input: {
    id: string
    asset: MediaAssetRecord
    expectedVersion: number
    nextRemoteVersion?: number
    claimTime: Date | null
  }
): Promise<number> {
  const now = new Date()
  const nextVersion = Math.max(
    input.asset.remoteVersion,
    input.nextRemoteVersion ?? input.expectedVersion + 1
  )
  const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
    updateMany?: typeof tx.mediaAsset.updateMany
  }
  if (typeof txMedia.updateMany === "function") {
    const res = await txMedia.updateMany({
      where: input.claimTime
        ? {
            id: input.id,
            status: "DELETING",
            remoteVersion: input.expectedVersion,
            updatedAt: input.claimTime,
          }
        : { id: input.id, status: { not: "DELETED" } },
      data: {
        status: "DELETED",
        remoteVersion: nextVersion,
        deletedAt: now,
        syncedAt: now,
      },
    })
    return res.count
  }

  await tx.mediaAsset.update({
    where: { id: input.id },
    data: {
      status: "DELETED",
      remoteVersion: nextVersion,
      deletedAt: now,
      syncedAt: now,
    },
  })
  return 1
}

export async function hasRemainingPendingReferences(
  assetId: string,
  urlCandidates: string[]
): Promise<boolean> {
  const prismaWithOptional = prisma as typeof prisma & {
    articleMediaReference?: typeof prisma.articleMediaReference
    unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
  }
  const remainingResolved =
    typeof prismaWithOptional.articleMediaReference?.count === "function"
      ? await prismaWithOptional.articleMediaReference.count({
          where: { mediaAssetId: assetId },
        })
      : 0
  if (remainingResolved > 0) return true

  const remainingUnresolved =
    urlCandidates.length > 0 &&
    typeof prismaWithOptional.unresolvedMediaReference?.count === "function"
      ? await prismaWithOptional.unresolvedMediaReference.count({
          where: { publicUrl: { in: urlCandidates } },
        })
      : 0
  return remainingUnresolved > 0
}

/**
 * Blog-owned article reference cleanup executed BEFORE calling the media
 * service `/unlink` endpoint. Rewrites linked articles in bounded committed
 * batches, writes `ArticleRevision` snapshots, removes reference rows, and
 * invalidates public page cache — WITHOUT marking the local asset `DELETED`.
 *
 * The caller receives `affectedArticleCount` via `progress` even if a later
 * batch throws, so it can distinguish between zero-modification rollback
 * (`TRASHED`) and partial-cleanup failure (`DELETE_FAILED`).
 */
export async function cleanupArticleReferencesBeforeUnlink(input: {
  id: string
  asset: MediaAssetRecord
  editorUserId: string | null
  maxBatches?: number
  batchSize?: number
  progress?: { affectedArticleCount: number }
}): Promise<{
  affectedArticleCount: number
  hasRemainingReferences: boolean
}> {
  const { id, asset, editorUserId, progress } = input
  const maxAttemptsPerBatch = 4
  const maxBatches = Math.max(1, input.maxBatches ?? DEFAULT_MAX_CLEANUP_BATCHES)
  const batchSize = Math.max(1, input.batchSize ?? CLEANUP_BATCH_SIZE)
  const urlCandidates = buildCanonicalUrlCandidates(asset.publicUrl)

  const prismaWithOptional = prisma as typeof prisma & {
    unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
  }

  let totalRewrittenCount = 0
  let stoppedEarlyByCap = false
  const versionConflictCounts = new Map<string, number>()

  try {
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      const linkedArticles = await prisma.article.findMany({
        where: {
          mediaReferences: {
            some: {
              mediaAssetId: id,
            },
          },
        },
        orderBy: { id: "asc" },
        take: batchSize,
        select: articleForMediaSelect,
      })

      const articleById = new Map<string, ArticleForMedia>(
        (linkedArticles ?? []).map((article) => [article.id, article])
      )
      const discoveredUnresolvedIdsByArticle = new Map<string, string[]>()
      let discoveredUnresolvedTotal = 0

      if (
        urlCandidates.length > 0 &&
        typeof prismaWithOptional.unresolvedMediaReference?.findMany ===
          "function"
      ) {
        const unresolvedRefs =
          await prismaWithOptional.unresolvedMediaReference.findMany({
            where: { publicUrl: { in: urlCandidates } },
            orderBy: { id: "asc" },
            take: batchSize,
            select: { id: true, articleId: true },
          })
        const missingArticleIds: string[] = []
        for (const ref of unresolvedRefs ?? []) {
          const alreadyInBatch = articleById.has(ref.articleId)
          if (
            !alreadyInBatch &&
            articleById.size + missingArticleIds.length >= batchSize
          ) {
            continue
          }
          if (typeof ref.id === "string") {
            const list =
              discoveredUnresolvedIdsByArticle.get(ref.articleId) ?? []
            list.push(ref.id)
            discoveredUnresolvedIdsByArticle.set(ref.articleId, list)
            discoveredUnresolvedTotal += 1
          }
          if (!alreadyInBatch && !missingArticleIds.includes(ref.articleId)) {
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

      if (articleById.size === 0 && discoveredUnresolvedTotal === 0) {
        break
      }

      const candidates = [...articleById.values()]
      const rewrites = await buildArticleRewrites(asset, candidates, {
        skipMdxWhenNoImageSyntax: true,
      })
      const preparedRewrites = rewrites.map((rewrite) => ({
        ...rewrite,
        searchDocument: buildSearchDocument({
          title: rewrite.article.title,
          desc: rewrite.article.desc,
          category: rewrite.article.category,
          tags: rewrite.article.tags,
          content: rewrite.content,
        }),
      }))
      const rewrittenArticleIds = new Set(
        preparedRewrites.map((rewrite) => rewrite.article.id)
      )

      let batchCommittedRewrites = 0
      const conflictedArticleIds = new Set<string>()

      for (let attempt = 0; attempt < maxAttemptsPerBatch; attempt += 1) {
        let attemptRewrittenCount = 0
        const attemptConflicted = new Set<string>()
        try {
          await prisma.$transaction(
            async (tx) => {
              const txWithOptional = tx as Prisma.TransactionClient & {
                unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
              }

              const committedCleanIds: string[] = []
              for (const rewrite of preparedRewrites) {
                const hasVersion = typeof rewrite.article.version === "string"
                try {
                  const updated = await tx.article.update({
                    where: hasVersion
                      ? {
                          id: rewrite.article.id,
                          version: rewrite.article.version,
                        }
                      : { id: rewrite.article.id },
                    data: {
                      content: rewrite.content,
                      cover: rewrite.cover,
                      searchDocument: rewrite.searchDocument,
                      ...(editorUserId
                        ? { lastEditedByUserId: editorUserId }
                        : {}),
                    },
                  })
                  await createArticleRevisionSnapshot(
                    tx,
                    updated,
                    editorUserId ?? null,
                    `Media asset unlinked from blog: ${asset.displayName}`
                  )
                  committedCleanIds.push(rewrite.article.id)
                  attemptRewrittenCount += 1
                } catch (error) {
                  if (isPrismaRecordNotFound(error)) {
                    attemptConflicted.add(rewrite.article.id)
                    continue
                  }
                  throw error
                }
              }

              for (const candidate of candidates) {
                if (!rewrittenArticleIds.has(candidate.id)) {
                  committedCleanIds.push(candidate.id)
                }
              }

              if (committedCleanIds.length > 0) {
                await tx.articleMediaReference.deleteMany({
                  where: {
                    mediaAssetId: id,
                    articleId: { in: committedCleanIds },
                  },
                })
                const unresIdsToDelete = committedCleanIds.flatMap(
                  (aid) => discoveredUnresolvedIdsByArticle.get(aid) ?? []
                )
                if (
                  unresIdsToDelete.length > 0 &&
                  typeof txWithOptional.unresolvedMediaReference?.deleteMany ===
                    "function"
                ) {
                  await txWithOptional.unresolvedMediaReference.deleteMany({
                    where: { id: { in: unresIdsToDelete } },
                  })
                }
              }
            },
            { timeout: CLEANUP_BATCH_TX_TIMEOUT_MS }
          )

          batchCommittedRewrites = attemptRewrittenCount
          for (const cid of attemptConflicted) {
            conflictedArticleIds.add(cid)
          }
          break
        } catch (error) {
          if (
            isRetryableTransactionConflict(error) &&
            attempt < maxAttemptsPerBatch - 1
          ) {
            continue
          }
          throw error
        }
      }

      totalRewrittenCount += batchCommittedRewrites
      if (progress) {
        progress.affectedArticleCount = totalRewrittenCount
      }
      if (batchCommittedRewrites > 0) {
        invalidatePublicPages()
      }

      for (const conflictId of conflictedArticleIds) {
        const count = (versionConflictCounts.get(conflictId) ?? 0) + 1
        versionConflictCounts.set(conflictId, count)
        if (count >= maxAttemptsPerBatch) {
          throw new Error("ARTICLE_VERSION_CONFLICT")
        }
      }

      const fullBatchFetched =
        articleById.size >= batchSize || discoveredUnresolvedTotal >= batchSize
      if (!fullBatchFetched && conflictedArticleIds.size === 0) {
        break
      }

      if (batchIndex === maxBatches - 1) {
        stoppedEarlyByCap = true
      }
    }
  } finally {
    if (totalRewrittenCount > 0) {
      invalidatePublicPages()
    }
  }

  const hasRemainingReferences = stoppedEarlyByCap
    ? await hasRemainingPendingReferences(id, urlCandidates)
    : false

  return {
    affectedArticleCount: totalRewrittenCount,
    hasRemainingReferences,
  }
}

/**
 * Reconciles leftover local article references for an asset that is ALREADY
 * remotely `REMOVED`/`DELETED` (e.g. from a delayed `UNLINKED` sync event) and
 * ensures the local `DELETED` tombstone is persisted.
 */
export async function finalizeRemotePurgedAsset(input: {
  id: string
  asset: MediaAssetRecord
  expectedVersion: number
  claimTime: Date | null
  editorUserId: string | null
  requirePendingReferences?: boolean
  maxBatches?: number
  batchSize?: number
}): Promise<{
  assetId: string
  status: "DELETED" | "DELETE_FAILED"
  affectedArticleCount: number
  pendingReferenceCleanup?: boolean
}> {
  const {
    id,
    asset,
    expectedVersion,
    claimTime,
    editorUserId,
    requirePendingReferences,
  } = input
  const urlCandidates = buildCanonicalUrlCandidates(asset.publicUrl)

  if (requirePendingReferences) {
    const hasPending = await hasRemainingPendingReferences(id, urlCandidates)
    if (!hasPending) {
      throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
    }
  }

  const cleanup = await cleanupArticleReferencesBeforeUnlink({
    id,
    asset,
    editorUserId,
    maxBatches: input.maxBatches,
    batchSize: input.batchSize,
  })

  if (cleanup.hasRemainingReferences) {
    await prisma.$transaction(async (tx) => {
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
            : { id },
          data: { status: "DELETE_FAILED" },
        })
      } else {
        await tx.mediaAsset.update({
          where: { id },
          data: { status: "DELETE_FAILED" },
        })
      }
    })

    return {
      assetId: id,
      status: "DELETE_FAILED",
      affectedArticleCount: cleanup.affectedArticleCount,
      pendingReferenceCleanup: true,
    }
  }

  await prisma.$transaction(async (tx) => {
    await writeDeletedTombstone(tx, {
      id,
      asset,
      expectedVersion,
      claimTime,
    })
  })

  return {
    assetId: id,
    status: "DELETED",
    affectedArticleCount: cleanup.affectedArticleCount,
  }
}

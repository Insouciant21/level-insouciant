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

const CLEANUP_BATCH_SIZE = 25
const CLEANUP_BATCH_TX_TIMEOUT_MS = 15_000
const DEFAULT_MAX_CLEANUP_BATCHES = 200
const FAILED_CLEANUP_BACKOFF_MS = 60_000
const MAX_BACKOFF_ENTRIES = 500

let cleanupCursorAssetId: string | null = null
const failedCleanupBackoff = new Map<
  string,
  { nextRetryAt: number; versionSignature: string }
>()

export function resetCleanupSchedulerForTests(): void {
  cleanupCursorAssetId = null
  failedCleanupBackoff.clear()
}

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

function mayContainImageSyntax(content: string): boolean {
  return content.includes("![") || content.toLowerCase().includes("<img")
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

/**
 * After Worker has authoritatively confirmed `DELETED`, clean up all linked articles
 * (both resolved `ArticleMediaReference` and any matching `UnresolvedMediaReference`
 * rows) in bounded committed batches of 25 articles per transaction so even hundreds
 * of cover-sharing articles make durable forward progress without hitting Prisma's
 * interactive transaction timeout.
 *
 * - Invalidates public page cache immediately after every batch that commits rewrites
 *   (and in a `finally` guard) so a failure on batch N+1 never leaves batch 1..N stale.
 * - If `maxBatches` is reached and cleanable references still remain, returns
 *   `status: "DELETE_FAILED"` instead of falsely claiming completion so the admin UI
 *   keeps the retry button visible.
 */
export async function finalizeRemotePurgedAsset(input: {
  id: string
  asset: MediaAssetRecord
  expectedVersion: number
  claimTime: Date | null
  editorUserId: string | null
  cachePurged?: boolean | null
  requirePendingReferences?: boolean
  maxBatches?: number
}): Promise<{
  assetId: string
  status: "DELETED" | "DELETE_FAILED"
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
  const maxAttemptsPerBatch = 4
  const maxBatches = Math.max(1, input.maxBatches ?? DEFAULT_MAX_CLEANUP_BATCHES)
  const canonicalUrl = canonicalizeAssetUrl(asset.publicUrl)
  const urlCandidates = buildCanonicalUrlCandidates(asset.publicUrl)

  let totalRewrittenCount = 0
  let tombstoneWritten = false
  let reachedBatchCapWithFullBatch = false
  const unrewritableArticleIds = new Set<string>()

  try {
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      let batchRewrittenCount = 0
      let batchDiscoveredCount = 0
      let batchHadWork = false
      const batchUnrewritableIds = new Set<string>()

      for (let attempt = 0; attempt < maxAttemptsPerBatch; attempt += 1) {
        let shouldRetry = false
        let attemptRewrittenCount = 0
        let attemptDiscoveredCount = 0
        const attemptUnrewritableIds = new Set<string>()

        await prisma
          .$transaction(
            async (tx) => {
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

              const excludeIds = [...unrewritableArticleIds]
              const linkedArticles = await tx.article.findMany({
                where: {
                  ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
                  mediaReferences: {
                    some: {
                      mediaAssetId: id,
                    },
                  },
                },
                orderBy: { id: "asc" },
                take: CLEANUP_BATCH_SIZE,
                select: articleForMediaSelect,
              })

              const articleById = new Map<string, ArticleForMedia>(
                (linkedArticles ?? []).map((article) => [article.id, article])
              )
              const unresolvedArticleIds = new Set<string>()
              const discoveredUnresolvedIds = new Set<string>()

              const remainingSlots = Math.max(
                0,
                CLEANUP_BATCH_SIZE - articleById.size
              )
              if (
                urlCandidates.length > 0 &&
                typeof txWithOptional.unresolvedMediaReference?.findMany ===
                  "function"
              ) {
                const unresolvedRefs =
                  await txWithOptional.unresolvedMediaReference.findMany({
                    where: {
                      publicUrl: { in: urlCandidates },
                      ...(excludeIds.length > 0
                        ? { articleId: { notIn: excludeIds } }
                        : {}),
                    },
                    orderBy: { id: "asc" },
                    take: Math.max(CLEANUP_BATCH_SIZE, remainingSlots),
                    select: { id: true, articleId: true },
                  })
                const missingArticleIds: string[] = []
                for (const ref of unresolvedRefs ?? []) {
                  const alreadyInBatch = articleById.has(ref.articleId)
                  if (
                    !alreadyInBatch &&
                    articleById.size + missingArticleIds.length >=
                      CLEANUP_BATCH_SIZE
                  ) {
                    continue
                  }
                  if (typeof ref.id === "string") {
                    discoveredUnresolvedIds.add(ref.id)
                  }
                  unresolvedArticleIds.add(ref.articleId)
                  if (
                    !alreadyInBatch &&
                    !missingArticleIds.includes(ref.articleId)
                  ) {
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
                batchIndex === 0 &&
                requirePendingReferences &&
                articleById.size === 0 &&
                discoveredUnresolvedIds.size === 0
              ) {
                throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
              }

              const rewritable: ArticleRewrite[] = []
              const cleanableArticleIds = new Set<string>()

              for (const candidate of articleById.values()) {
                try {
                  // Worker already confirmed DELETED: for cover-only articles whose
                  // body has no image syntax at all, skip full MDX parsing and clear
                  // the cover directly.
                  const [rewrite] = await buildArticleRewrites(
                    asset,
                    [candidate],
                    { skipMdxWhenNoImageSyntax: true }
                  )
                  if (rewrite) {
                    rewritable.push(rewrite)
                  }
                  cleanableArticleIds.add(candidate.id)
                } catch {
                  attemptUnrewritableIds.add(candidate.id)
                }
              }

              for (const rewrite of rewritable) {
                const hasVersion = typeof rewrite.article.version === "string"
                let updated: Article
                try {
                  updated = await tx.article.update({
                    where: hasVersion
                      ? {
                          id: rewrite.article.id,
                          version: rewrite.article.version,
                        }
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
                      ...(editorUserId
                        ? { lastEditedByUserId: editorUserId }
                        : {}),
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
                attemptUnrewritableIds.size > 0 &&
                typeof txRef.upsert === "function"
              ) {
                for (const articleId of attemptUnrewritableIds) {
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
              // batch — never bulk-delete refs that were not inspected!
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

              // Persist the DELETED tombstone on the very first batch so the asset
              // never stays stuck in DELETING if a later batch encounters an error.
              if (!tombstoneWritten) {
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
                      remoteVersion: Math.max(
                        asset.remoteVersion,
                        expectedVersion + 1
                      ),
                      deletedAt: now,
                      syncedAt: now,
                    },
                  })
                } else {
                  await tx.mediaAsset.update({
                    where: { id },
                    data: {
                      status: "DELETED",
                      remoteVersion: Math.max(
                        asset.remoteVersion,
                        expectedVersion + 1
                      ),
                      deletedAt: now,
                      syncedAt: now,
                    },
                  })
                }
              }

              attemptRewrittenCount = rewritable.length
              attemptDiscoveredCount =
                articleById.size + discoveredUnresolvedIds.size
            },
            { timeout: CLEANUP_BATCH_TX_TIMEOUT_MS }
          )
          .catch((error: unknown) => {
            if (
              (shouldRetry &&
                error instanceof Error &&
                error.message === "RETRY_FINALIZE_ARTICLE_VERSION") ||
              isRetryableTransactionConflict(error)
            ) {
              shouldRetry = true
              if (attempt < maxAttemptsPerBatch - 1) {
                return
              }
              throw new Error("ARTICLE_VERSION_CONFLICT", { cause: error })
            }
            throw error
          })

        if (!shouldRetry) {
          tombstoneWritten = true
          batchRewrittenCount = attemptRewrittenCount
          batchDiscoveredCount = attemptDiscoveredCount
          batchHadWork = attemptDiscoveredCount > 0
          for (const failedId of attemptUnrewritableIds) {
            batchUnrewritableIds.add(failedId)
          }
          break
        }
      }

      totalRewrittenCount += batchRewrittenCount
      if (batchRewrittenCount > 0) {
        invalidatePublicPages()
      }
      for (const failedId of batchUnrewritableIds) {
        unrewritableArticleIds.add(failedId)
      }

      if (!batchHadWork || batchDiscoveredCount < CLEANUP_BATCH_SIZE) {
        break
      }

      if (batchIndex === maxBatches - 1) {
        reachedBatchCapWithFullBatch = true
      }
    }
  } finally {
    if (totalRewrittenCount > 0) {
      invalidatePublicPages()
    }
  }

  if (unrewritableArticleIds.size > 0) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  // If we hit the per-call batch cap (e.g. > 5,000 linked articles), check
  // whether cleanable references still remain; if so, report DELETE_FAILED so
  // the caller & admin UI retain the retry entry instead of claiming completion.
  if (reachedBatchCapWithFullBatch) {
    const prismaWithRefs = prisma as typeof prisma & {
      articleMediaReference?: typeof prisma.articleMediaReference
      unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
    }
    const remainingResolved =
      typeof prismaWithRefs.articleMediaReference?.count === "function"
        ? await prismaWithRefs.articleMediaReference.count({
            where: { mediaAssetId: id },
          })
        : 0
    const remainingUnresolved =
      urlCandidates.length > 0 &&
      typeof prismaWithRefs.unresolvedMediaReference?.count === "function"
        ? await prismaWithRefs.unresolvedMediaReference.count({
            where: { publicUrl: { in: urlCandidates } },
          })
        : 0
    if (remainingResolved > 0 || remainingUnresolved > 0) {
      return {
        assetId: id,
        status: "DELETE_FAILED",
        affectedArticleCount: totalRewrittenCount,
        ...(cachePurged !== undefined ? { cachePurged } : {}),
      }
    }
  }

  failedCleanupBackoff.delete(id)

  return {
    assetId: id,
    status: "DELETED",
    affectedArticleCount: totalRewrittenCount,
    ...(cachePurged !== undefined ? { cachePurged } : {}),
  }
}

async function computePendingArticleVersionSignature(
  assetId: string
): Promise<string> {
  const articles = await prisma.article.findMany({
    where: {
      mediaReferences: {
        some: {
          mediaAssetId: assetId,
        },
      },
    },
    orderBy: { id: "asc" },
    take: CLEANUP_BATCH_SIZE,
    select: { id: true, version: true },
  })
  return (articles ?? [])
    .map((row) => `${row.id}:${row.version ?? ""}`)
    .join("|")
}

/**
 * Best-effort bounded background cleanup for `DELETED` tombstones that still have
 * linked articles. Uses:
 * - round-robin cursor rotation (`id > cleanupCursorAssetId`, wrapping around) so
 *   a batch of 50 unrewritable drafts can NEVER starve the 51st clean article;
 * - version-keyed failure backoff so repeatedly failing broken-MDX drafts are
 *   skipped in O(1) until edited or cooldown expires;
 * - configurable asset/time/batch budgets so interactive `listMediaAssets` calls
 *   stay responsive while steadily draining large backlogs.
 */
export async function reconcilePendingDeletedAssetCleanups(options?: {
  maxAssets?: number
  maxDurationMs?: number
  maxBatchesPerAsset?: number
}): Promise<number> {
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

  const maxAssets = Math.max(1, options?.maxAssets ?? 5)
  const maxDurationMs = Math.max(100, options?.maxDurationMs ?? 1_000)
  const maxBatchesPerAsset = Math.max(1, options?.maxBatchesPerAsset ?? 2)
  const scanLimit = Math.max(maxAssets * 4, 25)
  const startedAt = Date.now()

  const baseWhere = {
    status: "DELETED" as const,
    articleReferences: {
      some: {},
    },
  }

  const afterCursor = await prisma.mediaAsset.findMany({
    where: cleanupCursorAssetId
      ? { ...baseWhere, id: { gt: cleanupCursorAssetId } }
      : baseWhere,
    orderBy: { id: "asc" },
    take: scanLimit,
  })
  let candidates = Array.isArray(afterCursor) ? [...afterCursor] : []

  if (candidates.length < scanLimit && cleanupCursorAssetId !== null) {
    const wrapped = await prisma.mediaAsset.findMany({
      where: { ...baseWhere, id: { lte: cleanupCursorAssetId } },
      orderBy: { id: "asc" },
      take: scanLimit - candidates.length,
    })
    if (Array.isArray(wrapped)) {
      candidates = [...candidates, ...wrapped]
    }
  }

  if (candidates.length === 0) {
    cleanupCursorAssetId = null
    return 0
  }

  let cleanedCount = 0
  let processedAssets = 0

  for (const asset of candidates) {
    if (
      processedAssets >= maxAssets ||
      Date.now() - startedAt >= maxDurationMs
    ) {
      break
    }

    cleanupCursorAssetId = asset.id

    const backoff = failedCleanupBackoff.get(asset.id)
    if (backoff && Date.now() < backoff.nextRetryAt) {
      const currentSig = await computePendingArticleVersionSignature(asset.id)
      if (currentSig === backoff.versionSignature) {
        continue
      }
      failedCleanupBackoff.delete(asset.id)
    }

    processedAssets += 1
    try {
      const res = await finalizeRemotePurgedAsset({
        id: asset.id,
        asset,
        expectedVersion: asset.remoteVersion,
        claimTime: null,
        editorUserId: null,
        maxBatches: maxBatchesPerAsset,
      })
      if (res.status === "DELETED") {
        cleanedCount += 1
      }
    } catch {
      const sig = await computePendingArticleVersionSignature(asset.id)
      if (failedCleanupBackoff.size >= MAX_BACKOFF_ENTRIES) {
        const oldestKey = failedCleanupBackoff.keys().next().value
        if (oldestKey !== undefined) {
          failedCleanupBackoff.delete(oldestKey)
        }
      }
      failedCleanupBackoff.set(asset.id, {
        nextRetryAt: Date.now() + FAILED_CLEANUP_BACKOFF_MS,
        versionSignature: sig,
      })
    }
  }

  return cleanedCount
}

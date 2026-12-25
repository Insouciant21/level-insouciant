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
/**
 * Per-asset map of known-unrewritable article IDs -> Article.version so 50 broken
 * drafts sharing an asset's cover can NEVER permanently starve the 51st clean
 * published article during bounded background cleanup! Automatically invalidated
 * if an article's version changes (i.e. admin edits & fixes the draft).
 */
const failedArticlesByAsset = new Map<string, Map<string, string>>()

export function resetCleanupSchedulerForTests(): void {
  cleanupCursorAssetId = null
  failedCleanupBackoff.clear()
  failedArticlesByAsset.clear()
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

async function hasRemainingPendingReferences(
  assetId: string,
  urlCandidates: string[]
): Promise<boolean> {
  const prismaWithRaw = prisma as typeof prisma & {
    $queryRaw?: typeof prisma.$queryRaw
    articleMediaReference?: typeof prisma.articleMediaReference
    unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
  }

  // Single SQL snapshot checks both tables atomically so a concurrent
  // UnresolvedMediaReference -> ArticleMediaReference conversion cannot slip
  // between two separate count() queries.
  if (typeof prismaWithRaw.$queryRaw === "function") {
    const rows =
      urlCandidates.length > 0
        ? await prismaWithRaw.$queryRaw<Array<{ hasRemaining: boolean }>>(
            Prisma.sql`
              SELECT (
                EXISTS (
                  SELECT 1 FROM "ArticleMediaReference"
                  WHERE "mediaAssetId" = ${assetId}
                )
                OR EXISTS (
                  SELECT 1 FROM "UnresolvedMediaReference"
                  WHERE "publicUrl" IN (${Prisma.join(urlCandidates)})
                )
              ) AS "hasRemaining"
            `
          )
        : await prismaWithRaw.$queryRaw<Array<{ hasRemaining: boolean }>>(
            Prisma.sql`
              SELECT EXISTS (
                SELECT 1 FROM "ArticleMediaReference"
                WHERE "mediaAssetId" = ${assetId}
              ) AS "hasRemaining"
            `
          )
    return Boolean(rows[0]?.hasRemaining)
  }

  const remainingResolved =
    typeof prismaWithRaw.articleMediaReference?.count === "function"
      ? await prismaWithRaw.articleMediaReference.count({
          where: { mediaAssetId: assetId },
        })
      : 0
  const remainingUnresolved =
    urlCandidates.length > 0 &&
    typeof prismaWithRaw.unresolvedMediaReference?.count === "function"
      ? await prismaWithRaw.unresolvedMediaReference.count({
          where: { publicUrl: { in: urlCandidates } },
        })
      : 0
  return remainingResolved > 0 || remainingUnresolved > 0
}

/**
 * After Worker has authoritatively confirmed `DELETED`, clean up all linked articles
 * (both resolved `ArticleMediaReference` and any matching `UnresolvedMediaReference`
 * rows) in bounded committed batches so even hundreds or thousands of articles make
 * durable forward progress without hitting transaction timeouts.
 *
 * - Invalidates public page cache immediately after every batch that commits rewrites
 *   (and in `finally`) so a failure on batch N+1 never leaves batch 1..N stale.
 * - Supports `deadlineMs`, `batchSize`, `nonBlockingLock` (`pg_try_advisory_xact_lock`
 *   + `FOR UPDATE SKIP LOCKED`), and `skipArticleVersions` so interactive background
 *   sync stays strictly within its latency budget and never gets starved by earlier
 *   broken drafts in the same asset.
 * - If `maxBatches` or `deadlineMs` is reached while references still remain (checked
 *   via a single atomic SQL snapshot), returns `status: "DELETED"` with
 *   `pendingReferenceCleanup: true` so the UI clearly distinguishes local cleanup
 *   progress from a remote delete failure and keeps CDN purge warnings intact.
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
  batchSize?: number
  deadlineMs?: number
  nonBlockingLock?: boolean
  skipArticleVersions?: Map<string, string>
}): Promise<{
  assetId: string
  status: "DELETED"
  affectedArticleCount: number
  cachePurged?: boolean | null
  pendingReferenceCleanup?: boolean
  lockSkipped?: boolean
  failedArticleVersions?: Map<string, string>
}> {
  const {
    id,
    asset,
    expectedVersion,
    claimTime,
    editorUserId,
    cachePurged,
    requirePendingReferences,
    deadlineMs,
    nonBlockingLock,
    skipArticleVersions,
  } = input
  const maxAttemptsPerBatch = 4
  const maxBatches = Math.max(1, input.maxBatches ?? DEFAULT_MAX_CLEANUP_BATCHES)
  const batchSize = Math.max(1, input.batchSize ?? CLEANUP_BATCH_SIZE)
  const canonicalUrl = canonicalizeAssetUrl(asset.publicUrl)
  const urlCandidates = buildCanonicalUrlCandidates(asset.publicUrl)

  let totalRewrittenCount = 0
  let tombstoneWritten = false
  let stoppedEarlyByCapOrBudget = false
  let lockSkipped = false
  const unrewritableArticleIds = new Set<string>()
  const newlyFailedVersions = new Map<string, string>()

  // Filter out known-unrewritable articles ONLY when their Article.version hasn't changed.
  const preExcludedArticleIds = new Set<string>()
  if (skipArticleVersions && skipArticleVersions.size > 0) {
    const knownIds = [...skipArticleVersions.keys()]
    const currentVersions = await prisma.article.findMany({
      where: { id: { in: knownIds } },
      select: { id: true, version: true },
    })
    for (const row of currentVersions ?? []) {
      const recordedVersion = skipArticleVersions.get(row.id)
      if (recordedVersion && row.version === recordedVersion) {
        preExcludedArticleIds.add(row.id)
      } else {
        // Article was edited since failure -> re-attempt it now!
        skipArticleVersions.delete(row.id)
      }
    }
  }

  try {
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        stoppedEarlyByCapOrBudget = true
        break
      }

      let batchRewrittenCount = 0
      let batchDiscoveredCount = 0
      let batchHadWork = false
      let batchLockSkipped = false
      const batchUnrewritableVersions = new Map<string, string>()

      const remainingBudgetMs =
        deadlineMs !== undefined
          ? Math.max(250, deadlineMs - Date.now())
          : CLEANUP_BATCH_TX_TIMEOUT_MS
      const txTimeoutMs = Math.min(CLEANUP_BATCH_TX_TIMEOUT_MS, remainingBudgetMs)

      for (let attempt = 0; attempt < maxAttemptsPerBatch; attempt += 1) {
        let shouldRetry = false
        let attemptRewrittenCount = 0
        let attemptDiscoveredCount = 0
        let attemptLockSkipped = false
        const attemptUnrewritableVersions = new Map<string, string>()

        await prisma
          .$transaction(
            async (tx) => {
              const txWithOptional = tx as Prisma.TransactionClient & {
                unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
                $queryRaw?: Prisma.TransactionClient["$queryRaw"]
                $executeRaw?: Prisma.TransactionClient["$executeRaw"]
              }

              // Acquire locks in the EXACT global order:
              // (1) URL advisory lock FIRST -> (2) MediaAsset FOR UPDATE SECOND.
              if (nonBlockingLock) {
                if (canonicalUrl && typeof txWithOptional.$queryRaw === "function") {
                  const lockRows = await txWithOptional.$queryRaw<
                    Array<{ acquired: boolean }>
                  >(
                    Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext('media-url:' || ${canonicalUrl})) AS "acquired"`
                  )
                  if (!lockRows[0]?.acquired) {
                    attemptLockSkipped = true
                    return
                  }
                }
                if (typeof txWithOptional.$queryRaw === "function") {
                  const assetRows = await txWithOptional.$queryRaw<
                    Array<{ id: string }>
                  >(
                    Prisma.sql`SELECT "id" FROM "MediaAsset" WHERE "id" = ${id} FOR UPDATE SKIP LOCKED`
                  )
                  if (!Array.isArray(assetRows) || assetRows.length === 0) {
                    attemptLockSkipped = true
                    return
                  }
                }
              } else {
                if (
                  canonicalUrl &&
                  typeof txWithOptional.$executeRaw === "function"
                ) {
                  await txWithOptional.$executeRaw(
                    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-url:' || ${canonicalUrl}))`
                  )
                }
                if (typeof txWithOptional.$queryRaw === "function") {
                  await txWithOptional.$queryRaw(
                    Prisma.sql`SELECT "id" FROM "MediaAsset" WHERE "id" = ${id} FOR UPDATE`
                  )
                }
              }

              const excludeIds = [
                ...new Set([...preExcludedArticleIds, ...unrewritableArticleIds]),
              ]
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
                take: batchSize,
                select: articleForMediaSelect,
              })

              const articleById = new Map<string, ArticleForMedia>(
                (linkedArticles ?? []).map((article) => [article.id, article])
              )
              const unresolvedArticleIds = new Set<string>()
              const discoveredUnresolvedIds = new Set<string>()

              const remainingSlots = Math.max(0, batchSize - articleById.size)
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
                    take: Math.max(batchSize, remainingSlots),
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
                  attemptUnrewritableVersions.set(
                    candidate.id,
                    candidate.version ?? ""
                  )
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

              const txRef = tx.articleMediaReference as typeof tx.articleMediaReference & {
                upsert?: typeof tx.articleMediaReference.upsert
              }
              if (
                attemptUnrewritableVersions.size > 0 &&
                typeof txRef.upsert === "function"
              ) {
                for (const articleId of attemptUnrewritableVersions.keys()) {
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
            { timeout: txTimeoutMs }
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
          if (attemptLockSkipped) {
            batchLockSkipped = true
            break
          }
          tombstoneWritten = true
          batchRewrittenCount = attemptRewrittenCount
          batchDiscoveredCount = attemptDiscoveredCount
          batchHadWork = attemptDiscoveredCount > 0
          for (const [failedId, ver] of attemptUnrewritableVersions.entries()) {
            batchUnrewritableVersions.set(failedId, ver)
          }
          break
        }
      }

      if (batchLockSkipped) {
        lockSkipped = true
        stoppedEarlyByCapOrBudget = true
        break
      }

      totalRewrittenCount += batchRewrittenCount
      if (batchRewrittenCount > 0) {
        invalidatePublicPages()
      }
      for (const [failedId, ver] of batchUnrewritableVersions.entries()) {
        unrewritableArticleIds.add(failedId)
        newlyFailedVersions.set(failedId, ver)
      }

      if (!batchHadWork || batchDiscoveredCount < batchSize) {
        break
      }

      if (batchIndex === maxBatches - 1) {
        stoppedEarlyByCapOrBudget = true
      }
    }
  } finally {
    if (totalRewrittenCount > 0) {
      invalidatePublicPages()
    }
  }

  if (unrewritableArticleIds.size > 0 && !skipArticleVersions) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  if (stoppedEarlyByCapOrBudget) {
    const remaining =
      lockSkipped ||
      (await hasRemainingPendingReferences(id, urlCandidates))
    if (remaining) {
      return {
        assetId: id,
        status: "DELETED",
        affectedArticleCount: totalRewrittenCount,
        pendingReferenceCleanup: true,
        ...(lockSkipped ? { lockSkipped: true } : {}),
        ...(newlyFailedVersions.size > 0
          ? { failedArticleVersions: newlyFailedVersions }
          : {}),
        ...(cachePurged !== undefined ? { cachePurged } : {}),
      }
    }
  }

  if (unrewritableArticleIds.size > 0) {
    return {
      assetId: id,
      status: "DELETED",
      affectedArticleCount: totalRewrittenCount,
      pendingReferenceCleanup: true,
      failedArticleVersions: newlyFailedVersions,
      ...(cachePurged !== undefined ? { cachePurged } : {}),
    }
  }

  failedCleanupBackoff.delete(id)
  failedArticlesByAsset.delete(id)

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
 * Best-effort strictly time-bounded background cleanup for `DELETED` tombstones
 * with pending references:
 * - Enforces `deadlineMs` across every asset AND every batch, with non-blocking
 *   locks (`pg_try_advisory_xact_lock` + `FOR UPDATE SKIP LOCKED`) so an active
 *   URL lock or large article batch can NEVER stall `listMediaAssets`.
 * - Rotates across assets (`id > cleanupCursorAssetId`) AND skips known-failed
 *   articles within an asset (`failedArticlesByAsset`, version-invalidated) so
 *   50 broken drafts inside one asset can NEVER starve the 51st clean article!
 */
export async function reconcilePendingDeletedAssetCleanups(options?: {
  maxAssets?: number
  maxDurationMs?: number
  maxBatchesPerAsset?: number
  batchSize?: number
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

  const maxAssets = Math.max(1, options?.maxAssets ?? 3)
  const maxDurationMs = Math.max(100, options?.maxDurationMs ?? 800)
  const maxBatchesPerAsset = Math.max(1, options?.maxBatchesPerAsset ?? 1)
  const batchSize = Math.max(1, options?.batchSize ?? 10)
  const scanLimit = Math.max(maxAssets * 4, 25)
  const deadlineMs = Date.now() + maxDurationMs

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
    if (processedAssets >= maxAssets || Date.now() >= deadlineMs) {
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

    let knownFailedForAsset = failedArticlesByAsset.get(asset.id)
    if (!knownFailedForAsset) {
      knownFailedForAsset = new Map<string, string>()
      if (failedArticlesByAsset.size >= MAX_BACKOFF_ENTRIES) {
        const oldestKey = failedArticlesByAsset.keys().next().value
        if (oldestKey !== undefined) {
          failedArticlesByAsset.delete(oldestKey)
        }
      }
      failedArticlesByAsset.set(asset.id, knownFailedForAsset)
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
        batchSize,
        deadlineMs,
        nonBlockingLock: true,
        skipArticleVersions: knownFailedForAsset,
      })

      if (res.failedArticleVersions) {
        for (const [aid, ver] of res.failedArticleVersions.entries()) {
          knownFailedForAsset.set(aid, ver)
        }
      }

      if (!res.pendingReferenceCleanup && !res.lockSkipped) {
        cleanedCount += 1
      } else if (
        res.affectedArticleCount === 0 &&
        !res.lockSkipped &&
        (res.failedArticleVersions?.size ?? 0) === 0
      ) {
        // Zero new cleanable articles left (all remaining are known-unrewritable
        // broken drafts) -> put asset into version-keyed backoff so repeated loads
        // skip it in O(1) until one of its linked articles is edited.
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
    } catch {
      // Transient error or timeout within budget — move on cleanly.
    }
  }

  return cleanedCount
}

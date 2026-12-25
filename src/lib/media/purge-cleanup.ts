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
const DEFAULT_AUTHORITATIVE_BUDGET_MS = 10_000
const AUTHORITATIVE_BATCH_PARSE_BUDGET_MS = 2_500
const FAILED_CLEANUP_BACKOFF_MS = 60_000
const MAX_BACKOFF_ENTRIES = 500
const INTERACTIVE_LOCK_TIMEOUT_MS = 150

let cleanupCursorAssetId: string | null = null
const failedCleanupBackoff = new Map<
  string,
  { nextRetryAt: number; versionSignature: string }
>()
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

export function isLockTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const seen = new Set<unknown>()
  const queue: unknown[] = [error]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || typeof current !== "object" || seen.has(current)) continue
    seen.add(current)
    const rec = current as Record<string, unknown>
    if (rec.code === "55P03" || rec.originalCode === "55P03") {
      return true
    }
    if (rec.meta && typeof rec.meta === "object") queue.push(rec.meta)
    if (rec.driverAdapterError && typeof rec.driverAdapterError === "object") {
      queue.push(rec.driverAdapterError)
    }
    if (rec.cause && typeof rec.cause === "object") queue.push(rec.cause)
  }
  return false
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

async function hasRemainingPendingReferences(
  assetId: string,
  urlCandidates: string[]
): Promise<boolean> {
  const prismaWithRaw = prisma as typeof prisma & {
    $queryRaw?: typeof prisma.$queryRaw
    articleMediaReference?: typeof prisma.articleMediaReference
    unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
  }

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
 * After Worker has authoritatively confirmed `DELETED`, clean up linked articles
 * in bounded committed batches:
 * - In interactive (`nonBlockingLock` / `deadlineMs`) mode: parses MDX rewrites
 *   BEFORE opening the write transaction, checks `deadlineMs` after EACH article
 *   (committing at least 1 article so heavy docs still advance!), and enforces
 *   `SET LOCAL lock_timeout` + `pg_try_advisory_xact_lock` + `FOR UPDATE SKIP LOCKED`
 *   so locked `Article`/`ArticleMediaReference` rows never block `listMediaAssets`.
 * - Preserves `failedArticlesByAsset` and returns `pendingReferenceCleanup: true`
 *   whenever skipped known-failed drafts still remain in DB.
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
        skipArticleVersions.delete(row.id)
      }
    }
  }

  // Interactive non-blocking mode parses MDX OUTSIDE the write transaction so
  // CPU-heavy 57 KB Markdown articles never cause DB transaction timeouts (P2028)
  // and `deadlineMs` stops parsing after every single article!
  if (nonBlockingLock && deadlineMs !== undefined) {
    const prismaWithOptional = prisma as typeof prisma & {
      unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
    }
    try {
      for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
        if (batchIndex > 0 && Date.now() >= deadlineMs) {
          stoppedEarlyByCapOrBudget = true
          break
        }

        const excludeIds = [
          ...new Set([...preExcludedArticleIds, ...unrewritableArticleIds]),
        ]
        const linkedArticles = await prisma.article.findMany({
          where: {
            ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
            mediaReferences: {
              some: { mediaAssetId: id },
            },
          },
          orderBy: { id: "asc" },
          take: batchSize,
          select: articleForMediaSelect,
        })

        const articleById = new Map<string, ArticleForMedia>(
          (linkedArticles ?? []).map((a) => [a.id, a])
        )
        const unresolvedArticleIds = new Set<string>()
        const discoveredUnresolvedIdsByArticle = new Map<string, string[]>()

        if (
          urlCandidates.length > 0 &&
          typeof prismaWithOptional.unresolvedMediaReference?.findMany ===
            "function"
        ) {
          const unresolvedRefs =
            await prismaWithOptional.unresolvedMediaReference.findMany({
              where: {
                publicUrl: { in: urlCandidates },
                ...(excludeIds.length > 0
                  ? { articleId: { notIn: excludeIds } }
                  : {}),
              },
              orderBy: { id: "asc" },
              take: batchSize,
              select: { id: true, articleId: true },
            })
          const missingIds: string[] = []
          for (const ref of unresolvedRefs ?? []) {
            const already = articleById.has(ref.articleId)
            if (!already && articleById.size + missingIds.length >= batchSize) {
              continue
            }
            unresolvedArticleIds.add(ref.articleId)
            if (typeof ref.id === "string") {
              const list = discoveredUnresolvedIdsByArticle.get(ref.articleId) ?? []
              list.push(ref.id)
              discoveredUnresolvedIdsByArticle.set(ref.articleId, list)
            }
            if (!already && !missingIds.includes(ref.articleId)) {
              missingIds.push(ref.articleId)
            }
          }
          if (missingIds.length > 0) {
            const extra = await prisma.article.findMany({
              where: { id: { in: missingIds } },
              select: articleForMediaSelect,
            })
            for (const row of extra ?? []) {
              articleById.set(row.id, row)
            }
          }
        }

        if (articleById.size === 0) {
          break
        }

        // Parse candidates OUTSIDE any DB transaction, checking deadlineMs after
        // each article while guaranteeing at least 1 article is processed.
        const preparedRewrites: Array<ArticleRewrite & { searchDocument: string }> = []
        const cleanableArticleIds = new Set<string>()
        const batchFailedVersions = new Map<string, string>()
        let processedInBatch = 0

        for (const candidate of articleById.values()) {
          if (processedInBatch > 0 && Date.now() >= deadlineMs) {
            stoppedEarlyByCapOrBudget = true
            break
          }
          processedInBatch += 1
          try {
            const [rewrite] = await buildArticleRewrites(asset, [candidate], {
              skipMdxWhenNoImageSyntax: true,
            })
            if (rewrite) {
              preparedRewrites.push({
                ...rewrite,
                searchDocument: buildSearchDocument({
                  title: rewrite.article.title,
                  desc: rewrite.article.desc,
                  category: rewrite.article.category,
                  tags: rewrite.article.tags,
                  content: rewrite.content,
                }),
              })
            }
            cleanableArticleIds.add(candidate.id)
          } catch {
            batchFailedVersions.set(candidate.id, candidate.version ?? "")
          }
        }

        for (const [aid, ver] of batchFailedVersions.entries()) {
          unrewritableArticleIds.add(aid)
          newlyFailedVersions.set(aid, ver)
        }

        if (cleanableArticleIds.size === 0 && batchFailedVersions.size > 0) {
          if (processedInBatch < articleById.size || articleById.size >= batchSize) {
            stoppedEarlyByCapOrBudget = true
          }
          continue
        }

        // Fast, bounded write transaction with explicit PostgreSQL lock_timeout
        // so locked Article or ArticleMediaReference rows abort in <= 150ms!
        const lockTimeoutMs = Math.max(
          50,
          Math.min(INTERACTIVE_LOCK_TIMEOUT_MS, deadlineMs - Date.now())
        )
        let batchCommittedRewrites = 0

        try {
          await prisma.$transaction(
            async (tx) => {
              const txRaw = tx as Prisma.TransactionClient & {
                unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
                $queryRaw?: Prisma.TransactionClient["$queryRaw"]
                $executeRaw?: Prisma.TransactionClient["$executeRaw"]
              }
              if (typeof txRaw.$executeRaw === "function") {
                await txRaw.$executeRaw(
                  Prisma.sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
                )
              }
              if (canonicalUrl && typeof txRaw.$queryRaw === "function") {
                const lockRows = await txRaw.$queryRaw<
                  Array<{ acquired: boolean }>
                >(
                  Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext('media-url:' || ${canonicalUrl})) AS "acquired"`
                )
                if (!lockRows[0]?.acquired) {
                  lockSkipped = true
                  return
                }
              }
              if (typeof txRaw.$queryRaw === "function") {
                const assetRows = await txRaw.$queryRaw<Array<{ id: string }>>(
                  Prisma.sql`SELECT "id" FROM "MediaAsset" WHERE "id" = ${id} FOR UPDATE SKIP LOCKED`
                )
                if (!Array.isArray(assetRows) || assetRows.length === 0) {
                  lockSkipped = true
                  return
                }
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
                    `Media asset permanently deleted: ${asset.displayName}`
                  )
                  committedCleanIds.push(rewrite.article.id)
                  batchCommittedRewrites += 1
                } catch (error) {
                  if (isPrismaRecordNotFound(error)) {
                    // Article was edited concurrently; leave its ref for next pass.
                    stoppedEarlyByCapOrBudget = true
                    continue
                  }
                  throw error
                }
              }

              // Include already-clean articles (no rewrite needed)
              for (const cid of cleanableArticleIds) {
                if (
                  !preparedRewrites.some((r) => r.article.id === cid) &&
                  !committedCleanIds.includes(cid)
                ) {
                  committedCleanIds.push(cid)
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
                  typeof txRaw.unresolvedMediaReference?.deleteMany === "function"
                ) {
                  await txRaw.unresolvedMediaReference.deleteMany({
                    where: { id: { in: unresIdsToDelete } },
                  })
                }
              }

              const txRef = tx.articleMediaReference as typeof tx.articleMediaReference & {
                upsert?: typeof tx.articleMediaReference.upsert
              }
              if (batchFailedVersions.size > 0 && typeof txRef.upsert === "function") {
                for (const aid of batchFailedVersions.keys()) {
                  if (unresolvedArticleIds.has(aid)) {
                    await txRef.upsert({
                      where: {
                        articleId_mediaAssetId: { articleId: aid, mediaAssetId: id },
                      },
                      create: {
                        articleId: aid,
                        mediaAssetId: id,
                        contentReferenceCount: 1,
                        coverReference: false,
                      },
                      update: {},
                    })
                  }
                }
                const failedUnresIds = [...batchFailedVersions.keys()].flatMap(
                  (aid) => discoveredUnresolvedIdsByArticle.get(aid) ?? []
                )
                if (
                  failedUnresIds.length > 0 &&
                  typeof txRaw.unresolvedMediaReference?.deleteMany === "function"
                ) {
                  await txRaw.unresolvedMediaReference.deleteMany({
                    where: { id: { in: failedUnresIds } },
                  })
                }
              }
            },
            { timeout: Math.max(500, Math.min(5_000, lockTimeoutMs * 4)) }
          )
        } catch (error) {
          if (isLockTimeoutError(error) || isRetryableTransactionConflict(error)) {
            lockSkipped = true
            stoppedEarlyByCapOrBudget = true
            break
          }
          throw error
        }

        if (lockSkipped) {
          stoppedEarlyByCapOrBudget = true
          break
        }

        totalRewrittenCount += batchCommittedRewrites
        if (batchCommittedRewrites > 0) {
          invalidatePublicPages()
        }

        if (
          processedInBatch < articleById.size ||
          articleById.size >= batchSize ||
          batchIndex === maxBatches - 1
        ) {
          stoppedEarlyByCapOrBudget = true
        }
      }
    } finally {
      if (totalRewrittenCount > 0) {
        invalidatePublicPages()
      }
    }

    const stillHasRefs =
      lockSkipped ||
      stoppedEarlyByCapOrBudget ||
      preExcludedArticleIds.size > 0 ||
      unrewritableArticleIds.size > 0
        ? await hasRemainingPendingReferences(id, urlCandidates)
        : false

    if (stillHasRefs) {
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

    failedCleanupBackoff.delete(id)
    failedArticlesByAsset.delete(id)
    return {
      assetId: id,
      status: "DELETED",
      affectedArticleCount: totalRewrittenCount,
      ...(cachePurged !== undefined ? { cachePurged } : {}),
    }
  }

  // Authoritative blocking mode (explicit admin ?purge=1 / ?retry=1):
  // Parses MDX rewrites OUTSIDE the DB write transaction with a bounded CPU
  // budget so heavy 150-260 KB articles NEVER hit Prisma P2028 transaction
  // timeouts, commits short CAS write transactions per batch, and returns
  // `pendingReferenceCleanup: true` when hitting the budget so the next retry
  // continues from committed progress.
  const authoritativeDeadlineMs =
    deadlineMs ?? Date.now() + DEFAULT_AUTHORITATIVE_BUDGET_MS
  const prismaWithOptional = prisma as typeof prisma & {
    unresolvedMediaReference?: typeof prisma.unresolvedMediaReference
  }
  const versionConflictCounts = new Map<string, number>()

  try {
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      if (batchIndex > 0 && Date.now() >= authoritativeDeadlineMs) {
        stoppedEarlyByCapOrBudget = true
        break
      }

      const excludeIds = [
        ...new Set([...preExcludedArticleIds, ...unrewritableArticleIds]),
      ]
      const linkedArticles = await prisma.article.findMany({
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
      const discoveredUnresolvedIdsByArticle = new Map<string, string[]>()
      let discoveredUnresolvedTotal = 0

      if (
        urlCandidates.length > 0 &&
        typeof prismaWithOptional.unresolvedMediaReference?.findMany ===
          "function"
      ) {
        const unresolvedRefs =
          await prismaWithOptional.unresolvedMediaReference.findMany({
            where: {
              publicUrl: { in: urlCandidates },
              ...(excludeIds.length > 0
                ? { articleId: { notIn: excludeIds } }
                : {}),
            },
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
          unresolvedArticleIds.add(ref.articleId)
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
        if (batchIndex === 0 && requirePendingReferences) {
          // Verify inside a locked snapshot before throwing NOT_RETRYABLE so
          // a concurrent reference write/conversion cannot cause a false 409.
          let foundInLockedSnapshot = false
          await prisma.$transaction(async (tx) => {
            const txWithOptional = tx as Prisma.TransactionClient & {
              unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
              $queryRaw?: Prisma.TransactionClient["$queryRaw"]
              $executeRaw?: Prisma.TransactionClient["$executeRaw"]
            }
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
            const lockedLinked = await tx.article.findMany({
              where: {
                ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
                mediaReferences: { some: { mediaAssetId: id } },
              },
              take: 1,
              select: { id: true },
            })
            const lockedUnres =
              urlCandidates.length > 0 &&
              typeof txWithOptional.unresolvedMediaReference?.findMany ===
                "function"
                ? await txWithOptional.unresolvedMediaReference.findMany({
                    where: {
                      publicUrl: { in: urlCandidates },
                      ...(excludeIds.length > 0
                        ? { articleId: { notIn: excludeIds } }
                        : {}),
                    },
                    take: 1,
                    select: { id: true },
                  })
                : []
            if (
              (lockedLinked?.length ?? 0) > 0 ||
              (lockedUnres?.length ?? 0) > 0
            ) {
              foundInLockedSnapshot = true
            }
          })
          if (foundInLockedSnapshot) {
            continue
          }
          throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
        }

        if (!tombstoneWritten) {
          await prisma.$transaction(async (tx) => {
            const txWithOptional = tx as Prisma.TransactionClient & {
              $queryRaw?: Prisma.TransactionClient["$queryRaw"]
              $executeRaw?: Prisma.TransactionClient["$executeRaw"]
            }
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
          })
          tombstoneWritten = true
        }
        break
      }

      // Compute MDX rewrites & search documents OUTSIDE any DB transaction so
      // heavy documents never time out the transaction. Always process at least
      // 1 article per batch so even 260 KB articles steadily advance.
      const batchParseDeadlineMs = Math.min(
        authoritativeDeadlineMs,
        Date.now() + AUTHORITATIVE_BATCH_PARSE_BUDGET_MS
      )
      const preparedRewrites: Array<ArticleRewrite & { searchDocument: string }> =
        []
      const cleanableArticleIds = new Set<string>()
      const batchUnrewritableVersions = new Map<string, string>()
      let processedInBatch = 0

      for (const candidate of articleById.values()) {
        if (processedInBatch > 0 && Date.now() >= batchParseDeadlineMs) {
          stoppedEarlyByCapOrBudget = true
          break
        }
        processedInBatch += 1
        try {
          const [rewrite] = await buildArticleRewrites(asset, [candidate], {
            skipMdxWhenNoImageSyntax: true,
          })
          if (rewrite) {
            preparedRewrites.push({
              ...rewrite,
              searchDocument: buildSearchDocument({
                title: rewrite.article.title,
                desc: rewrite.article.desc,
                category: rewrite.article.category,
                tags: rewrite.article.tags,
                content: rewrite.content,
              }),
            })
          }
          cleanableArticleIds.add(candidate.id)
        } catch {
          batchUnrewritableVersions.set(candidate.id, candidate.version ?? "")
        }
      }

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
                $queryRaw?: Prisma.TransactionClient["$queryRaw"]
                $executeRaw?: Prisma.TransactionClient["$executeRaw"]
              }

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
                    `Media asset permanently deleted: ${asset.displayName}`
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

              for (const cid of cleanableArticleIds) {
                if (
                  !preparedRewrites.some((r) => r.article.id === cid) &&
                  !committedCleanIds.includes(cid)
                ) {
                  committedCleanIds.push(cid)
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

              const txRef = tx.articleMediaReference as typeof tx.articleMediaReference & {
                upsert?: typeof tx.articleMediaReference.upsert
              }
              if (
                batchUnrewritableVersions.size > 0 &&
                typeof txRef.upsert === "function"
              ) {
                for (const articleId of batchUnrewritableVersions.keys()) {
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
                const failedUnresIds = [
                  ...batchUnrewritableVersions.keys(),
                ].flatMap(
                  (aid) => discoveredUnresolvedIdsByArticle.get(aid) ?? []
                )
                if (
                  failedUnresIds.length > 0 &&
                  typeof txWithOptional.unresolvedMediaReference?.deleteMany ===
                    "function"
                ) {
                  await txWithOptional.unresolvedMediaReference.deleteMany({
                    where: { id: { in: failedUnresIds } },
                  })
                }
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
            },
            { timeout: CLEANUP_BATCH_TX_TIMEOUT_MS }
          )

          tombstoneWritten = true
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
      if (batchCommittedRewrites > 0) {
        invalidatePublicPages()
      }
      for (const [failedId, ver] of batchUnrewritableVersions.entries()) {
        unrewritableArticleIds.add(failedId)
        newlyFailedVersions.set(failedId, ver)
      }

      for (const conflictId of conflictedArticleIds) {
        const count = (versionConflictCounts.get(conflictId) ?? 0) + 1
        versionConflictCounts.set(conflictId, count)
        if (count >= maxAttemptsPerBatch) {
          throw new Error("ARTICLE_VERSION_CONFLICT")
        }
      }

      if (Date.now() >= authoritativeDeadlineMs) {
        stoppedEarlyByCapOrBudget = true
        break
      }

      const moreInBatch = processedInBatch < articleById.size
      const fullBatchFetched =
        articleById.size >= batchSize || discoveredUnresolvedTotal >= batchSize
      if (!moreInBatch && !fullBatchFetched && conflictedArticleIds.size === 0) {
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

  if (
    stoppedEarlyByCapOrBudget ||
    preExcludedArticleIds.size > 0 ||
    unrewritableArticleIds.size > 0
  ) {
    const remaining = await hasRemainingPendingReferences(id, urlCandidates)
    if (remaining) {
      return {
        assetId: id,
        status: "DELETED",
        affectedArticleCount: totalRewrittenCount,
        pendingReferenceCleanup: true,
        ...(newlyFailedVersions.size > 0
          ? { failedArticleVersions: newlyFailedVersions }
          : {}),
        ...(cachePurged !== undefined ? { cachePurged } : {}),
      }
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

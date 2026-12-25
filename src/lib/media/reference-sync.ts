import { Prisma, type Article, type MediaAssetStatus } from "@prisma/client"

import {
  canonicalizeReferenceUrl,
  extractFallbackImageReferencesDetailed,
  extractImageReferencesDetailed,
  mayContainImageSyntax,
  normalizeReferenceUrl,
  uncertainPatternMatchesCanonicalUrl,
  type UncertainUrlPattern,
} from "@/lib/media/references"

export type ArticleUrlReferenceCount = {
  contentReferenceCount: number
  coverReference: boolean
}

export type CollectedArticleReferences = {
  refsByUrl: Map<string, ArticleUrlReferenceCount>
  parseFailed: boolean
  uncertainPatterns: UncertainUrlPattern[]
}

const BLOCKED_REFERENCE_STATUSES = new Set<MediaAssetStatus>([
  "DELETING",
  "DELETE_FAILED",
  "DELETED",
])

export function normalizeAssetUrl(url: string): string {
  return normalizeReferenceUrl(url)
}

export function canonicalizeAssetUrl(url: string): string {
  return canonicalizeReferenceUrl(url)
}

export function collectArticleMediaUrlReferencesDetailed(
  content: string,
  cover: string | null
): CollectedArticleReferences {
  const refsByUrl = new Map<string, ArticleUrlReferenceCount>()
  let parseFailed = false
  let uncertainPatterns: UncertainUrlPattern[] = []

  if (mayContainImageSyntax(content)) {
    try {
      const detailed = extractImageReferencesDetailed(content)
      if (detailed.hasDynamicImgSrc) {
        parseFailed = true
        uncertainPatterns = detailed.uncertainPatterns
      }
      for (const reference of detailed.references) {
        const canonicalUrl = canonicalizeAssetUrl(reference.url)
        if (!canonicalUrl) {
          continue
        }

        const existing = refsByUrl.get(canonicalUrl)
        if (existing) {
          existing.contentReferenceCount += reference.count
        } else {
          refsByUrl.set(canonicalUrl, {
            contentReferenceCount: reference.count,
            coverReference: false,
          })
        }
      }
    } catch {
      // Allow draft/in-progress MDX or raw non-self-closing HTML `<img src="...">`
      // to save without failing, while flagging parseFailed AND extracting fallback
      // image URLs + conservative uncertain patterns so newly added images are
      // still tracked and protected from deletion.
      parseFailed = true
      const fallback = extractFallbackImageReferencesDetailed(content)
      uncertainPatterns = fallback.uncertainPatterns
      for (const reference of fallback.references) {
        const canonicalUrl = canonicalizeAssetUrl(reference.url)
        if (!canonicalUrl) {
          continue
        }
        const existing = refsByUrl.get(canonicalUrl)
        if (existing) {
          existing.contentReferenceCount += reference.count
        } else {
          refsByUrl.set(canonicalUrl, {
            contentReferenceCount: reference.count,
            coverReference: false,
          })
        }
      }
    }
  }

  if (cover !== null) {
    const canonicalCover = canonicalizeAssetUrl(cover)
    if (canonicalCover) {
      const existing = refsByUrl.get(canonicalCover)
      if (existing) {
        existing.coverReference = true
      } else {
        refsByUrl.set(canonicalCover, {
          contentReferenceCount: 0,
          coverReference: true,
        })
      }
    }
  }

  return { refsByUrl, parseFailed, uncertainPatterns }
}

export function collectArticleMediaUrlReferences(
  content: string,
  cover: string | null
): Map<string, ArticleUrlReferenceCount> {
  return collectArticleMediaUrlReferencesDetailed(content, cover).refsByUrl
}

function buildCandidatePublicUrls(urls: Iterable<string>): string[] {
  return [
    ...new Set(
      [...urls].flatMap((url) =>
        url.endsWith("://") ? [url] : [url, `${url}/`]
      )
    ),
  ]
}

type LockedMediaAssetRow = {
  id: string
  publicUrl: string
  status?: MediaAssetStatus
}

async function lockAndFindMatchedAssets(
  tx: Prisma.TransactionClient,
  candidateUrls: string[]
): Promise<LockedMediaAssetRow[]> {
  if (candidateUrls.length === 0) return []

  const txWithRaw = tx as Prisma.TransactionClient & {
    $queryRaw?: Prisma.TransactionClient["$queryRaw"]
  }

  // Acquire PostgreSQL FOR SHARE row locks in deterministic ID order so article saves
  // serialize cleanly against concurrent deleteMediaAsset (which takes FOR UPDATE /
  // FOR NO KEY UPDATE when transitioning MediaAsset.status -> DELETING), while
  // allowing multiple concurrent article saves referencing the same asset to proceed.
  if (typeof txWithRaw.$queryRaw === "function") {
    return txWithRaw.$queryRaw<LockedMediaAssetRow[]>(
      Prisma.sql`
        SELECT "id", "publicUrl", "status"
        FROM "MediaAsset"
        WHERE "publicUrl" IN (${Prisma.join(candidateUrls)})
        ORDER BY "id" ASC
        FOR SHARE
      `
    )
  }

  return tx.mediaAsset.findMany({
    where: {
      publicUrl: { in: candidateUrls },
    },
    select: {
      id: true,
      publicUrl: true,
      status: true,
    },
  })
}

async function lockUnresolvedUrls(
  tx: Prisma.TransactionClient,
  canonicalUrls: string[]
): Promise<boolean> {
  if (canonicalUrls.length === 0) return false
  const txWithRaw = tx as Prisma.TransactionClient & {
    $executeRaw?: Prisma.TransactionClient["$executeRaw"]
  }
  if (typeof txWithRaw.$executeRaw !== "function") return false

  // Acquire transaction-scoped advisory locks in deterministic sorted order so
  // concurrent UnresolvedMediaReference insert and upsertProjectedMediaAsset
  // cannot miss each other.
  const sorted = [...new Set(canonicalUrls)].sort()
  for (const url of sorted) {
    await txWithRaw.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-url:' || ${url}))`
    )
  }
  return true
}

export async function syncArticleMediaReferences(
  tx: Prisma.TransactionClient,
  article: Pick<Article, "id" | "content" | "cover"> & {
    mediaReferencesIncomplete?: boolean
  },
  precomputed?: CollectedArticleReferences
): Promise<void> {
  const { refsByUrl, parseFailed, uncertainPatterns } =
    precomputed ??
    collectArticleMediaUrlReferencesDetailed(article.content, article.cover)

  const txWithOptionalModels = tx as Prisma.TransactionClient & {
    unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
    article?: Prisma.TransactionClient["article"]
    $executeRaw?: Prisma.TransactionClient["$executeRaw"]
  }

  // Serialize incomplete / uncertain-expression article saves against
  // deleteMediaAsset / retryMediaAssetDeletion claim transactions (which take
  // the exclusive 'media-incomplete-draft-guard' advisory lock) to prevent
  // READ COMMITTED write-skew between marking mediaReferencesIncomplete and
  // transitioning MediaAsset -> DELETING.
  if (parseFailed && typeof txWithOptionalModels.$executeRaw === "function") {
    await txWithOptionalModels.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtext('media-incomplete-draft-guard'))`
    )
  }

  // Update mediaReferencesIncomplete flag only if caller hasn't already persisted it.
  if (parseFailed) {
    if (
      article.mediaReferencesIncomplete !== true &&
      txWithOptionalModels.article?.update
    ) {
      await txWithOptionalModels.article.update({
        where: { id: article.id },
        data: { mediaReferencesIncomplete: true },
      })
    }
  } else if (
    article.mediaReferencesIncomplete === true &&
    txWithOptionalModels.article?.update
  ) {
    await txWithOptionalModels.article.update({
      where: { id: article.id },
      data: { mediaReferencesIncomplete: false },
    })
  }

  // Acquire ALL URL advisory locks FIRST (for both existing unresolved refs of
  // this article and newly referenced URLs), then lock MediaAsset rows FOR SHARE,
  // THEN delete UnresolvedMediaReference -> ArticleMediaReference.
  // This matches the EXACT global lock order of upsertProjectedMediaAsset and
  // finalizeRemotePurgedAsset: (1) URL advisory lock -> (2) MediaAsset -> (3) Unresolved -> (4) Resolved,
  // eliminating 40P01 deadlocks regardless of whether edit or projection starts first!
  const existingUnresolvedUrls: string[] = []
  if (!parseFailed && txWithOptionalModels.unresolvedMediaReference?.findMany) {
    const existingUnresolved =
      await txWithOptionalModels.unresolvedMediaReference.findMany({
        where: { articleId: article.id },
        select: { publicUrl: true },
      })
    for (const row of existingUnresolved ?? []) {
      const canonical = canonicalizeAssetUrl(row.publicUrl)
      if (canonical) {
        existingUnresolvedUrls.push(canonical)
      }
    }
  }

  const allUrlsToLock = [...new Set([...existingUnresolvedUrls, ...refsByUrl.keys()])]
  if (allUrlsToLock.length > 0) {
    await lockUnresolvedUrls(tx, allUrlsToLock)
  }

  const candidateUrls = buildCandidatePublicUrls(refsByUrl.keys())
  const matchedAssets = await lockAndFindMatchedAssets(tx, candidateUrls)

  for (const asset of matchedAssets) {
    if (asset.status && BLOCKED_REFERENCE_STATUSES.has(asset.status)) {
      throw new Error("MEDIA_ASSET_DELETING")
    }
  }

  // Conservative write-time protection: if this article contains an uncertain /
  // truncated / dynamic image expression that could resolve to a currently
  // DELETING / DELETE_FAILED / DELETED managed asset, reject saving it!
  if (
    uncertainPatterns.length > 0 &&
    typeof tx.mediaAsset?.findMany === "function"
  ) {
    const blockedAssets = await tx.mediaAsset.findMany({
      where: {
        status: { in: ["DELETING", "DELETE_FAILED", "DELETED"] },
      },
      select: {
        id: true,
        publicUrl: true,
        status: true,
      },
    })
    for (const blocked of blockedAssets ?? []) {
      const canonicalBlocked = canonicalizeAssetUrl(blocked.publicUrl)
      if (
        canonicalBlocked &&
        uncertainPatterns.some((pattern) =>
          uncertainPatternMatchesCanonicalUrl(pattern, canonicalBlocked)
        )
      ) {
        throw new Error("MEDIA_ASSET_DELETING")
      }
    }
  }

  // Now that URL locks & MediaAsset FOR SHARE locks are held in canonical global
  // order, safely replace UnresolvedMediaReference -> ArticleMediaReference.
  if (!parseFailed) {
    if (txWithOptionalModels.unresolvedMediaReference?.deleteMany) {
      await txWithOptionalModels.unresolvedMediaReference.deleteMany({
        where: { articleId: article.id },
      })
    }

    await tx.articleMediaReference.deleteMany({
      where: { articleId: article.id },
    })
  }

  if (refsByUrl.size === 0) {
    return
  }

  const matchedByCanonical = new Map<string, { id: string }>()
  for (const asset of matchedAssets) {
    matchedByCanonical.set(canonicalizeAssetUrl(asset.publicUrl), {
      id: asset.id,
    })
  }

  const resolvedRows: Array<{
    articleId: string
    mediaAssetId: string
    contentReferenceCount: number
    coverReference: boolean
  }> = []
  const unresolvedRows: Array<{
    articleId: string
    publicUrl: string
    contentReferenceCount: number
    coverReference: boolean
  }> = []

  for (const [canonicalUrl, counts] of refsByUrl.entries()) {
    const matched = matchedByCanonical.get(canonicalUrl)
    if (matched) {
      resolvedRows.push({
        articleId: article.id,
        mediaAssetId: matched.id,
        contentReferenceCount: counts.contentReferenceCount,
        coverReference: counts.coverReference,
      })
    } else {
      unresolvedRows.push({
        articleId: article.id,
        publicUrl: canonicalUrl,
        contentReferenceCount: counts.contentReferenceCount,
        coverReference: counts.coverReference,
      })
    }
  }

  if (parseFailed) {
    // Additive upsert when MDX parse failed so previously tracked body references stay intact
    // while newly added non-self-closing `<img>` or cover URLs are also recorded.
    const txRef = tx.articleMediaReference as typeof tx.articleMediaReference & {
      upsert?: typeof tx.articleMediaReference.upsert
    }
    for (const row of resolvedRows) {
      if (typeof txRef.upsert === "function") {
        await txRef.upsert({
          where: {
            articleId_mediaAssetId: {
              articleId: row.articleId,
              mediaAssetId: row.mediaAssetId,
            },
          },
          create: row,
          update: {
            contentReferenceCount: row.contentReferenceCount,
            ...(row.coverReference ? { coverReference: true } : {}),
          },
        })
      }
    }
    const txUnres = txWithOptionalModels.unresolvedMediaReference as
      | (Prisma.TransactionClient["unresolvedMediaReference"] & {
          upsert?: Prisma.TransactionClient["unresolvedMediaReference"]["upsert"]
        })
      | undefined
    for (const row of unresolvedRows) {
      if (typeof txUnres?.upsert === "function") {
        await txUnres.upsert({
          where: {
            articleId_publicUrl: {
              articleId: row.articleId,
              publicUrl: row.publicUrl,
            },
          },
          create: row,
          update: {
            contentReferenceCount: row.contentReferenceCount,
            ...(row.coverReference ? { coverReference: true } : {}),
          },
        })
      }
    }
    return
  }

  if (resolvedRows.length > 0) {
    await tx.articleMediaReference.createMany({
      data: resolvedRows,
    })
  }

  if (
    unresolvedRows.length > 0 &&
    txWithOptionalModels.unresolvedMediaReference?.createMany
  ) {
    await txWithOptionalModels.unresolvedMediaReference.createMany({
      data: unresolvedRows,
      skipDuplicates: true,
    })
  }
}

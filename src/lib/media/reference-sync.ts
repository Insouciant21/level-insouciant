import { Prisma, type Article, type MediaAssetStatus } from "@prisma/client"

import {
  canonicalizeReferenceUrl,
  extractFallbackImageReferences,
  extractImageReferencesDetailed,
  normalizeReferenceUrl,
} from "@/lib/media/references"

export type ArticleUrlReferenceCount = {
  contentReferenceCount: number
  coverReference: boolean
}

export type CollectedArticleReferences = {
  refsByUrl: Map<string, ArticleUrlReferenceCount>
  parseFailed: boolean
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

function mayContainImageSyntax(content: string): boolean {
  return content.includes("![") || content.toLowerCase().includes("<img")
}

export function collectArticleMediaUrlReferencesDetailed(
  content: string,
  cover: string | null
): CollectedArticleReferences {
  const refsByUrl = new Map<string, ArticleUrlReferenceCount>()
  let parseFailed = false

  if (mayContainImageSyntax(content)) {
    try {
      const detailed = extractImageReferencesDetailed(content)
      if (detailed.hasDynamicImgSrc) {
        parseFailed = true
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
      // image URLs so newly added images are still tracked and protected from deletion.
      parseFailed = true
      for (const reference of extractFallbackImageReferences(content)) {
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

  return { refsByUrl, parseFailed }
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
  }
): Promise<void> {
  const { refsByUrl, parseFailed } = collectArticleMediaUrlReferencesDetailed(
    article.content,
    article.cover
  )

  const txWithOptionalModels = tx as Prisma.TransactionClient & {
    unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
    article?: Prisma.TransactionClient["article"]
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

  // When MDX parsing succeeded, replace all existing references cleanly.
  // Delete UnresolvedMediaReference FIRST, then ArticleMediaReference SECOND so
  // lock order matches set-based promotion (DELETE Unresolved -> INSERT Resolved):
  // if a concurrent promotion holds a lock on UnresolvedMediaReference, we block
  // until it commits and then cleanly see & delete its newly promoted row instead
  // of hitting P2002 or leaving stale refs behind.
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

  const candidateUrls = buildCandidatePublicUrls(refsByUrl.keys())
  let matchedAssets = await lockAndFindMatchedAssets(tx, candidateUrls)

  for (const asset of matchedAssets) {
    if (asset.status && BLOCKED_REFERENCE_STATUSES.has(asset.status)) {
      throw new Error("MEDIA_ASSET_DELETING")
    }
  }

  const matchedByCanonical = new Map<string, { id: string }>()
  for (const asset of matchedAssets) {
    matchedByCanonical.set(canonicalizeAssetUrl(asset.publicUrl), {
      id: asset.id,
    })
  }

  // Check if any URLs are unmatched; if so, take advisory URL locks and re-check
  // MediaAsset once to close the concurrent projection window before writing
  // UnresolvedMediaReference rows.
  const initiallyUnmatched = [...refsByUrl.keys()].filter(
    (url) => !matchedByCanonical.has(url)
  )
  if (initiallyUnmatched.length > 0) {
    const locked = await lockUnresolvedUrls(tx, initiallyUnmatched)
    if (locked) {
      const recheckCandidates = buildCandidatePublicUrls(initiallyUnmatched)
      const lateMatched = await lockAndFindMatchedAssets(tx, recheckCandidates)
      for (const asset of lateMatched) {
        if (asset.status && BLOCKED_REFERENCE_STATUSES.has(asset.status)) {
          throw new Error("MEDIA_ASSET_DELETING")
        }
        matchedByCanonical.set(canonicalizeAssetUrl(asset.publicUrl), {
          id: asset.id,
        })
      }
      matchedAssets = [...matchedAssets, ...lateMatched]
    }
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

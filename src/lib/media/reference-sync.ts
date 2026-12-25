import type { Article, MediaAssetStatus, Prisma } from "@prisma/client"

import {
  canonicalizeReferenceUrl,
  extractImageReferences,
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
  return (
    content.includes("![") ||
    content.toLowerCase().includes("<img")
  )
}

export function collectArticleMediaUrlReferencesDetailed(
  content: string,
  cover: string | null
): CollectedArticleReferences {
  const refsByUrl = new Map<string, ArticleUrlReferenceCount>()
  let parseFailed = false

  if (mayContainImageSyntax(content)) {
    try {
      for (const reference of extractImageReferences(content)) {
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
      // Allow draft/in-progress MDX with syntax errors to save without failing,
      // while flagging parseFailed so existing body references are preserved.
      parseFailed = true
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

  // If MDX parsing failed, preserve existing body references so deletion cannot
  // mistakenly treat images in a broken draft as unreferenced.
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

    if (refsByUrl.size > 0) {
      const coverCandidates = buildCandidatePublicUrls(refsByUrl.keys())
      const coverMatched = await tx.mediaAsset.findMany({
        where: {
          publicUrl: { in: coverCandidates },
        },
        select: {
          id: true,
          publicUrl: true,
          status: true,
        },
      })

      for (const asset of coverMatched) {
        if (asset.status && BLOCKED_REFERENCE_STATUSES.has(asset.status)) {
          throw new Error("MEDIA_ASSET_DELETING")
        }
      }
    }
    return
  }

  if (
    article.mediaReferencesIncomplete === true &&
    txWithOptionalModels.article?.update
  ) {
    await txWithOptionalModels.article.update({
      where: { id: article.id },
      data: { mediaReferencesIncomplete: false },
    })
  }

  await tx.articleMediaReference.deleteMany({
    where: { articleId: article.id },
  })

  if (txWithOptionalModels.unresolvedMediaReference?.deleteMany) {
    await txWithOptionalModels.unresolvedMediaReference.deleteMany({
      where: { articleId: article.id },
    })
  }

  if (refsByUrl.size === 0) {
    return
  }

  const candidateUrls = buildCandidatePublicUrls(refsByUrl.keys())

  const matchedAssets = await tx.mediaAsset.findMany({
    where: {
      publicUrl: { in: candidateUrls },
    },
    select: {
      id: true,
      publicUrl: true,
      status: true,
    },
  })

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

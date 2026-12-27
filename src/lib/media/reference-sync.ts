import { Prisma, type Article, type MediaAssetStatus } from "@prisma/client"

import {
  canonicalizeReferenceUrl,
  extractFallbackImageReferences,
  extractImageReferences,
  mayContainImageSyntax,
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
      // Allow draft/in-progress MDX or raw non-self-closing HTML `<img src="...">`
      // to save without failing, while flagging mediaReferencesIncomplete and
      // extracting standard Markdown/HTML fallback URLs.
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

function canonicalPublicUrlSql(column: string): Prisma.Sql {
  return Prisma.raw(`
    CASE
      WHEN btrim(${column}) ~* '^https?://[^/?#]+' THEN
        rtrim(
          regexp_replace(
            regexp_replace(
              lower(substring(btrim(${column}) FROM '(?i)^(https?://[^/?#]+)')),
              '^(http://[^/]+):0*80$', '\\1'
            ),
            '^(https://[^/]+):0*443$', '\\1'
          ) || COALESCE(
            substring(
              split_part(split_part(btrim(${column}), '?', 1), '#', 1)
              FROM '(?i)^https?://[^/?#]+(/.*)$'
            ),
            ''
          ),
          '/'
        )
      ELSE
        rtrim(split_part(split_part(btrim(${column}), '?', 1), '#', 1), '/')
    END
  `)
}

async function lockAndFindMatchedAssets(
  tx: Prisma.TransactionClient,
  canonicalUrls: string[],
  candidateUrls: string[]
): Promise<LockedMediaAssetRow[]> {
  if (canonicalUrls.length === 0) return []

  const txWithRaw = tx as Prisma.TransactionClient & {
    $queryRaw?: Prisma.TransactionClient["$queryRaw"]
  }

  // Acquire PostgreSQL FOR SHARE row locks in deterministic ID order so article
  // saves serialize cleanly against MediaAsset -> DELETING transitions.
  // Normalize MediaAsset."publicUrl" with the same HTTP(S) canonical rule
  // (lowercase scheme/host, strip default ports, preserve path case) so assets
  // stored with uppercase hosts or :80/:443 still match and enforce status checks.
  if (typeof txWithRaw.$queryRaw === "function") {
    return txWithRaw.$queryRaw<LockedMediaAssetRow[]>(
      Prisma.sql`
        SELECT "id", "publicUrl", "status"
        FROM "MediaAsset"
        WHERE ${canonicalPublicUrlSql('"publicUrl"')} IN (${Prisma.join(canonicalUrls)})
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

export async function syncArticleMediaReferences(
  tx: Prisma.TransactionClient,
  article: Pick<Article, "id" | "content" | "cover"> & {
    mediaReferencesIncomplete?: boolean
  },
  precomputed?: CollectedArticleReferences,
  options?: { enforceBlockedStatus?: boolean }
): Promise<void> {
  const enforceBlockedStatus = options?.enforceBlockedStatus ?? true
  const { refsByUrl, parseFailed } =
    precomputed ??
    collectArticleMediaUrlReferencesDetailed(article.content, article.cover)

  const txWithOptionalModels = tx as Prisma.TransactionClient & {
    unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
    article?: Prisma.TransactionClient["article"]
  }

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

  const canonicalUrls = [...refsByUrl.keys()]
  const candidateUrls = buildCandidatePublicUrls(canonicalUrls)
  const matchedAssets = await lockAndFindMatchedAssets(
    tx,
    canonicalUrls,
    candidateUrls
  )

  if (enforceBlockedStatus) {
    for (const asset of matchedAssets) {
      if (asset.status && BLOCKED_REFERENCE_STATUSES.has(asset.status)) {
        throw new Error("MEDIA_ASSET_DELETING")
      }
    }
  }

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

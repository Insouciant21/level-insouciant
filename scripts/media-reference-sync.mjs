import { Prisma } from "@prisma/client"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import remarkMdx from "remark-mdx"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { visit } from "unist-util-visit"

const mdxImageParser = unified()
  .use(remarkParse)
  .use(remarkMdx)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })

const commonMarkFallbackParser = unified().use(remarkParse).use(remarkGfm)

const BLOCKED_REFERENCE_STATUSES = new Set([
  "DELETING",
  "DELETE_FAILED",
  "DELETED",
])

const HTML_IMG_SRC_RE =
  /<(?:img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const HTML_IMG_SRCSET_RE =
  /<(?:img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])srcset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi

function parseSrcSetUrls(srcSet) {
  const urls = []
  let i = 0
  const len = srcSet.length
  const isWs = (ch) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"

  while (i < len) {
    while (i < len && (isWs(srcSet[i]) || srcSet[i] === ",")) i += 1
    if (i >= len) break

    const start = i
    while (i < len && !isWs(srcSet[i])) i += 1
    let rawUrl = srcSet.slice(start, i)

    if (rawUrl.endsWith(",")) {
      rawUrl = rawUrl.replace(/,+$/, "")
      if (rawUrl) urls.push(rawUrl)
      continue
    }
    if (rawUrl) urls.push(rawUrl)

    let parenDepth = 0
    while (i < len) {
      const ch = srcSet[i]
      if (ch === "(") parenDepth += 1
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1
      else if (ch === "," && parenDepth === 0) {
        i += 1
        break
      }
      i += 1
    }
  }

  return urls
}

export function normalizeAssetUrl(url) {
  const trimmed = url.trim()
  if (trimmed.endsWith("://")) {
    return trimmed
  }
  return trimmed.replace(/([^:])\/+$/, "$1")
}

export function canonicalizeAssetUrl(url) {
  const normalized = normalizeAssetUrl(url)
  if (!normalized || normalized.endsWith("://")) {
    return normalized
  }

  if (/^https?:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const pathname = normalized.includes(" ")
          ? parsed.pathname.replace(/%20/g, " ")
          : parsed.pathname
        return normalizeAssetUrl(`${parsed.origin.toLowerCase()}${pathname}`)
      }
    } catch {
      // Fall through to string-based canonicalization.
    }
  }

  const queryOrHashIndex = normalized.search(/[?#]/)
  if (queryOrHashIndex === -1) {
    return normalized
  }
  return normalizeAssetUrl(normalized.slice(0, queryOrHashIndex))
}

function getLiteralJsxImageUrls(node) {
  if (
    (node?.type !== "mdxJsxFlowElement" &&
      node?.type !== "mdxJsxTextElement") ||
    typeof node?.name !== "string" ||
    !Array.isArray(node.attributes)
  ) {
    return []
  }

  if (
    node.name !== "img" &&
    node.name !== "MdxBodyImage" &&
    node.name !== "source"
  ) {
    return []
  }

  const urls = []
  for (const attr of node.attributes) {
    if (attr?.type !== "mdxJsxAttribute" || typeof attr?.name !== "string") {
      continue
    }
    const lower = attr.name.toLowerCase()
    if (lower !== "src" && lower !== "srcset") continue
    if (typeof attr.value !== "string") continue
    const trimmed = attr.value.trim()
    if (!trimmed) continue
    if (lower === "src") urls.push(trimmed)
    else urls.push(...parseSrcSetUrls(trimmed))
  }
  return [...new Set(urls)]
}

function extractRawHtmlImageUrls(html) {
  const urls = []
  HTML_IMG_SRC_RE.lastIndex = 0
  let match
  while ((match = HTML_IMG_SRC_RE.exec(html)) !== null) {
    const src = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (src) urls.push(src)
  }
  HTML_IMG_SRCSET_RE.lastIndex = 0
  while ((match = HTML_IMG_SRCSET_RE.exec(html)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (raw) urls.push(...parseSrcSetUrls(raw))
  }
  return urls
}

export function collectArticleMediaUrlReferences(content, cover) {
  const refsByUrl = new Map()
  let parseFailed = false

  const addRef = (rawUrl) => {
    const canonical = canonicalizeAssetUrl(rawUrl)
    if (!canonical) return
    const existing = refsByUrl.get(canonical)
    if (existing) {
      existing.contentReferenceCount += 1
    } else {
      refsByUrl.set(canonical, {
        contentReferenceCount: 1,
        coverReference: false,
      })
    }
  }

  const collectFromTree = (tree) => {
    const definitions = new Map()
    visit(tree, "definition", (def) => {
      if (typeof def.identifier === "string" && typeof def.url === "string") {
        const key = def.identifier.trim().toLowerCase()
        if (key && !definitions.has(key)) {
          definitions.set(key, def.url)
        }
      }
    })

    visit(tree, (node) => {
      if (node?.type === "image" && typeof node?.url === "string") {
        addRef(node.url)
        return
      }
      if (
        node?.type === "imageReference" &&
        typeof node?.identifier === "string"
      ) {
        const resolved = definitions.get(node.identifier.trim().toLowerCase())
        if (resolved) addRef(resolved)
        return
      }
      for (const u of getLiteralJsxImageUrls(node)) {
        addRef(u)
      }
      if (node?.type === "html" && typeof node?.value === "string") {
        for (const u of extractRawHtmlImageUrls(node.value)) {
          addRef(u)
        }
      }
    })
  }

  if (
    typeof content === "string" &&
    (content.includes("![") ||
      /<(?:img|MdxBodyImage|source)\b/i.test(content))
  ) {
    try {
      collectFromTree(mdxImageParser.parse(content))
    } catch {
      parseFailed = true
      collectFromTree(commonMarkFallbackParser.parse(content))
    }
  }

  if (typeof cover === "string" && cover.trim() !== "") {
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

  refsByUrl.parseFailed = parseFailed
  return refsByUrl
}

function canonicalPublicUrlSql(column) {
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

async function lockAndMatchAssets(tx, canonicalUrls, candidateUrls) {
  if (canonicalUrls.length === 0) return []
  if (typeof tx.$queryRaw === "function") {
    return tx.$queryRaw(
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
    where: { publicUrl: { in: candidateUrls } },
    select: { id: true, publicUrl: true, status: true },
  })
}

export async function syncArticleMediaReferencesInTx(
  tx,
  currentArticle,
  options = {}
) {
  const {
    precomputed = null,
    enforceBlockedStatus = false,
    assetIdByNormalizedUrl = null,
  } = options

  const refsByUrl =
    precomputed ??
    collectArticleMediaUrlReferences(
      currentArticle.content,
      currentArticle.cover
    )
  const desiredIncomplete = Boolean(refsByUrl.parseFailed)
  const needsIncompleteUpdate =
    typeof currentArticle.mediaReferencesIncomplete === "boolean"
      ? currentArticle.mediaReferencesIncomplete !== desiredIncomplete
      : desiredIncomplete

  let lookupMap = assetIdByNormalizedUrl
  if (!lookupMap && refsByUrl.size > 0) {
    const canonicalUrls = [...refsByUrl.keys()]
    const candidateUrls = [
      ...new Set(
        canonicalUrls.flatMap((url) =>
          url.endsWith("://") ? [url] : [url, `${url}/`]
        )
      ),
    ]
    const matchedAssets = await lockAndMatchAssets(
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
    lookupMap = new Map(
      matchedAssets.map((asset) => [
        canonicalizeAssetUrl(asset.publicUrl),
        asset.id,
      ])
    )
  }

  const rows = []
  const unresolvedRows = []

  for (const [normalizedUrl, counts] of refsByUrl.entries()) {
    const mediaAssetId = lookupMap?.get(normalizedUrl)
    if (mediaAssetId) {
      rows.push({
        articleId: currentArticle.id,
        mediaAssetId,
        contentReferenceCount: counts.contentReferenceCount,
        coverReference: counts.coverReference,
      })
    } else {
      unresolvedRows.push({
        articleId: currentArticle.id,
        publicUrl: normalizedUrl,
        contentReferenceCount: counts.contentReferenceCount,
        coverReference: counts.coverReference,
      })
    }
  }

  if (refsByUrl.parseFailed) {
    if (needsIncompleteUpdate && tx.article?.update) {
      await tx.article.update({
        where: { id: currentArticle.id },
        data: { mediaReferencesIncomplete: true },
      })
    }
    for (const row of rows) {
      await tx.articleMediaReference.upsert({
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
    if (tx.unresolvedMediaReference?.upsert) {
      for (const row of unresolvedRows) {
        await tx.unresolvedMediaReference.upsert({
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

  if (needsIncompleteUpdate && tx.article?.update) {
    await tx.article.update({
      where: { id: currentArticle.id },
      data: { mediaReferencesIncomplete: false },
    })
  }

  if (tx.unresolvedMediaReference?.deleteMany) {
    await tx.unresolvedMediaReference.deleteMany({
      where: { articleId: currentArticle.id },
    })
  }
  await tx.articleMediaReference.deleteMany({
    where: { articleId: currentArticle.id },
  })

  if (rows.length > 0) {
    await tx.articleMediaReference.createMany({ data: rows })
  }
  if (unresolvedRows.length > 0 && tx.unresolvedMediaReference?.createMany) {
    await tx.unresolvedMediaReference.createMany({
      data: unresolvedRows,
      skipDuplicates: true,
    })
  }
}

export async function syncArticleMediaReferences(
  client,
  article,
  assetIdByNormalizedUrl
) {
  const precomputed = collectArticleMediaUrlReferences(
    article.content,
    article.cover
  )

  await client.$transaction(async (tx) => {
    await syncArticleMediaReferencesInTx(tx, article, {
      precomputed,
      enforceBlockedStatus: false,
      assetIdByNormalizedUrl: assetIdByNormalizedUrl ?? null,
    })
  })
}

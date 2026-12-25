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

const HTML_IMG_SRC_RE =
  /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi

export function normalizeAssetUrl(url) {
  const trimmed = String(url ?? "").trim()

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
  const idx = normalized.search(/[?#]/)
  return idx === -1 ? normalized : normalizeAssetUrl(normalized.slice(0, idx))
}

function getJsxImgSrc(node) {
  if (
    (node?.type !== "mdxJsxFlowElement" && node?.type !== "mdxJsxTextElement") ||
    typeof node?.name !== "string" ||
    node.name.toLowerCase() !== "img" ||
    !Array.isArray(node.attributes)
  ) {
    return null
  }
  for (const attr of node.attributes) {
    if (
      attr?.type === "mdxJsxAttribute" &&
      attr?.name === "src" &&
      typeof attr?.value === "string" &&
      attr.value.trim()
    ) {
      return attr.value.trim()
    }
  }
  return null
}

export function collectArticleMediaUrlReferences(content, cover) {
  const refsByUrl = new Map()
  let parseFailed = false

  const collectFromTree = (tree) => {
    const definitions = new Map()
    visit(tree, "definition", (node) => {
      if (typeof node?.identifier === "string" && typeof node?.url === "string") {
        const key = node.identifier.trim().toLowerCase()
        if (key && !definitions.has(key)) {
          definitions.set(key, node.url)
        }
      }
    })

    const addRef = (rawUrl) => {
      const canonicalUrl = canonicalizeAssetUrl(rawUrl)
      if (!canonicalUrl) return
      const existing = refsByUrl.get(canonicalUrl)
      if (existing) {
        existing.contentReferenceCount += 1
      } else {
        refsByUrl.set(canonicalUrl, {
          contentReferenceCount: 1,
          coverReference: false,
        })
      }
    }

    let hasHtmlImageMarker = false

    visit(tree, (node) => {
      if (node?.type === "image" && typeof node?.url === "string") {
        addRef(node.url)
        return
      }
      if (node?.type === "imageReference" && typeof node?.identifier === "string") {
        const resolved = definitions.get(node.identifier.trim().toLowerCase())
        if (resolved) addRef(resolved)
        return
      }
      const jsxSrc = getJsxImgSrc(node)
      if (jsxSrc) {
        addRef(jsxSrc)
        return
      }
      if (node?.type === "html" && typeof node?.value === "string") {
        if (node.value.includes("![")) {
          hasHtmlImageMarker = true
        }
        const seenInNode = new Set()
        HTML_IMG_SRC_RE.lastIndex = 0
        let match
        while ((match = HTML_IMG_SRC_RE.exec(node.value)) !== null) {
          const src = (match[1] ?? match[2] ?? match[3] ?? "").trim()
          if (src) {
            addRef(src)
            seenInNode.add(src)
          }
        }
        if (parseFailed) {
          ANGLE_BRACKET_URL_RE.lastIndex = 0
          while ((match = ANGLE_BRACKET_URL_RE.exec(node.value)) !== null) {
            const candidate = (match[1] ?? "").trim()
            if (candidate && !seenInNode.has(candidate)) {
              addRef(candidate)
              seenInNode.add(candidate)
            }
          }
          const strippedAngle = node.value.replace(ANGLE_BRACKET_URL_RE, " ")
          RAW_HTTP_URL_RE.lastIndex = 0
          while ((match = RAW_HTTP_URL_RE.exec(strippedAngle)) !== null) {
            const candidate = (match[0] ?? "").trim()
            if (candidate && !seenInNode.has(candidate)) {
              addRef(candidate)
              seenInNode.add(candidate)
            }
          }
        }
      }
    })

    if (parseFailed && hasHtmlImageMarker && definitions.size > 0) {
      for (const defUrl of definitions.values()) {
        const canonical = canonicalizeAssetUrl(defUrl)
        if (canonical && !refsByUrl.has(canonical)) {
          addRef(defUrl)
        }
      }
    }
  }

  if (
    typeof content === "string" &&
    (content.includes("![") || content.toLowerCase().includes("<img"))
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

export async function syncArticleMediaReferences(client, article, assetIdByNormalizedUrl) {
  const refsByUrl = collectArticleMediaUrlReferences(
    article.content,
    article.cover
  )

  let lookupMap = assetIdByNormalizedUrl

  if (!lookupMap && refsByUrl.size > 0) {
    const candidateUrls = [
      ...new Set(
        [...refsByUrl.keys()].flatMap((url) =>
          url.endsWith("://") ? [url] : [url, `${url}/`]
        )
      ),
    ]
    const matchedAssets = await client.mediaAsset.findMany({
      where: {
        publicUrl: { in: candidateUrls },
        status: { in: ["ACTIVE", "TRASHED"] },
      },
      select: { id: true, publicUrl: true },
    })
    lookupMap = new Map(
      matchedAssets.map((asset) => [canonicalizeAssetUrl(asset.publicUrl), asset.id])
    )
  }

  const rows = []
  const unresolvedRows = []

  for (const [normalizedUrl, counts] of refsByUrl.entries()) {
    const mediaAssetId = lookupMap?.get(normalizedUrl)
    if (mediaAssetId) {
      rows.push({
        articleId: article.id,
        mediaAssetId,
        contentReferenceCount: counts.contentReferenceCount,
        coverReference: counts.coverReference,
      })
    } else {
      unresolvedRows.push({
        articleId: article.id,
        publicUrl: normalizedUrl,
        contentReferenceCount: counts.contentReferenceCount,
        coverReference: counts.coverReference,
      })
    }
  }

  await client.$transaction(async (tx) => {
    if (refsByUrl.parseFailed) {
      if (tx.article?.update) {
        await tx.article.update({
          where: { id: article.id },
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

    await tx.articleMediaReference.deleteMany({
      where: { articleId: article.id },
    })
    if (tx.unresolvedMediaReference?.deleteMany) {
      await tx.unresolvedMediaReference.deleteMany({
        where: { articleId: article.id },
      })
    }

    if (rows.length > 0) {
      await tx.articleMediaReference.createMany({ data: rows })
    }
    if (unresolvedRows.length > 0 && tx.unresolvedMediaReference?.createMany) {
      await tx.unresolvedMediaReference.createMany({
        data: unresolvedRows,
        skipDuplicates: true,
      })
    }
  })
}

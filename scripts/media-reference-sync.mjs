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

const HTML_IMG_SRC_RE =
  /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const INLINE_CODE_SPAN_RE = /(`+)[\s\S]*?\1/g
const FALLBACK_MD_IMAGE_RE =
  /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
const FALLBACK_DEF_RE =
  /^[ ]{0,3}\[([^\]]+)\]:[ \t]*<?([^>\s]+)>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/gm
const FALLBACK_REF_IMAGE_RE = /!\[([^\]]*)\](?:\[([^\]]*)\])?(?!\()/g

function stripFencedCodeBlocks(source) {
  const lines = source.split(/\r?\n/)
  const kept = []
  let fenceChar = null
  let fenceLen = 0

  for (const line of lines) {
    if (fenceChar === null) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (openMatch) {
        const marker = openMatch[1]
        const info = openMatch[2] ?? ""
        if (marker[0] === "~" || !info.includes("`")) {
          fenceChar = marker[0]
          fenceLen = marker.length
          continue
        }
      }
      kept.push(line)
    } else {
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        fenceChar = null
        fenceLen = 0
      }
    }
  }

  return kept.join("\n")
}

function normalizeRefIdentifier(raw) {
  return String(raw ?? "").trim().replace(/\s+/g, " ").toLowerCase()
}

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

  if (
    typeof content === "string" &&
    (content.includes("![") || content.toLowerCase().includes("<img"))
  ) {
    try {
      const tree = mdxImageParser.parse(content)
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
          HTML_IMG_SRC_RE.lastIndex = 0
          let match
          while ((match = HTML_IMG_SRC_RE.exec(node.value)) !== null) {
            const src = (match[1] ?? match[2] ?? match[3] ?? "").trim()
            if (src) addRef(src)
          }
        }
      })
    } catch {
      parseFailed = true
      const withoutFences = stripFencedCodeBlocks(content)
      const fallbackDefs = new Map()
      FALLBACK_DEF_RE.lastIndex = 0
      let defMatch
      while ((defMatch = FALLBACK_DEF_RE.exec(withoutFences)) !== null) {
        const id = normalizeRefIdentifier(defMatch[1])
        const url = String(defMatch[2] ?? "").trim()
        if (id && url && !fallbackDefs.has(id)) {
          fallbackDefs.set(id, url)
        }
      }
      const withoutCode = withoutFences.replace(INLINE_CODE_SPAN_RE, "")
      const addFallbackRef = (rawUrl) => {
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
      HTML_IMG_SRC_RE.lastIndex = 0
      let match
      while ((match = HTML_IMG_SRC_RE.exec(withoutCode)) !== null) {
        addFallbackRef(match[1] ?? match[2] ?? match[3] ?? "")
      }
      FALLBACK_MD_IMAGE_RE.lastIndex = 0
      while ((match = FALLBACK_MD_IMAGE_RE.exec(withoutCode)) !== null) {
        addFallbackRef(match[1] ?? "")
      }
      if (fallbackDefs.size > 0) {
        FALLBACK_REF_IMAGE_RE.lastIndex = 0
        while ((match = FALLBACK_REF_IMAGE_RE.exec(withoutCode)) !== null) {
          const alt = match[1] ?? ""
          const label = match[2]
          const refId = normalizeRefIdentifier(
            label !== undefined && label.trim() !== "" ? label : alt
          )
          const resolved = refId ? fallbackDefs.get(refId) : undefined
          if (resolved) addFallbackRef(resolved)
        }
      }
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

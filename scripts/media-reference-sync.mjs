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

function isFencedCodeNode(source, node) {
  const start = node?.position?.start?.offset
  const end = node?.position?.end?.offset
  if (start === undefined || end === undefined || start >= end) {
    return false
  }
  const firstLineEnd = source.indexOf("\n", start)
  const firstLine = source.slice(
    start,
    firstLineEnd === -1 || firstLineEnd > end ? end : firstLineEnd
  )
  return /^(?:[ \t]*>[ \t]?)* {0,3}(?:`{3,}|~{3,})/.test(firstLine)
}

function stripExcludedCodeRangesFromTree(source, tree) {
  const ranges = []
  visit(tree, (node) => {
    const isExcluded =
      node?.type === "inlineCode" ||
      (node?.type === "code" && isFencedCodeNode(source, node))
    if (!isExcluded) return
    const start = node?.position?.start?.offset
    const end = node?.position?.end?.offset
    if (start !== undefined && end !== undefined && start < end) {
      ranges.push({ start, end })
    }
  })
  if (ranges.length === 0) return source
  ranges.sort((a, b) => a.start - b.start)
  let result = ""
  let cursor = 0
  for (const range of ranges) {
    if (range.end <= cursor) continue
    const sliceStart = Math.max(range.start, cursor)
    if (sliceStart > cursor) {
      result += source.slice(cursor, sliceStart)
    }
    result += " "
    cursor = range.end
  }
  if (cursor < source.length) {
    result += source.slice(cursor)
  }
  return result
}

const HTML_IMG_SRC_RE =
  /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_IMAGE_RE =
  /!\[(?:\[[^\]]*\]|[^\[\]])*\]\(\s*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[[^\]]+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const MARKDOWN_PUNCT_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g

const NAMED_CHARACTER_REFERENCES = {
  amp: "&",
  AMP: "&",
  apos: "'",
  ast: "*",
  bsol: "\\",
  colon: ":",
  comma: ",",
  commat: "@",
  dash: "-",
  dollar: "$",
  equals: "=",
  excl: "!",
  grave: "`",
  gt: ">",
  GT: ">",
  Hat: "^",
  hyphen: "-",
  lcub: "{",
  lowbar: "_",
  lpar: "(",
  lsqb: "[",
  lt: "<",
  LT: "<",
  nbsp: " ",
  NewLine: "\n",
  num: "#",
  percnt: "%",
  period: ".",
  plus: "+",
  quest: "?",
  quot: '"',
  QUOT: '"',
  rcub: "}",
  rpar: ")",
  rsqb: "]",
  semi: ";",
  sol: "/",
  Tab: "\t",
  tilde: "~",
  vert: "|",
}

function decodeHtmlCharacterReferences(input) {
  const str = String(input ?? "")
  if (!str.includes("&") && !str.includes("\\")) {
    return str
  }
  const decodedRefs = str.replace(CHAR_REF_RE, (full, dec, hex, named) => {
    if (dec !== undefined) {
      const codePoint = Number.parseInt(dec, 10)
      if (Number.isFinite(codePoint) && codePoint >= 0x01 && codePoint <= 0x10ffff) {
        try {
          return String.fromCodePoint(codePoint)
        } catch {
          return full
        }
      }
      return full
    }
    if (hex !== undefined) {
      const codePoint = Number.parseInt(hex, 16)
      if (Number.isFinite(codePoint) && codePoint >= 0x01 && codePoint <= 0x10ffff) {
        try {
          return String.fromCodePoint(codePoint)
        } catch {
          return full
        }
      }
      return full
    }
    if (named !== undefined && Object.hasOwn(NAMED_CHARACTER_REFERENCES, named)) {
      return NAMED_CHARACTER_REFERENCES[named]
    }
    return full
  })
  return decodedRefs.replace(MARKDOWN_PUNCT_ESCAPE_RE, "$1")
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
      const isIndentedCodeNode =
        parseFailed &&
        node?.type === "code" &&
        !isFencedCodeNode(content, node)
      if (
        (node?.type === "html" || isIndentedCodeNode) &&
        typeof node?.value === "string"
      ) {
        const decodedValue = decodeHtmlCharacterReferences(node.value)
        if (node.value.includes("![") || decodedValue.includes("![")) {
          hasHtmlImageMarker = true
        }
        const seenInNode = new Set()
        const scanText = (text) => {
          HTML_IMG_SRC_RE.lastIndex = 0
          let match
          while ((match = HTML_IMG_SRC_RE.exec(text)) !== null) {
            const src = decodeHtmlCharacterReferences(
              match[1] ?? match[2] ?? match[3] ?? ""
            ).trim()
            if (src && !seenInNode.has(src)) {
              addRef(src)
              seenInNode.add(src)
            }
          }
          if (parseFailed) {
            ANGLE_BRACKET_URL_RE.lastIndex = 0
            while ((match = ANGLE_BRACKET_URL_RE.exec(text)) !== null) {
              const candidate = decodeHtmlCharacterReferences(
                match[1] ?? ""
              ).trim()
              if (candidate && !seenInNode.has(candidate)) {
                addRef(candidate)
                seenInNode.add(candidate)
              }
            }
            const strippedAngle = text.replace(ANGLE_BRACKET_URL_RE, " ")
            RAW_HTTP_URL_RE.lastIndex = 0
            while ((match = RAW_HTTP_URL_RE.exec(strippedAngle)) !== null) {
              const candidate = decodeHtmlCharacterReferences(
                match[0] ?? ""
              ).trim()
              if (candidate && !seenInNode.has(candidate)) {
                addRef(candidate)
                seenInNode.add(candidate)
              }
            }
          }
        }
        scanText(node.value)
        if (parseFailed && decodedValue !== node.value) {
          scanText(decodedValue)
        }
      }
    })

    if (parseFailed && hasHtmlImageMarker && definitions.size > 0) {
      for (const defUrl of definitions.values()) {
        const canonical = canonicalizeAssetUrl(
          decodeHtmlCharacterReferences(defUrl)
        )
        if (canonical && !refsByUrl.has(canonical)) {
          addRef(decodeHtmlCharacterReferences(defUrl))
        }
      }
    }

    if (parseFailed) {
      const nonCodeSource = stripExcludedCodeRangesFromTree(content, tree)
      const decodedNonCode = decodeHtmlCharacterReferences(nonCodeSource)
      const crossNodeSources =
        decodedNonCode !== nonCodeSource
          ? [nonCodeSource, decodedNonCode]
          : [nonCodeSource]

      for (const candidateSource of crossNodeSources) {
        HTML_IMG_SRC_RE.lastIndex = 0
        let match
        while ((match = HTML_IMG_SRC_RE.exec(candidateSource)) !== null) {
          const src = decodeHtmlCharacterReferences(
            match[1] ?? match[2] ?? match[3] ?? ""
          ).trim()
          const canonical = canonicalizeAssetUrl(src)
          if (canonical && !refsByUrl.has(canonical)) {
            addRef(src)
          }
        }

        MULTILINE_MD_IMAGE_RE.lastIndex = 0
        while ((match = MULTILINE_MD_IMAGE_RE.exec(candidateSource)) !== null) {
          const url = decodeHtmlCharacterReferences(
            match[1] ?? match[2] ?? ""
          ).trim()
          const canonical = canonicalizeAssetUrl(url)
          if (canonical && !refsByUrl.has(canonical)) {
            addRef(url)
          }
        }

        if (candidateSource.includes("![")) {
          MULTILINE_MD_DEF_RE.lastIndex = 0
          while ((match = MULTILINE_MD_DEF_RE.exec(candidateSource)) !== null) {
            const url = decodeHtmlCharacterReferences(
              match[1] ?? match[2] ?? ""
            ).trim()
            const canonical = canonicalizeAssetUrl(url)
            if (canonical && !refsByUrl.has(canonical)) {
              addRef(url)
            }
          }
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

async function lockAndMatchAssets(tx, candidateUrls) {
  if (candidateUrls.length === 0) return []
  if (typeof tx.$queryRaw === "function") {
    return tx.$queryRaw(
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
    where: { publicUrl: { in: candidateUrls } },
    select: { id: true, publicUrl: true, status: true },
  })
}

export async function syncArticleMediaReferences(client, article, assetIdByNormalizedUrl) {
  await client.$transaction(async (tx) => {
    let currentArticle = article
    if (typeof tx.$queryRaw === "function") {
      // Acquire FOR NO KEY UPDATE upfront so two concurrent maintenance rebuilds
      // serialize cleanly instead of upgrading FOR SHARE -> FOR NO KEY UPDATE and
      // deadlocking (40P01), while reading mediaReferencesIncomplete so unchanged
      // articles never trigger an UPDATE or rotate Article.version.
      const freshRows = await tx.$queryRaw(
        Prisma.sql`
          SELECT "id", "content", "cover", "mediaReferencesIncomplete"
          FROM "Article"
          WHERE "id" = ${article.id}
          FOR NO KEY UPDATE
        `
      )
      if (!Array.isArray(freshRows) || freshRows.length === 0) {
        return
      }
      currentArticle = freshRows[0]
    }

    const refsByUrl = collectArticleMediaUrlReferences(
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
      const candidateUrls = [
        ...new Set(
          [...refsByUrl.keys()].flatMap((url) =>
            url.endsWith("://") ? [url] : [url, `${url}/`]
          )
        ),
      ]
      const matchedAssets = await lockAndMatchAssets(tx, candidateUrls)
      lookupMap = new Map(
        matchedAssets.map((asset) => [
          canonicalizeAssetUrl(asset.publicUrl),
          asset.id,
        ])
      )

      const unmatched = [...refsByUrl.keys()].filter(
        (url) => !lookupMap.has(url)
      )
      if (unmatched.length > 0 && typeof tx.$executeRaw === "function") {
        for (const url of [...new Set(unmatched)].sort()) {
          await tx.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-url:' || ${url}))`
          )
        }
        const recheckCandidates = [
          ...new Set(
            unmatched.flatMap((url) =>
              url.endsWith("://") ? [url] : [url, `${url}/`]
            )
          ),
        ]
        const lateMatched = await lockAndMatchAssets(tx, recheckCandidates)
        for (const asset of lateMatched) {
          lookupMap.set(canonicalizeAssetUrl(asset.publicUrl), asset.id)
        }
      }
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

    await tx.articleMediaReference.deleteMany({
      where: { articleId: currentArticle.id },
    })
    if (tx.unresolvedMediaReference?.deleteMany) {
      await tx.unresolvedMediaReference.deleteMany({
        where: { articleId: currentArticle.id },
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

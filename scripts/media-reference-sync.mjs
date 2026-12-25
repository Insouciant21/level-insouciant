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

function parseContainerPrefix(line) {
  let quoteDepth = 0
  let rest = line
  while (true) {
    const match = /^[ \t]*>[ \t]?/.exec(rest)
    if (!match) break
    quoteDepth += 1
    rest = rest.slice(match[0].length)
  }
  const afterQuotes = rest

  let hasListMarker = false
  let listContentIndent = 0
  let inner = afterQuotes
  while (true) {
    const listMatch = /^([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)/.exec(inner)
    if (!listMatch) break
    hasListMarker = true
    listContentIndent += listMatch[1].length
    inner = inner.slice(listMatch[1].length)
  }

  return {
    quoteDepth,
    afterQuotes,
    afterContainers: inner,
    hasListMarker,
    listContentIndent,
  }
}

function stripQuoteLevels(line, count) {
  let rest = line
  for (let i = 0; i < count; i += 1) {
    const match = /^[ \t]*>[ \t]?/.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length)
  }
  return rest
}

function countLeadingSpaces(text) {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === " ") {
      count += 1
    } else if (text[i] === "\t") {
      count += 4
    } else {
      break
    }
  }
  return count
}

function countPrecedingBackslashes(text, index) {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1
  }
  return count
}

function isBlockBoundaryLine(line) {
  const { afterQuotes } = parseContainerPrefix(line)
  if (/^[ \t]*$/.test(afterQuotes)) return true
  if (/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.test(afterQuotes)) return true
  if (/^[ \t]*#{1,6}(?:[ \t]|$)/.test(afterQuotes)) return true
  if (/^[ \t]*<\/?[A-Za-z]/.test(afterQuotes)) return true
  return false
}

function findHtmlOrJsxTagEnd(text, start) {
  let i = start + 1
  let quote = null
  let braceDepth = 0
  while (i < text.length) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote !== "`") {
        i += 2
        continue
      }
      if (ch === quote) {
        quote = null
      }
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      i += 1
      continue
    }
    if (ch === "{") {
      braceDepth += 1
      i += 1
      continue
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1
      i += 1
      continue
    }
    if (ch === ">" && braceDepth === 0) {
      return i + 1
    }
    i += 1
  }
  return -1
}

function stripInlineCodeSpansFromSegment(segment) {
  if (!segment.includes("`")) {
    return segment
  }
  let out = ""
  let i = 0
  while (i < segment.length) {
    if (segment[i] === "<" && /^<\/?[A-Za-z]/.test(segment.slice(i, i + 3))) {
      const tagEnd = findHtmlOrJsxTagEnd(segment, i)
      if (tagEnd !== -1) {
        out += segment.slice(i, tagEnd)
        i = tagEnd
        continue
      }
    }
    if (segment[i] !== "`") {
      out += segment[i]
      i += 1
      continue
    }
    if (countPrecedingBackslashes(segment, i) % 2 === 1) {
      out += "`"
      i += 1
      continue
    }
    let ticks = 0
    while (i + ticks < segment.length && segment[i + ticks] === "`") {
      ticks += 1
    }
    let j = i + ticks
    let found = -1
    while (j < segment.length) {
      if (segment[j] !== "`") {
        j += 1
        continue
      }
      let closeTicks = 0
      while (j + closeTicks < segment.length && segment[j + closeTicks] === "`") {
        closeTicks += 1
      }
      if (closeTicks === ticks) {
        found = j + closeTicks
        break
      }
      j += closeTicks
    }
    if (found !== -1) {
      out += " "
      i = found
    } else {
      out += segment.slice(i, i + ticks)
      i += ticks
    }
  }
  return out
}

function stripExcludedCodeRanges(source) {
  const lines = String(source ?? "").split(/\r?\n/)
  const outLines = []
  let openFence = null

  for (const line of lines) {
    const parsed = parseContainerPrefix(line)

    if (openFence) {
      if (parsed.quoteDepth < openFence.quoteDepth) {
        openFence = null
      } else {
        const inner = stripQuoteLevels(line, openFence.quoteDepth)
        const isBlankInner = /^[ \t]*$/.test(inner)
        const innerIndent = countLeadingSpaces(inner)

        if (
          openFence.listFence &&
          !isBlankInner &&
          innerIndent < openFence.listMinIndent
        ) {
          openFence = null
        } else {
          const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(inner)
          if (
            closeMatch &&
            closeMatch[1][0] === openFence.char &&
            closeMatch[1].length >= openFence.length
          ) {
            openFence = null
          }
          outLines.push("")
          continue
        }
      }
    }

    const fenceTarget = parsed.hasListMarker
      ? parsed.afterContainers
      : parsed.afterQuotes
    const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(fenceTarget)
    if (openMatch) {
      const marker = openMatch[1]
      const info = openMatch[2]
      const char = marker[0]
      if (char === "~" || !info.includes("`")) {
        openFence = {
          char,
          length: marker.length,
          quoteDepth: parsed.quoteDepth,
          listFence: parsed.hasListMarker,
          listMinIndent: parsed.hasListMarker ? parsed.listContentIndent : 0,
        }
        outLines.push("")
        continue
      }
    }

    outLines.push(line)
  }

  const finalLines = []
  let segment = []
  let segmentQuoteDepth = -1

  const flushSegment = () => {
    if (segment.length === 0) return
    const stripped = stripInlineCodeSpansFromSegment(segment.join("\n"))
    finalLines.push(...stripped.split("\n"))
    segment = []
    segmentQuoteDepth = -1
  }

  for (const line of outLines) {
    const { quoteDepth } = parseContainerPrefix(line)
    if (isBlockBoundaryLine(line)) {
      flushSegment()
      finalLines.push(stripInlineCodeSpansFromSegment(line))
      continue
    }
    if (segment.length > 0 && quoteDepth !== segmentQuoteDepth) {
      flushSegment()
    }
    segment.push(line)
    segmentQuoteDepth = quoteDepth
  }
  flushSegment()

  return finalLines.join("\n")
}

function scanMarkdownImages(source) {
  const urls = []
  let i = 0
  while (i < source.length - 2) {
    if (
      source[i] !== "!" ||
      source[i + 1] !== "[" ||
      countPrecedingBackslashes(source, i) % 2 === 1
    ) {
      i += 1
      continue
    }

    let depth = 1
    let j = i + 2
    while (j < source.length && depth > 0) {
      if (source[j] === "\\") {
        j += 2
        continue
      }
      if (source[j] === "[") {
        depth += 1
      } else if (source[j] === "]") {
        depth -= 1
      }
      j += 1
    }

    if (depth !== 0 || source[j] !== "(") {
      i += 2
      continue
    }

    let k = j + 1
    while (k < source.length && /\s/.test(source[k])) {
      k += 1
    }

    if (source[k] === "<") {
      const closeAngle = source.indexOf(">", k + 1)
      if (closeAngle !== -1) {
        const candidate = source.slice(k + 1, closeAngle).trim()
        if (/^https?:\/\//i.test(candidate)) {
          urls.push(candidate)
        }
        i = closeAngle + 1
        continue
      }
    } else {
      let urlEnd = k
      while (urlEnd < source.length && !/[\s"'<>()`]/.test(source[urlEnd])) {
        urlEnd += 1
      }
      const candidate = source.slice(k, urlEnd).trim()
      if (/^https?:\/\//i.test(candidate)) {
        urls.push(candidate)
      }
      i = Math.max(j + 1, urlEnd)
      continue
    }

    i = j + 1
  }
  return urls
}

const HTML_IMG_SRC_RE =
  /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)'|([^\s"'=<>`{}]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[(?:\\[\s\S]|[^\[\]\\])+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const URL_BACKSLASH_ESCAPE_RE = /\\([:/._~?#&=+%@-])/g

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
  return decodedRefs.replace(URL_BACKSLASH_ESCAPE_RE, "$1")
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

function evaluateStaticEstreeString(expr) {
  if (!expr || typeof expr !== "object") return null
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value
  }
  if (
    expr.type === "TemplateLiteral" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length === 0 &&
    Array.isArray(expr.quasis) &&
    expr.quasis.length === 1
  ) {
    const cooked = expr.quasis[0]?.value?.cooked
    return typeof cooked === "string" ? cooked : null
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = evaluateStaticEstreeString(expr.left)
    const right = evaluateStaticEstreeString(expr.right)
    if (left !== null && right !== null) {
      return left + right
    }
  }
  return null
}

function unwrapEstreeExpression(estree) {
  if (!estree || !Array.isArray(estree.body) || estree.body.length === 0) {
    return undefined
  }
  const stmt = estree.body[0]
  return stmt?.type === "ExpressionStatement" ? stmt.expression : undefined
}

function getPropertyKeyName(prop) {
  if (prop?.computed) return null
  if (prop?.key?.type === "Identifier" && typeof prop.key.name === "string") {
    return prop.key.name
  }
  if (prop?.key?.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value
  }
  return null
}

function inspectObjectSpreadForSrc(objExpr, current) {
  let resolved = current
  for (const prop of objExpr.properties ?? []) {
    if (prop?.type === "SpreadElement") {
      if (
        prop.argument?.type === "ObjectExpression" &&
        Array.isArray(prop.argument.properties)
      ) {
        resolved = inspectObjectSpreadForSrc(prop.argument, resolved)
      } else {
        resolved = { kind: "dynamic" }
      }
      continue
    }
    if (prop?.type === "Property" && getPropertyKeyName(prop) === "src") {
      const staticVal = evaluateStaticEstreeString(prop.value)
      if (staticVal !== null) {
        const trimmed = staticVal.trim()
        if (trimmed) resolved = { kind: "static", url: trimmed }
      } else {
        resolved = { kind: "dynamic" }
      }
    }
  }
  return resolved
}

function inspectJsxImgSrc(node) {
  if (
    (node?.type !== "mdxJsxFlowElement" && node?.type !== "mdxJsxTextElement") ||
    typeof node?.name !== "string" ||
    node.name.toLowerCase() !== "img" ||
    !Array.isArray(node.attributes)
  ) {
    return { kind: "none" }
  }

  let resolved = { kind: "none" }
  for (const attr of node.attributes) {
    if (attr?.type === "mdxJsxAttribute" && attr.name === "src") {
      if (typeof attr.value === "string") {
        const trimmed = attr.value.trim()
        if (trimmed) resolved = { kind: "static", url: trimmed }
        continue
      }
      if (
        attr.value &&
        typeof attr.value === "object" &&
        attr.value.type === "mdxJsxAttributeValueExpression"
      ) {
        const expr = unwrapEstreeExpression(attr.value.data?.estree)
        const staticVal = evaluateStaticEstreeString(expr)
        if (staticVal !== null) {
          const trimmed = staticVal.trim()
          if (trimmed) resolved = { kind: "static", url: trimmed }
        } else {
          resolved = { kind: "dynamic" }
        }
      }
      continue
    }
    if (attr?.type === "mdxJsxExpressionAttribute") {
      const expr = unwrapEstreeExpression(attr.data?.estree)
      if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
        resolved = inspectObjectSpreadForSrc(expr, resolved)
      } else {
        resolved = { kind: "dynamic" }
      }
    }
  }
  return resolved
}

export function collectArticleMediaUrlReferences(content, cover) {
  const refsByUrl = new Map()
  let parseFailed = false

  const collectFromTree = (tree, nonCodeSource) => {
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
      const jsxResult = inspectJsxImgSrc(node)
      if (jsxResult.kind === "static") {
        addRef(jsxResult.url)
        return
      }
      if (jsxResult.kind === "dynamic") {
        parseFailed = true
        return
      }
      const isIndentedCodeNode = parseFailed && node?.type === "code"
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
              match[1] ??
                match[2] ??
                match[3] ??
                match[4] ??
                match[5] ??
                match[6] ??
                ""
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
      const unquotedNonCode = String(nonCodeSource ?? content).replace(
        /^[ \t]*(?:>[ \t]?)+/gm,
        ""
      )
      const decodedUnquoted = decodeHtmlCharacterReferences(unquotedNonCode)
      const crossNodeSources =
        decodedUnquoted !== unquotedNonCode
          ? [unquotedNonCode, decodedUnquoted]
          : [unquotedNonCode]

      for (const candidateSource of crossNodeSources) {
        HTML_IMG_SRC_RE.lastIndex = 0
        let match
        while ((match = HTML_IMG_SRC_RE.exec(candidateSource)) !== null) {
          const src = decodeHtmlCharacterReferences(
            match[1] ??
              match[2] ??
              match[3] ??
              match[4] ??
              match[5] ??
              match[6] ??
              ""
          ).trim()
          const canonical = canonicalizeAssetUrl(src)
          if (canonical && !refsByUrl.has(canonical)) {
            addRef(src)
          }
        }

        for (const rawUrl of scanMarkdownImages(candidateSource)) {
          const url = decodeHtmlCharacterReferences(rawUrl).trim()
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
      collectFromTree(mdxImageParser.parse(content), content)
    } catch {
      parseFailed = true
      const nonCodeSource = stripExcludedCodeRanges(content)
      collectFromTree(
        commonMarkFallbackParser.parse(nonCodeSource),
        nonCodeSource
      )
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

    // Delete UnresolvedMediaReference FIRST, then ArticleMediaReference SECOND so
    // lock order matches set-based promotion (DELETE Unresolved -> INSERT Resolved).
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
  })
}

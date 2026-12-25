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

const GFM_TABLE_DELIMITER_RE =
  /^[ \t]*\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+[ \t]*\|?[ \t]*$|^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$/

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

function parseContainerPrefix(line) {
  let quoteDepth = 0
  let leadingQuoteDepthBeforeList = 0
  let innerQuoteDepthAfterList = 0
  let hasListMarker = false
  let listContentIndent = 0
  let rest = line

  while (true) {
    const qMatch = /^[ \t]*>[ \t]?/.exec(rest)
    if (qMatch) {
      quoteDepth += 1
      if (!hasListMarker) {
        leadingQuoteDepthBeforeList += 1
      } else {
        innerQuoteDepthAfterList += 1
      }
      rest = rest.slice(qMatch[0].length)
      continue
    }
    const lMatch = /^([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)/.exec(rest)
    if (lMatch) {
      hasListMarker = true
      listContentIndent += lMatch[1].length
      rest = rest.slice(lMatch[1].length)
      continue
    }
    break
  }

  let afterQuotes = line
  for (let i = 0; i < leadingQuoteDepthBeforeList; i += 1) {
    const qMatch = /^[ \t]*>[ \t]?/.exec(afterQuotes)
    if (!qMatch) break
    afterQuotes = afterQuotes.slice(qMatch[0].length)
  }

  return {
    quoteDepth,
    afterQuotes,
    afterContainers: rest,
    hasListMarker,
    listContentIndent,
    leadingQuoteDepthBeforeList,
    innerQuoteDepthAfterList,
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
  if (/^[ \t]*(?:={2,}|-{2,})[ \t]*$/.test(afterQuotes)) return true
  if (/^[ \t]*<\/?[A-Za-z]/.test(afterQuotes)) return true
  return false
}

function findHtmlOrJsxTagEnd(text, start) {
  let i = start + 1
  let quote = null
  const stack = []

  while (i < text.length) {
    const ch = text[i]
    const top = stack[stack.length - 1]

    if (quote) {
      if (ch === "\\") {
        i += 2
        continue
      }
      if (ch === quote) {
        quote = null
      }
      i += 1
      continue
    }

    if (top === "template") {
      if (ch === "\\") {
        i += 2
        continue
      }
      if (ch === "`") {
        stack.pop()
        i += 1
        continue
      }
      if (ch === "$" && text[i + 1] === "{") {
        stack.push("expr")
        i += 2
        continue
      }
      i += 1
      continue
    }

    if (top === "expr") {
      if (ch === "/" && text[i + 1] === "*") {
        const endComment = text.indexOf("*/", i + 2)
        if (endComment === -1) return -1
        i = endComment + 2
        continue
      }
      if (ch === "/" && text[i + 1] === "/") {
        const endLine = text.indexOf("\n", i + 2)
        if (endLine === -1) return -1
        i = endLine + 1
        continue
      }
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      i += 1
      continue
    }
    if (ch === "`") {
      stack.push("template")
      i += 1
      continue
    }
    if (ch === "{") {
      stack.push("expr")
      i += 1
      continue
    }
    if (ch === "}" && top === "expr") {
      stack.pop()
      i += 1
      continue
    }
    if (ch === ">" && stack.length === 0) {
      return i + 1
    }
    i += 1
  }
  return -1
}

function hasUnescapedPipe(line) {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && countPrecedingBackslashes(line, i) % 2 === 0) {
      return true
    }
  }
  return false
}

function splitUnescapedPipes(line) {
  const cells = []
  let start = 0
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && countPrecedingBackslashes(line, i) % 2 === 0) {
      cells.push(line.slice(start, i))
      start = i + 1
    }
  }
  cells.push(line.slice(start))
  return cells
}

function findGfmTableLineIndices(lines) {
  const tableLines = new Set()
  for (let i = 1; i < lines.length; i += 1) {
    const delim = parseContainerPrefix(lines[i]).afterQuotes
    if (!GFM_TABLE_DELIMITER_RE.test(delim)) continue
    const header = parseContainerPrefix(lines[i - 1]).afterQuotes
    if (!header.trim() || !hasUnescapedPipe(header)) continue

    tableLines.add(i - 1)
    tableLines.add(i)
    for (let j = i + 1; j < lines.length; j += 1) {
      const row = parseContainerPrefix(lines[j]).afterQuotes
      if (!row.trim() || !hasUnescapedPipe(row)) break
      tableLines.add(j)
    }
  }
  return tableLines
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
  const listStack = []

  for (const line of lines) {
    const parsed = parseContainerPrefix(line)

    if (openFence) {
      if (parsed.quoteDepth < openFence.quoteDepth) {
        openFence = null
      } else {
        const afterLeadingQuotes = stripQuoteLevels(
          line,
          openFence.leadingQuoteDepth
        )
        const isBlankInner = /^[ \t]*$/.test(afterLeadingQuotes)
        const innerIndent = countLeadingSpaces(afterLeadingQuotes)

        if (
          openFence.listFence &&
          !isBlankInner &&
          innerIndent < openFence.listMinIndent
        ) {
          openFence = null
        } else {
          const strippedForClose =
            openFence.innerQuoteDepth > 0
              ? stripQuoteLevels(afterLeadingQuotes, openFence.innerQuoteDepth)
              : afterLeadingQuotes
          const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(strippedForClose)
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

    if (parsed.hasListMarker) {
      while (
        listStack.length > 0 &&
        (listStack[listStack.length - 1].quoteDepth >
          parsed.leadingQuoteDepthBeforeList ||
          (listStack[listStack.length - 1].quoteDepth ===
            parsed.leadingQuoteDepthBeforeList &&
            listStack[listStack.length - 1].minIndent >=
              parsed.listContentIndent))
      ) {
        listStack.pop()
      }
      listStack.push({
        quoteDepth: parsed.leadingQuoteDepthBeforeList,
        minIndent: parsed.listContentIndent,
      })
    } else if (listStack.length > 0) {
      while (listStack.length > 0) {
        const topList = listStack[listStack.length - 1]
        const innerAfterListQuotes = stripQuoteLevels(line, topList.quoteDepth)
        const isBlank = /^[ \t]*$/.test(innerAfterListQuotes)
        if (
          parsed.leadingQuoteDepthBeforeList < topList.quoteDepth ||
          (!isBlank && countLeadingSpaces(innerAfterListQuotes) < topList.minIndent)
        ) {
          listStack.pop()
        } else {
          break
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
        const topList = listStack[listStack.length - 1] ?? null
        const insideContinuationList =
          !parsed.hasListMarker &&
          topList !== null &&
          parsed.leadingQuoteDepthBeforeList >= topList.quoteDepth &&
          countLeadingSpaces(parsed.afterQuotes) >= topList.minIndent
        openFence = {
          char,
          length: marker.length,
          quoteDepth: parsed.quoteDepth,
          leadingQuoteDepth: parsed.leadingQuoteDepthBeforeList,
          innerQuoteDepth: parsed.innerQuoteDepthAfterList,
          listFence: parsed.hasListMarker || insideContinuationList,
          listMinIndent: parsed.hasListMarker
            ? parsed.listContentIndent
            : insideContinuationList
              ? topList.minIndent
              : 0,
        }
        outLines.push("")
        continue
      }
    }

    outLines.push(line)
  }

  const gfmTableLines = findGfmTableLineIndices(outLines)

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

  for (let idx = 0; idx < outLines.length; idx += 1) {
    const line = outLines[idx]
    const parsed = parseContainerPrefix(line)

    const trimmedAfterContainers = parsed.afterContainers.trimStart()
    if (/^<[A-Za-z]/.test(trimmedAfterContainers)) {
      const tagStartInLine = line.indexOf("<")
      if (tagStartInLine !== -1 && findHtmlOrJsxTagEnd(line, tagStartInLine) === -1) {
        flushSegment()
        const tagLines = [line]
        let closed = false
        const maxLookahead = Math.min(outLines.length - 1, idx + 60)
        for (let nextIdx = idx + 1; nextIdx <= maxLookahead; nextIdx += 1) {
          tagLines.push(outLines[nextIdx])
          const joined = tagLines.join("\n")
          if (findHtmlOrJsxTagEnd(joined, tagStartInLine) !== -1) {
            idx = nextIdx
            closed = true
            break
          }
        }
        if (closed) {
          const joined = tagLines.join("\n")
          finalLines.push(
            ...stripInlineCodeSpansFromSegment(joined).split("\n")
          )
          continue
        }
        finalLines.push(line)
        continue
      }
    }

    if (gfmTableLines.has(idx)) {
      flushSegment()
      const cells = splitUnescapedPipes(line)
      finalLines.push(
        cells.map((cell) => stripInlineCodeSpansFromSegment(cell)).join("|")
      )
      continue
    }

    if (isBlockBoundaryLine(line)) {
      flushSegment()
      finalLines.push(stripInlineCodeSpansFromSegment(line))
      continue
    }
    if (segment.length > 0 && parsed.quoteDepth !== segmentQuoteDepth) {
      flushSegment()
    }
    segment.push(line)
    segmentQuoteDepth = parsed.quoteDepth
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

const MAX_CANDIDATE_BRANCHES = 32

function evaluateEstreeStringCandidates(expr) {
  if (!expr || typeof expr !== "object") {
    return { values: [], isExactSingle: false, isComplete: false }
  }
  if (expr.type === "Literal") {
    if (typeof expr.value === "string" || typeof expr.value === "number") {
      return { values: [String(expr.value)], isExactSingle: true, isComplete: true }
    }
    if (expr.value === null || expr.value === undefined || expr.value === false) {
      return { values: [], isExactSingle: false, isComplete: true }
    }
    if (expr.value === true) {
      return { values: ["true"], isExactSingle: true, isComplete: true }
    }
    return { values: [], isExactSingle: false, isComplete: false }
  }
  if (expr.type === "TemplateLiteral" && Array.isArray(expr.quasis)) {
    const expressions = Array.isArray(expr.expressions) ? expr.expressions : []
    if (expressions.length === 0 && expr.quasis.length === 1) {
      const cooked = expr.quasis[0]?.value?.cooked
      if (typeof cooked === "string") {
        return { values: [cooked], isExactSingle: true, isComplete: true }
      }
      return { values: [], isExactSingle: false, isComplete: false }
    }
    let combinations = [expr.quasis[0]?.value?.cooked ?? ""]
    let allExactSingle = true
    let allComplete = true
    for (let i = 0; i < expressions.length; i += 1) {
      const sub = evaluateEstreeStringCandidates(expressions[i])
      const tail = expr.quasis[i + 1]?.value?.cooked ?? ""
      if (!sub.isExactSingle) allExactSingle = false
      if (!sub.isComplete) allComplete = false
      if (sub.values.length === 0) {
        return { values: [], isExactSingle: false, isComplete: false }
      }
      const next = []
      for (const prefix of combinations) {
        for (const part of sub.values) {
          if (next.length < MAX_CANDIDATE_BRANCHES) {
            next.push(prefix + part + tail)
          }
        }
      }
      combinations = next
    }
    return {
      values: combinations,
      isExactSingle: allExactSingle && combinations.length === 1,
      isComplete: allComplete,
    }
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = evaluateEstreeStringCandidates(expr.left)
    const right = evaluateEstreeStringCandidates(expr.right)
    if (left.values.length === 0 || right.values.length === 0) {
      return { values: [], isExactSingle: false, isComplete: false }
    }
    const combined = []
    for (const l of left.values) {
      for (const r of right.values) {
        if (combined.length < MAX_CANDIDATE_BRANCHES) {
          combined.push(l + r)
        }
      }
    }
    return {
      values: combined,
      isExactSingle:
        left.isExactSingle && right.isExactSingle && combined.length === 1,
      isComplete: left.isComplete && right.isComplete,
    }
  }
  if (expr.type === "ConditionalExpression") {
    const cons = evaluateEstreeStringCandidates(expr.consequent)
    const alt = evaluateEstreeStringCandidates(expr.alternate)
    return {
      values: [...new Set([...cons.values, ...alt.values])].slice(
        0,
        MAX_CANDIDATE_BRANCHES
      ),
      isExactSingle: false,
      isComplete: cons.isComplete && alt.isComplete,
    }
  }
  if (expr.type === "LogicalExpression") {
    const left = evaluateEstreeStringCandidates(expr.left)
    const right = evaluateEstreeStringCandidates(expr.right)
    return {
      values: [...new Set([...left.values, ...right.values])].slice(
        0,
        MAX_CANDIDATE_BRANCHES
      ),
      isExactSingle: false,
      isComplete: left.isComplete && right.isComplete,
    }
  }
  if (
    expr.type === "SequenceExpression" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length > 0
  ) {
    return evaluateEstreeStringCandidates(
      expr.expressions[expr.expressions.length - 1]
    )
  }
  return { values: [], isExactSingle: false, isComplete: false }
}

function unwrapEstreeExpression(estree) {
  if (!estree || !Array.isArray(estree.body) || estree.body.length === 0) {
    return undefined
  }
  const stmt = estree.body[0]
  return stmt?.type === "ExpressionStatement" ? stmt.expression : undefined
}

function evaluatePropertyKey(prop) {
  if (!prop?.computed) {
    if (prop?.key?.type === "Identifier" && typeof prop.key.name === "string") {
      return { kind: "exact", name: prop.key.name }
    }
    if (prop?.key?.type === "Literal" && typeof prop.key.value === "string") {
      return { kind: "exact", name: prop.key.value }
    }
    return { kind: "dynamic" }
  }
  const evaluated = evaluateEstreeStringCandidates(prop.key)
  if (evaluated.isExactSingle && evaluated.values.length === 1) {
    return { kind: "exact", name: evaluated.values[0] }
  }
  return { kind: "dynamic" }
}

function applySpreadExpressionToImgSrc(expr, state) {
  if (!expr || typeof expr !== "object") {
    return { urls: state.urls, removableUrl: null, hasUncertainSrc: true }
  }
  if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
    let next = state
    for (const prop of expr.properties) {
      if (prop?.type === "SpreadElement") {
        next = applySpreadExpressionToImgSrc(prop.argument, next)
        continue
      }
      if (prop?.type === "Property") {
        const keyInfo = evaluatePropertyKey(prop)
        if (keyInfo.kind === "dynamic") {
          const valEval = evaluateEstreeStringCandidates(prop.value)
          const extraUrls = valEval.values.map((v) => v.trim()).filter(Boolean)
          next = {
            urls: [...new Set([...next.urls, ...extraUrls])],
            removableUrl: null,
            hasUncertainSrc: true,
          }
          continue
        }
        if (keyInfo.name === "src") {
          const valEval = evaluateEstreeStringCandidates(prop.value)
          const trimmed = valEval.values.map((v) => v.trim()).filter(Boolean)
          if (valEval.isExactSingle && trimmed.length === 1) {
            next = {
              urls: [trimmed[0]],
              removableUrl: trimmed[0],
              hasUncertainSrc: false,
            }
          } else {
            next = {
              urls: [...new Set([...next.urls, ...trimmed])],
              removableUrl: null,
              hasUncertainSrc: true,
            }
          }
        }
      }
    }
    return next
  }
  if (expr.type === "ConditionalExpression") {
    const cons = applySpreadExpressionToImgSrc(expr.consequent, state)
    const alt = applySpreadExpressionToImgSrc(expr.alternate, state)
    return {
      urls: [...new Set([...cons.urls, ...alt.urls])],
      removableUrl: null,
      hasUncertainSrc: true,
    }
  }
  if (expr.type === "LogicalExpression") {
    const left = applySpreadExpressionToImgSrc(expr.left, state)
    const right = applySpreadExpressionToImgSrc(expr.right, state)
    return {
      urls: [...new Set([...state.urls, ...left.urls, ...right.urls])],
      removableUrl: null,
      hasUncertainSrc: true,
    }
  }
  if (
    expr.type === "SequenceExpression" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length > 0
  ) {
    return applySpreadExpressionToImgSrc(
      expr.expressions[expr.expressions.length - 1],
      state
    )
  }
  return { urls: state.urls, removableUrl: null, hasUncertainSrc: true }
}

function inspectJsxImgSrc(node) {
  if (
    (node?.type !== "mdxJsxFlowElement" && node?.type !== "mdxJsxTextElement") ||
    typeof node?.name !== "string" ||
    node.name.toLowerCase() !== "img" ||
    !Array.isArray(node.attributes)
  ) {
    return { urls: [], removableUrl: null, hasUncertainSrc: false }
  }

  let state = { urls: [], removableUrl: null, hasUncertainSrc: false }
  for (const attr of node.attributes) {
    if (attr?.type === "mdxJsxAttribute" && attr.name === "src") {
      if (typeof attr.value === "string") {
        const trimmed = attr.value.trim()
        state = trimmed
          ? { urls: [trimmed], removableUrl: trimmed, hasUncertainSrc: false }
          : { urls: [], removableUrl: null, hasUncertainSrc: false }
        continue
      }
      if (
        attr.value &&
        typeof attr.value === "object" &&
        attr.value.type === "mdxJsxAttributeValueExpression"
      ) {
        const expr = unwrapEstreeExpression(attr.value.data?.estree)
        const valEval = evaluateEstreeStringCandidates(expr)
        const trimmed = valEval.values.map((v) => v.trim()).filter(Boolean)
        if (valEval.isExactSingle && trimmed.length === 1) {
          state = {
            urls: [trimmed[0]],
            removableUrl: trimmed[0],
            hasUncertainSrc: false,
          }
        } else {
          state = {
            urls: [...new Set(trimmed)],
            removableUrl: null,
            hasUncertainSrc: true,
          }
        }
      }
      continue
    }
    if (attr?.type === "mdxJsxExpressionAttribute") {
      const expr = unwrapEstreeExpression(attr.data?.estree)
      state = applySpreadExpressionToImgSrc(expr, state)
    }
  }
  return state
}

function inspectEstreeJsxImgElement(jsxEl) {
  const opening = jsxEl?.openingElement
  if (
    !opening ||
    opening.type !== "JSXOpeningElement" ||
    opening.name?.type !== "JSXIdentifier" ||
    typeof opening.name.name !== "string" ||
    opening.name.name.toLowerCase() !== "img"
  ) {
    return { urls: [], removableUrl: null, hasUncertainSrc: false }
  }

  let state = { urls: [], removableUrl: null, hasUncertainSrc: false }
  for (const attr of opening.attributes ?? []) {
    if (
      attr?.type === "JSXAttribute" &&
      attr.name?.type === "JSXIdentifier" &&
      attr.name.name === "src"
    ) {
      const val = attr.value
      if (val?.type === "Literal" && typeof val.value === "string") {
        const trimmed = val.value.trim()
        state = trimmed
          ? { urls: [trimmed], removableUrl: trimmed, hasUncertainSrc: false }
          : { urls: [], removableUrl: null, hasUncertainSrc: false }
      } else if (val?.type === "JSXExpressionContainer") {
        const valEval = evaluateEstreeStringCandidates(val.expression)
        const trimmed = valEval.values.map((v) => v.trim()).filter(Boolean)
        if (valEval.isExactSingle && trimmed.length === 1) {
          state = {
            urls: [trimmed[0]],
            removableUrl: trimmed[0],
            hasUncertainSrc: false,
          }
        } else {
          state = {
            urls: [...new Set(trimmed)],
            removableUrl: null,
            hasUncertainSrc: true,
          }
        }
      }
      continue
    }
    if (attr?.type === "JSXSpreadAttribute") {
      state = applySpreadExpressionToImgSrc(attr.argument, state)
    }
  }
  return state
}

function collectEstreeNestedImgInfo(estree) {
  const urls = []
  let hasUncertainSrc = false
  if (!estree || typeof estree !== "object") {
    return { urls, hasUncertainSrc }
  }
  const visited = new Set()
  const walk = (node) => {
    if (!node || typeof node !== "object" || visited.has(node)) return
    visited.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node.type === "JSXElement") {
      const info = inspectEstreeJsxImgElement(node)
      for (const u of info.urls) urls.push(u)
      if (info.hasUncertainSrc) hasUncertainSrc = true
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue
      const val = node[key]
      if (val && typeof val === "object") walk(val)
    }
  }
  walk(estree)
  return { urls, hasUncertainSrc }
}

function collectAllNestedEstreeImgInfo(node) {
  const urls = []
  let hasUncertainSrc = false

  const merge = (estree) => {
    if (!estree) return
    const info = collectEstreeNestedImgInfo(estree)
    for (const u of info.urls) urls.push(u)
    if (info.hasUncertainSrc) hasUncertainSrc = true
  }

  if (
    node?.type === "mdxjsEsm" ||
    node?.type === "mdxFlowExpression" ||
    node?.type === "mdxTextExpression"
  ) {
    merge(node.data?.estree)
  }

  if (
    (node?.type === "mdxJsxFlowElement" || node?.type === "mdxJsxTextElement") &&
    Array.isArray(node.attributes)
  ) {
    for (const attr of node.attributes) {
      if (
        attr?.type === "mdxJsxAttribute" &&
        attr.value &&
        typeof attr.value === "object"
      ) {
        merge(attr.value.data?.estree)
      } else if (attr?.type === "mdxJsxExpressionAttribute") {
        merge(attr.data?.estree)
      }
    }
  }

  return { urls, hasUncertainSrc }
}

function extractUrlsFromStandaloneImgTags(source) {
  const urls = []
  const lower = source.toLowerCase()
  let cursor = 0
  while (cursor < source.length) {
    const idx = lower.indexOf("<img", cursor)
    if (idx === -1) break
    const nextChar = source[idx + 4]
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      cursor = idx + 4
      continue
    }
    const end = findHtmlOrJsxTagEnd(source, idx)
    if (end === -1) {
      cursor = idx + 4
      continue
    }
    const rawTag = source.slice(idx, end)
    cursor = end

    const selfClosingTag = rawTag.endsWith("/>")
      ? rawTag
      : `${rawTag.slice(0, -1)} />`

    let parsedOk = false
    try {
      const tagTree = mdxImageParser.parse(selfClosingTag)
      visit(tagTree, (node) => {
        const jsxInfo = inspectJsxImgSrc(node)
        for (const u of jsxInfo.urls) {
          const decoded = decodeHtmlCharacterReferences(u).trim()
          if (decoded) urls.push(decoded)
        }
        const nested = collectAllNestedEstreeImgInfo(node)
        for (const u of nested.urls) {
          const decoded = decodeHtmlCharacterReferences(u).trim()
          if (decoded) urls.push(decoded)
        }
      })
      parsedOk = true
    } catch {
      parsedOk = false
    }

    if (!parsedOk) {
      const decodedTag = decodeHtmlCharacterReferences(rawTag)
      for (const candidateTag of decodedTag !== rawTag
        ? [rawTag, decodedTag]
        : [rawTag]) {
        HTML_IMG_SRC_RE.lastIndex = 0
        let m
        while ((m = HTML_IMG_SRC_RE.exec(candidateTag)) !== null) {
          const src = decodeHtmlCharacterReferences(
            m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? ""
          ).trim()
          if (src) urls.push(src)
        }
      }
    }
  }
  return urls
}

export function collectArticleMediaUrlReferences(content, cover) {
  const refsByUrl = new Map()
  let syntaxParseFailed = false
  let hasUncertainImgSrc = false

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
      if (
        node?.type === "mdxJsxFlowElement" ||
        node?.type === "mdxJsxTextElement"
      ) {
        const jsxInfo = inspectJsxImgSrc(node)
        if (jsxInfo.hasUncertainSrc) hasUncertainImgSrc = true
        for (const u of jsxInfo.urls) addRef(u)
        const nested = collectAllNestedEstreeImgInfo(node)
        if (nested.hasUncertainSrc) hasUncertainImgSrc = true
        for (const u of nested.urls) addRef(u)
        return
      }
      if (
        node?.type === "mdxjsEsm" ||
        node?.type === "mdxFlowExpression" ||
        node?.type === "mdxTextExpression"
      ) {
        const nested = collectAllNestedEstreeImgInfo(node)
        if (nested.hasUncertainSrc) hasUncertainImgSrc = true
        for (const u of nested.urls) addRef(u)
        return
      }

      const isIndentedCodeNode = syntaxParseFailed && node?.type === "code"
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
          if (syntaxParseFailed) {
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
        if (syntaxParseFailed && decodedValue !== node.value) {
          scanText(decodedValue)
        }
      }
    })

    if (syntaxParseFailed && hasHtmlImageMarker && definitions.size > 0) {
      for (const defUrl of definitions.values()) {
        const canonical = canonicalizeAssetUrl(
          decodeHtmlCharacterReferences(defUrl)
        )
        if (canonical && !refsByUrl.has(canonical)) {
          addRef(decodeHtmlCharacterReferences(defUrl))
        }
      }
    }

    if (syntaxParseFailed) {
      const unquotedNonCode = String(nonCodeSource ?? content).replace(
        /^[ \t]*(?:>[ \t]?)+/gm,
        ""
      )
      const decodedUnquoted = decodeHtmlCharacterReferences(unquotedNonCode)

      for (const tagUrl of extractUrlsFromStandaloneImgTags(unquotedNonCode)) {
        const canonical = canonicalizeAssetUrl(tagUrl)
        if (canonical && !refsByUrl.has(canonical)) {
          addRef(tagUrl)
        }
      }
      if (decodedUnquoted !== unquotedNonCode) {
        for (const tagUrl of extractUrlsFromStandaloneImgTags(decodedUnquoted)) {
          const canonical = canonicalizeAssetUrl(tagUrl)
          if (canonical && !refsByUrl.has(canonical)) {
            addRef(tagUrl)
          }
        }
      }

      const crossNodeSources =
        decodedUnquoted !== unquotedNonCode
          ? [unquotedNonCode, decodedUnquoted]
          : [unquotedNonCode]

      for (const candidateSource of crossNodeSources) {
        for (const rawUrl of scanMarkdownImages(candidateSource)) {
          const url = decodeHtmlCharacterReferences(rawUrl).trim()
          const canonical = canonicalizeAssetUrl(url)
          if (canonical && !refsByUrl.has(canonical)) {
            addRef(url)
          }
        }

        if (candidateSource.includes("![")) {
          MULTILINE_MD_DEF_RE.lastIndex = 0
          let match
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
      syntaxParseFailed = true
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

  refsByUrl.parseFailed = syntaxParseFailed || hasUncertainImgSrc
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

    const existingUnresolvedUrls = []
    if (!refsByUrl.parseFailed && tx.unresolvedMediaReference?.findMany) {
      const existingUnresolved = await tx.unresolvedMediaReference.findMany({
        where: { articleId: currentArticle.id },
        select: { publicUrl: true },
      })
      for (const row of existingUnresolved ?? []) {
        const canonical = canonicalizeAssetUrl(row.publicUrl)
        if (canonical) existingUnresolvedUrls.push(canonical)
      }
    }

    const allUrlsToLock = [
      ...new Set([...existingUnresolvedUrls, ...refsByUrl.keys()]),
    ].sort()
    if (allUrlsToLock.length > 0 && typeof tx.$executeRaw === "function") {
      for (const url of allUrlsToLock) {
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-url:' || ${url}))`
        )
      }
    }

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
  })
}

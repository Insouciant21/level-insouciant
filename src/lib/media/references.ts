import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { parseMdxTree } from "@/lib/mdx"
import { visit } from "unist-util-visit"

export type MediaReference = {
  url: string
  count: number
}

type MdxPosition = {
  start: { offset?: number }
  end: { offset?: number }
}

type EstreeNode = {
  type?: string
  value?: unknown
  operator?: string
  left?: EstreeNode
  right?: EstreeNode
  test?: EstreeNode
  consequent?: EstreeNode
  alternate?: EstreeNode
  expression?: EstreeNode
  expressions?: EstreeNode[]
  argument?: EstreeNode
  quasis?: Array<{ value?: { cooked?: string | null; raw?: string } }>
  properties?: EstreeNode[]
  key?: EstreeNode
  name?: string | EstreeNode
  computed?: boolean
  body?: EstreeNode[]
  openingElement?: EstreeNode
  attributes?: EstreeNode[]
  children?: EstreeNode[]
  declarations?: EstreeNode[]
  init?: EstreeNode
  callee?: EstreeNode
  arguments?: EstreeNode[]
  elements?: Array<EstreeNode | null>
  object?: EstreeNode
  property?: EstreeNode
}

type MdxJsxAttribute = {
  type: string
  name?: string
  value?:
    | string
    | {
        type?: string
        value?: string
        data?: { estree?: EstreeNode }
      }
    | null
  data?: { estree?: EstreeNode }
}

type MdxNode = {
  type: string
  url?: string
  alt?: string | null
  identifier?: string
  name?: string
  value?: string
  attributes?: MdxJsxAttribute[]
  children?: MdxNode[]
  position?: MdxPosition
  data?: { estree?: EstreeNode }
}

// Match real `src=` attribute ONLY when preceded by whitespace or end of a
// quoted attribute value — NEVER after `-` (e.g. `data-src=...`) or identifier chars!
const HTML_IMG_SRC_RE =
  /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)'|([^\s"'=<>`{}]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[(?:\\[\s\S]|[^\[\]\\])+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const URL_BACKSLASH_ESCAPE_RE = /\\([:/._~?#&=+%@-])/g
const GFM_TABLE_DELIMITER_RE =
  /^[ \t]*\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+[ \t]*\|?[ \t]*$|^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$/

const NAMED_CHARACTER_REFERENCES: Record<string, string> = {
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

/**
 * Decodes HTML/MDX character references (decimal `&#47;`, hex `&#x2f;`, and
 * common named entities such as `&colon;`, `&sol;`, `&amp;`) plus URL-safe
 * backslash escapes while preserving Markdown structural delimiters like `\]`.
 */
export function decodeHtmlCharacterReferences(input: string): string {
  if (!input.includes("&") && !input.includes("\\")) {
    return input
  }
  const decodedRefs = input.replace(
    CHAR_REF_RE,
    (full, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined) {
        const codePoint = Number.parseInt(dec, 10)
        if (
          Number.isFinite(codePoint) &&
          codePoint >= 0x01 &&
          codePoint <= 0x10ffff
        ) {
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
        if (
          Number.isFinite(codePoint) &&
          codePoint >= 0x01 &&
          codePoint <= 0x10ffff
        ) {
          try {
            return String.fromCodePoint(codePoint)
          } catch {
            return full
          }
        }
        return full
      }
      if (named !== undefined && Object.hasOwn(NAMED_CHARACTER_REFERENCES, named)) {
        return NAMED_CHARACTER_REFERENCES[named]!
      }
      return full
    }
  )
  return decodedRefs.replace(URL_BACKSLASH_ESCAPE_RE, "$1")
}

const commonMarkFallbackParser = unified().use(remarkParse).use(remarkGfm)

function countLeadingSpaces(text: string): number {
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

function parseContainerPrefix(line: string): {
  quoteDepth: number
  afterQuotes: string
  afterContainers: string
  hasListMarker: boolean
  listContentIndent: number
  leadingQuoteDepthBeforeList: number
  innerQuoteDepthAfterList: number
} {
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
      listContentIndent += lMatch[1]!.length
      rest = rest.slice(lMatch[1]!.length)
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

function stripQuoteLevels(line: string, count: number): string {
  let rest = line
  for (let i = 0; i < count; i += 1) {
    const match = /^[ \t]*>[ \t]?/.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length)
  }
  return rest
}

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1
  }
  return count
}

function isBlockBoundaryLine(line: string): boolean {
  const { afterQuotes } = parseContainerPrefix(line)
  if (/^[ \t]*$/.test(afterQuotes)) return true
  if (/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.test(afterQuotes)) return true
  if (/^[ \t]*#{1,6}(?:[ \t]|$)/.test(afterQuotes)) return true
  if (/^[ \t]*(?:={2,}|-{2,})[ \t]*$/.test(afterQuotes)) return true
  if (/^[ \t]*<\/?[A-Za-z]/.test(afterQuotes)) return true
  return false
}

/**
 * Finds the closing `>` of an HTML/JSX opening tag starting at `start`,
 * accurately tracking quoted strings (`"`, `'`), template literals (with `\`
 * escapes and nested `${...}` expressions), JSX `{...}` brace depth, and JS
 * block (`/* ... *\/`) & line (`// ...`) comments inside expressions.
 */
function findHtmlOrJsxTagEnd(text: string, start: number): number {
  let i = start + 1
  let quote: '"' | "'" | null = null
  // Stack of active brace contexts: "expr" for JSX `{...}` or nested `{...}`,
  // "template" for inside `` `...` `` awaiting `${` or closing `` ` ``.
  const stack: Array<"expr" | "template"> = []

  while (i < text.length) {
    const ch = text[i]!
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

    // Inside a JS expression `{...}`: skip JS block & line comments so `>` or
    // `}` inside comments cannot prematurely close the expression or tag.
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

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && countPrecedingBackslashes(line, i) % 2 === 0) {
      return true
    }
  }
  return false
}

function splitUnescapedPipes(line: string): string[] {
  const cells: string[] = []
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

/**
 * Identifies genuine GFM table lines by requiring a real delimiter row
 * (`--- | ---` or `| --- |`) right beneath a pipe-containing header row,
 * avoiding false table splitting on ordinary paragraphs like `` `| ![x](url) |` ``
 * while supporting borderless 2-column tables (`A | B`).
 */
function findGfmTableLineIndices(lines: string[]): Set<number> {
  const tableLines = new Set<number>()
  for (let i = 1; i < lines.length; i += 1) {
    const delim = parseContainerPrefix(lines[i]!).afterQuotes
    if (!GFM_TABLE_DELIMITER_RE.test(delim)) continue
    const header = parseContainerPrefix(lines[i - 1]!).afterQuotes
    if (!header.trim() || !hasUnescapedPipe(header)) continue

    tableLines.add(i - 1)
    tableLines.add(i)
    for (let j = i + 1; j < lines.length; j += 1) {
      const row = parseContainerPrefix(lines[j]!).afterQuotes
      if (!row.trim() || !hasUnescapedPipe(row)) break
      tableLines.add(j)
    }
  }
  return tableLines
}

function stripInlineCodeSpansFromSegment(segment: string): string {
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

/**
 * Container-aware MDX fence + inline-code stripper.
 * - Uses a proper `listStack` for nested list indents (`- first\n  - second\n\n  ~~~js`).
 * - Consumes ONLY the exact `innerQuoteDepth` present when a fence opened so
 *   literal `> ~~~` inside top-level `~~~md` never prematurely closes the fence.
 * - Detects genuine GFM tables via delimiter rows (`--- | ---`) so borderless
 *   2-column tables work without falsely splitting `` `| ![demo](url) |` ``.
 * - Preserves multi-line JSX tags even inside lists (`- <img ...`) or across blank lines.
 */
export function stripExcludedCodeRanges(source: string): string {
  const lines = source.split(/\r?\n/)
  const outLines: string[] = []
  let openFence: {
    char: "`" | "~"
    length: number
    quoteDepth: number
    leadingQuoteDepth: number
    innerQuoteDepth: number
    listFence: boolean
    listMinIndent: number
  } | null = null
  const listStack: Array<{ quoteDepth: number; minIndent: number }> = []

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
          // Strip ONLY the exact `innerQuoteDepth` that existed when the fence opened!
          const strippedForClose =
            openFence.innerQuoteDepth > 0
              ? stripQuoteLevels(afterLeadingQuotes, openFence.innerQuoteDepth)
              : afterLeadingQuotes
          const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(strippedForClose)
          if (
            closeMatch &&
            closeMatch[1]![0] === openFence.char &&
            closeMatch[1]!.length >= openFence.length
          ) {
            openFence = null
          }
          outLines.push("")
          continue
        }
      }
    }

    // Maintain nested list stack across continuation lines (e.g. `- first\n  - second\n\n  ~~~js`).
    if (parsed.hasListMarker) {
      while (
        listStack.length > 0 &&
        (listStack[listStack.length - 1]!.quoteDepth >
          parsed.leadingQuoteDepthBeforeList ||
          (listStack[listStack.length - 1]!.quoteDepth ===
            parsed.leadingQuoteDepthBeforeList &&
            listStack[listStack.length - 1]!.minIndent >=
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
        const topList = listStack[listStack.length - 1]!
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
      const marker = openMatch[1]!
      const info = openMatch[2]!
      const char = marker[0] as "`" | "~"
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
              ? topList!.minIndent
              : 0,
        }
        outLines.push("")
        continue
      }
    }

    outLines.push(line)
  }

  const gfmTableLines = findGfmTableLineIndices(outLines)

  const finalLines: string[] = []
  let segment: string[] = []
  let segmentQuoteDepth = -1

  const flushSegment = () => {
    if (segment.length === 0) return
    const stripped = stripInlineCodeSpansFromSegment(segment.join("\n"))
    finalLines.push(...stripped.split("\n"))
    segment = []
    segmentQuoteDepth = -1
  }

  for (let idx = 0; idx < outLines.length; idx += 1) {
    const line = outLines[idx]!
    const parsed = parseContainerPrefix(line)

    // Preserve multi-line opening HTML/JSX tags even inside lists (`- <img\n...`)
    // or across blank lines (`<img\n\n  data-a="`" src="..." data-b="`"\n/>`).
    const trimmedAfterContainers = parsed.afterContainers.trimStart()
    if (/^<[A-Za-z]/.test(trimmedAfterContainers)) {
      const tagStartInLine = line.indexOf("<")
      if (tagStartInLine !== -1 && findHtmlOrJsxTagEnd(line, tagStartInLine) === -1) {
        flushSegment()
        const tagLines: string[] = [line]
        let closed = false
        const maxLookahead = Math.min(outLines.length - 1, idx + 60)
        for (let nextIdx = idx + 1; nextIdx <= maxLookahead; nextIdx += 1) {
          tagLines.push(outLines[nextIdx]!)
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
        // Unclosed tag: emit only the first line verbatim (don't swallow rest of doc)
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

function scanMarkdownImages(source: string): string[] {
  const urls: string[] = []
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
    while (k < source.length && /\s/.test(source[k]!)) {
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
      while (
        urlEnd < source.length &&
        !/[\s"'<>()`]/.test(source[urlEnd]!)
      ) {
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

function extractUrlsFromStandaloneImgTags(source: string): string[] {
  const urls: string[] = []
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
      const tagTree = parseMdxTree(selfClosingTag) as MdxNode
      visitAllNodes(tagTree, (node) => {
        const jsxInfo = inspectJsxImgSrc(node)
        for (const u of jsxInfo.urls) {
          const decoded = decodeHtmlCharacterReferences(u).trim()
          if (decoded) {
            urls.push(decoded)
          }
        }
        const nested = collectAllNestedEstreeImgInfo(node)
        for (const u of nested.urls) {
          const decoded = decodeHtmlCharacterReferences(u).trim()
          if (decoded) {
            urls.push(decoded)
          }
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
        let m: RegExpExecArray | null
        while ((m = HTML_IMG_SRC_RE.exec(candidateTag)) !== null) {
          const src = decodeHtmlCharacterReferences(
            m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? ""
          ).trim()
          if (src) {
            urls.push(src)
          }
        }
      }
    }
  }
  return urls
}

export function extractFallbackImageReferences(source: string): MediaReference[] {
  const nonCodeSource = stripExcludedCodeRanges(source)
  const tree = commonMarkFallbackParser.parse(nonCodeSource) as MdxNode
  const definitions = collectDefinitions(tree)
  const references = new Map<string, MediaReference>()

  const recordUrl = (url: string) => {
    const trimmed = url.trim()
    if (!trimmed) return
    const reference = references.get(trimmed)
    if (reference) {
      reference.count += 1
    } else {
      references.set(trimmed, { url: trimmed, count: 1 })
    }
  }

  let hasHtmlImageMarker = false

  visitAllNodes(tree, (node) => {
    const directUrls = getNodeImageUrls(node, definitions)
    const recordedInThisNode = new Set<string>()
    for (const url of directUrls) {
      const normalized = decodeHtmlCharacterReferences(url).trim()
      if (normalized && !recordedInThisNode.has(normalized)) {
        recordUrl(normalized)
        recordedInThisNode.add(normalized)
      }
    }

    const isIndentedCodeNode = node.type === "code"
    if (
      (node.type === "html" || isIndentedCodeNode) &&
      typeof node.value === "string"
    ) {
      const decodedValue = decodeHtmlCharacterReferences(node.value)
      if (node.value.includes("![") || decodedValue.includes("![")) {
        hasHtmlImageMarker = true
      }

      const scanText = (text: string, includeHtmlImg: boolean) => {
        if (includeHtmlImg) {
          HTML_IMG_SRC_RE.lastIndex = 0
          let imgMatch: RegExpExecArray | null
          while ((imgMatch = HTML_IMG_SRC_RE.exec(text)) !== null) {
            const src = decodeHtmlCharacterReferences(
              imgMatch[1] ??
                imgMatch[2] ??
                imgMatch[3] ??
                imgMatch[4] ??
                imgMatch[5] ??
                imgMatch[6] ??
                ""
            ).trim()
            if (src && !recordedInThisNode.has(src)) {
              recordUrl(src)
              recordedInThisNode.add(src)
            }
          }
        }
        ANGLE_BRACKET_URL_RE.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = ANGLE_BRACKET_URL_RE.exec(text)) !== null) {
          const candidate = decodeHtmlCharacterReferences(match[1] ?? "").trim()
          if (candidate && !recordedInThisNode.has(candidate)) {
            recordUrl(candidate)
            recordedInThisNode.add(candidate)
          }
        }

        const strippedAngle = text.replace(ANGLE_BRACKET_URL_RE, " ")
        RAW_HTTP_URL_RE.lastIndex = 0
        while ((match = RAW_HTTP_URL_RE.exec(strippedAngle)) !== null) {
          const candidate = decodeHtmlCharacterReferences(match[0] ?? "").trim()
          if (candidate && !recordedInThisNode.has(candidate)) {
            recordUrl(candidate)
            recordedInThisNode.add(candidate)
          }
        }
      }

      scanText(node.value, isIndentedCodeNode)
      if (decodedValue !== node.value) {
        scanText(decodedValue, true)
      }
    }
  })

  if (hasHtmlImageMarker && definitions.size > 0) {
    for (const defUrl of definitions.values()) {
      const trimmed = decodeHtmlCharacterReferences(defUrl).trim()
      if (trimmed && !references.has(trimmed)) {
        recordUrl(trimmed)
      }
    }
  }

  const unquotedNonCode = nonCodeSource.replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
  const decodedUnquoted = decodeHtmlCharacterReferences(unquotedNonCode)

  for (const tagUrl of extractUrlsFromStandaloneImgTags(unquotedNonCode)) {
    if (tagUrl && !references.has(tagUrl)) {
      recordUrl(tagUrl)
    }
  }
  if (decodedUnquoted !== unquotedNonCode) {
    for (const tagUrl of extractUrlsFromStandaloneImgTags(decodedUnquoted)) {
      if (tagUrl && !references.has(tagUrl)) {
        recordUrl(tagUrl)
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
      if (url && !references.has(url)) {
        recordUrl(url)
      }
    }

    if (candidateSource.includes("![")) {
      MULTILINE_MD_DEF_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = MULTILINE_MD_DEF_RE.exec(candidateSource)) !== null) {
        const url = decodeHtmlCharacterReferences(
          match[1] ?? match[2] ?? ""
        ).trim()
        if (url && !references.has(url)) {
          recordUrl(url)
        }
      }
    }
  }

  return [...references.values()]
}

export function normalizeReferenceUrl(url: string): string {
  const trimmed = url.trim()

  if (trimmed.endsWith("://")) {
    return trimmed
  }

  return trimmed.replace(/([^:])\/+$/, "$1")
}

export function canonicalizeReferenceUrl(url: string): string {
  const normalized = normalizeReferenceUrl(url)
  if (!normalized || normalized.endsWith("://")) {
    return normalized
  }

  const queryOrHashIndex = normalized.search(/[?#]/)
  if (queryOrHashIndex === -1) {
    return normalized
  }

  return normalizeReferenceUrl(normalized.slice(0, queryOrHashIndex))
}

function parseMdx(source: string): MdxNode {
  try {
    return parseMdxTree(source) as MdxNode
  } catch {
    throw new Error("MEDIA_REFERENCE_PARSE_FAILED")
  }
}

function collectDefinitions(tree: MdxNode): Map<string, string> {
  const definitions = new Map<string, string>()

  visit(tree as never, "definition", ((node: unknown) => {
    const def = node as MdxNode
    if (typeof def.identifier === "string" && typeof def.url === "string") {
      const key = def.identifier.trim().toLowerCase()
      if (key && !definitions.has(key)) {
        definitions.set(key, def.url)
      }
    }
  }) as never)

  return definitions
}

type EstreeStringEval = {
  /** All statically enumerable string candidates (even from conditional/logical branches). */
  values: string[]
  /** True ONLY when expression evaluates to one unambiguous static string (safe to auto-remove). */
  isExactSingle: boolean
  /** True when all possible runtime string outcomes are enumerated in `values`. */
  isComplete: boolean
}

const MAX_CANDIDATE_BRANCHES = 32

function evaluateEstreeStringCandidates(
  expr: EstreeNode | undefined
): EstreeStringEval {
  if (!expr || typeof expr !== "object") {
    return { values: [], isExactSingle: false, isComplete: false }
  }

  if (expr.type === "Literal") {
    if (typeof expr.value === "string" || typeof expr.value === "number") {
      return {
        values: [String(expr.value)],
        isExactSingle: true,
        isComplete: true,
      }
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

    let combinations: string[] = [expr.quasis[0]?.value?.cooked ?? ""]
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
      const nextCombos: string[] = []
      for (const prefix of combinations) {
        for (const part of sub.values) {
          if (nextCombos.length < MAX_CANDIDATE_BRANCHES) {
            nextCombos.push(prefix + part + tail)
          }
        }
      }
      combinations = nextCombos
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
    const combined: string[] = []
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
    const merged = [...new Set([...cons.values, ...alt.values])].slice(
      0,
      MAX_CANDIDATE_BRANCHES
    )
    return {
      values: merged,
      isExactSingle: false,
      isComplete: cons.isComplete && alt.isComplete,
    }
  }

  if (expr.type === "LogicalExpression") {
    const left = evaluateEstreeStringCandidates(expr.left)
    const right = evaluateEstreeStringCandidates(expr.right)
    const merged = [...new Set([...left.values, ...right.values])].slice(
      0,
      MAX_CANDIDATE_BRANCHES
    )
    return {
      values: merged,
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

function unwrapEstreeExpression(estree: EstreeNode | undefined): EstreeNode | undefined {
  if (!estree || !Array.isArray(estree.body) || estree.body.length === 0) {
    return undefined
  }
  const stmt = estree.body[0]
  if (stmt?.type === "ExpressionStatement") {
    return stmt.expression
  }
  return undefined
}

function evaluatePropertyKey(prop: EstreeNode): {
  kind: "exact"
  name: string
} | {
  kind: "dynamic"
} {
  if (!prop.computed) {
    if (prop.key?.type === "Identifier" && typeof prop.key.name === "string") {
      return { kind: "exact", name: prop.key.name }
    }
    if (prop.key?.type === "Literal" && typeof prop.key.value === "string") {
      return { kind: "exact", name: prop.key.value }
    }
    return { kind: "dynamic" }
  }
  const evaluated = evaluateEstreeStringCandidates(prop.key)
  if (evaluated.isExactSingle && evaluated.values.length === 1) {
    return { kind: "exact", name: evaluated.values[0]! }
  }
  return { kind: "dynamic" }
}

type JsxImgSrcInfo = {
  urls: string[]
  removableUrl: string | null
  hasUncertainSrc: boolean
}

function applySpreadExpressionToImgSrc(
  expr: EstreeNode | undefined,
  state: JsxImgSrcInfo
): JsxImgSrcInfo {
  if (!expr || typeof expr !== "object") {
    return { urls: state.urls, removableUrl: null, hasUncertainSrc: true }
  }

  if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
    let next = state
    for (const prop of expr.properties) {
      if (prop.type === "SpreadElement") {
        next = applySpreadExpressionToImgSrc(prop.argument, next)
        continue
      }
      if (prop.type === "Property") {
        const keyInfo = evaluatePropertyKey(prop)
        if (keyInfo.kind === "dynamic") {
          const valEval = evaluateEstreeStringCandidates(
            prop.value as EstreeNode | undefined
          )
          const extraUrls = valEval.values.map((v) => v.trim()).filter(Boolean)
          next = {
            urls: [...new Set([...next.urls, ...extraUrls])],
            removableUrl: null,
            hasUncertainSrc: true,
          }
          continue
        }
        if (keyInfo.name === "src") {
          const valEval = evaluateEstreeStringCandidates(
            prop.value as EstreeNode | undefined
          )
          const trimmed = valEval.values.map((v) => v.trim()).filter(Boolean)
          if (valEval.isExactSingle && trimmed.length === 1) {
            next = {
              urls: [trimmed[0]!],
              removableUrl: trimmed[0]!,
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

function inspectJsxImgSrc(node: MdxNode): JsxImgSrcInfo {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    typeof node.name !== "string" ||
    node.name.toLowerCase() !== "img" ||
    !Array.isArray(node.attributes)
  ) {
    return { urls: [], removableUrl: null, hasUncertainSrc: false }
  }

  let state: JsxImgSrcInfo = {
    urls: [],
    removableUrl: null,
    hasUncertainSrc: false,
  }

  for (const attr of node.attributes) {
    if (attr.type === "mdxJsxAttribute" && attr.name === "src") {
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
            urls: [trimmed[0]!],
            removableUrl: trimmed[0]!,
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

    if (attr.type === "mdxJsxExpressionAttribute") {
      const expr = unwrapEstreeExpression(attr.data?.estree)
      state = applySpreadExpressionToImgSrc(expr, state)
    }
  }

  return state
}

function getJsxIdentifierName(
  nameNode: string | EstreeNode | undefined
): string | null {
  if (
    nameNode &&
    typeof nameNode === "object" &&
    nameNode.type === "JSXIdentifier" &&
    typeof nameNode.name === "string"
  ) {
    return nameNode.name
  }
  return null
}

function inspectEstreeJsxImgElement(jsxEl: EstreeNode): JsxImgSrcInfo {
  const opening = jsxEl.openingElement
  const tagName = opening ? getJsxIdentifierName(opening.name) : null
  if (
    !opening ||
    opening.type !== "JSXOpeningElement" ||
    !tagName ||
    tagName.toLowerCase() !== "img"
  ) {
    return { urls: [], removableUrl: null, hasUncertainSrc: false }
  }

  let state: JsxImgSrcInfo = {
    urls: [],
    removableUrl: null,
    hasUncertainSrc: false,
  }

  for (const attr of opening.attributes ?? []) {
    if (
      attr.type === "JSXAttribute" &&
      getJsxIdentifierName(attr.name) === "src"
    ) {
      const val = attr.value as EstreeNode | undefined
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
            urls: [trimmed[0]!],
            removableUrl: trimmed[0]!,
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

    if (attr.type === "JSXSpreadAttribute") {
      state = applySpreadExpressionToImgSrc(attr.argument, state)
    }
  }

  return state
}

function collectEstreeNestedImgInfo(estree: EstreeNode | undefined): {
  urls: string[]
  hasUncertainSrc: boolean
} {
  const urls: string[] = []
  let hasUncertainSrc = false
  if (!estree || typeof estree !== "object") {
    return { urls, hasUncertainSrc }
  }

  const visited = new Set<unknown>()
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object" || visited.has(node)) return
    visited.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const rec = node as EstreeNode
    if (rec.type === "JSXElement") {
      const info = inspectEstreeJsxImgElement(rec)
      for (const u of info.urls) {
        urls.push(u)
      }
      if (info.hasUncertainSrc) {
        hasUncertainSrc = true
      }
    }
    for (const key of Object.keys(rec)) {
      if (key === "loc" || key === "start" || key === "end") continue
      const val = (rec as Record<string, unknown>)[key]
      if (val && typeof val === "object") {
        walk(val)
      }
    }
  }

  walk(estree)
  return { urls, hasUncertainSrc }
}

/**
 * Collects nested JSX `<img>` URLs from ANY ESTree attached to an MDX node:
 * - `mdxjsEsm` (e.g. `export const Photo = () => <img src="..." />`)
 * - `mdxFlowExpression` / `mdxTextExpression` (e.g. `{true && <img src="..." />}`)
 * - JSX attributes & spreads on ANY element (e.g. `<div children={<img src="..." />} />`)
 */
function collectAllNestedEstreeImgInfo(node: MdxNode): {
  urls: string[]
  hasUncertainSrc: boolean
} {
  const urls: string[] = []
  let hasUncertainSrc = false

  const merge = (estree: EstreeNode | undefined) => {
    if (!estree) return
    const info = collectEstreeNestedImgInfo(estree)
    for (const u of info.urls) urls.push(u)
    if (info.hasUncertainSrc) hasUncertainSrc = true
  }

  if (
    node.type === "mdxjsEsm" ||
    node.type === "mdxFlowExpression" ||
    node.type === "mdxTextExpression"
  ) {
    merge(node.data?.estree)
  }

  if (
    (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
    Array.isArray(node.attributes)
  ) {
    for (const attr of node.attributes) {
      if (
        attr.type === "mdxJsxAttribute" &&
        attr.value &&
        typeof attr.value === "object"
      ) {
        merge(attr.value.data?.estree)
      } else if (attr.type === "mdxJsxExpressionAttribute") {
        merge(attr.data?.estree)
      }
    }
  }

  return { urls, hasUncertainSrc }
}

function getNodeImageUrls(
  node: MdxNode,
  definitions: Map<string, string>
): string[] {
  if (node.type === "image" && typeof node.url === "string") {
    return [node.url]
  }

  if (
    node.type === "imageReference" &&
    typeof node.identifier === "string"
  ) {
    const resolved = definitions.get(node.identifier.trim().toLowerCase())
    return resolved ? [resolved] : []
  }

  if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
    const own = inspectJsxImgSrc(node).urls
    const nested = collectAllNestedEstreeImgInfo(node).urls
    return nested.length > 0 ? [...own, ...nested] : own
  }

  if (
    node.type === "mdxjsEsm" ||
    node.type === "mdxFlowExpression" ||
    node.type === "mdxTextExpression"
  ) {
    return collectAllNestedEstreeImgInfo(node).urls
  }

  if (node.type === "html" && typeof node.value === "string") {
    const urls: string[] = []
    HTML_IMG_SRC_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = HTML_IMG_SRC_RE.exec(node.value)) !== null) {
      const src = (
        match[1] ??
        match[2] ??
        match[3] ??
        match[4] ??
        match[5] ??
        match[6] ??
        ""
      ).trim()
      if (src) {
        urls.push(src)
      }
    }
    return urls
  }

  return []
}

function visitAllNodes(
  tree: MdxNode,
  visitor: (
    node: MdxNode,
    parent: MdxNode | undefined,
    ancestors: MdxNode[]
  ) => void
) {
  const walk = (
    node: MdxNode,
    parent: MdxNode | undefined,
    ancestors: MdxNode[]
  ) => {
    visitor(node, parent, ancestors)
    if (Array.isArray(node.children)) {
      const nextAncestors = [...ancestors, node]
      for (const child of node.children) {
        walk(child, node, nextAncestors)
      }
    }
  }
  walk(tree, undefined, [])
}

function getOffsets(node: MdxNode): { start: number; end: number } {
  const start = node.position?.start.offset
  const end = node.position?.end.offset

  if (start === undefined || end === undefined || start > end) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  return { start, end }
}

function lineBreakLength(source: string, offset: number): number {
  if (source.slice(offset, offset + 2) === "\r\n") {
    return 2
  }

  return source[offset] === "\n" ? 1 : 0
}

function precedingLineBreakLength(source: string, offset: number): number {
  if (source.slice(offset - 2, offset) === "\r\n") {
    return 2
  }

  return source[offset - 1] === "\n" ? 1 : 0
}

function getStandaloneParagraphRange(
  source: string,
  paragraph: MdxNode,
  ancestors: MdxNode[]
): { start: number; end: number } {
  const { start: paragraphStart, end: paragraphEnd } = getOffsets(paragraph)
  const lineStart = source.lastIndexOf("\n", paragraphStart - 1) + 1
  const leadingText = source.slice(lineStart, paragraphStart)
  const insideContainer = ancestors.some(
    (ancestor) =>
      ancestor.type === "blockquote" || ancestor.type === "listItem"
  )

  if (insideContainer || !/^[\t ]*$/.test(leadingText)) {
    return { start: paragraphStart, end: paragraphEnd }
  }

  let start = lineStart
  let end = paragraphEnd
  const firstBreakLength = lineBreakLength(source, end)

  if (firstBreakLength > 0) {
    end += firstBreakLength
    const secondBreakLength = lineBreakLength(source, end)

    if (secondBreakLength > 0) {
      end += secondBreakLength
    }
  }

  if (source.slice(end).trim() === "") {
    const previousBreakLength = precedingLineBreakLength(source, start)
    const breakBeforePreviousLength = precedingLineBreakLength(
      source,
      start - previousBreakLength
    )

    if (previousBreakLength > 0 && breakBeforePreviousLength > 0) {
      start -= previousBreakLength
    }
  }

  return { start, end }
}

function matchesTargetUrl(candidateUrl: string, targetCanonical: string): boolean {
  return canonicalizeReferenceUrl(candidateUrl) === targetCanonical
}

function isRemovableTargetNode(
  node: MdxNode,
  definitions: Map<string, string>,
  targetCanonical: string
): boolean {
  if (node.type === "image" && typeof node.url === "string") {
    return matchesTargetUrl(node.url, targetCanonical)
  }

  if (
    node.type === "imageReference" &&
    typeof node.identifier === "string"
  ) {
    const resolved = definitions.get(node.identifier.trim().toLowerCase())
    return resolved ? matchesTargetUrl(resolved, targetCanonical) : false
  }

  if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
    const info = inspectJsxImgSrc(node)
    return (
      info.removableUrl !== null &&
      matchesTargetUrl(info.removableUrl, targetCanonical)
    )
  }

  return false
}

export function extractImageReferencesDetailed(source: string): {
  references: MediaReference[]
  hasDynamicImgSrc: boolean
} {
  const tree = parseMdx(source)
  const definitions = collectDefinitions(tree)
  const references = new Map<string, MediaReference>()
  let hasDynamicImgSrc = false

  visitAllNodes(tree, (node) => {
    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      if (inspectJsxImgSrc(node).hasUncertainSrc) {
        hasDynamicImgSrc = true
      }
      if (collectAllNestedEstreeImgInfo(node).hasUncertainSrc) {
        hasDynamicImgSrc = true
      }
    } else if (
      node.type === "mdxjsEsm" ||
      node.type === "mdxFlowExpression" ||
      node.type === "mdxTextExpression"
    ) {
      if (collectAllNestedEstreeImgInfo(node).hasUncertainSrc) {
        hasDynamicImgSrc = true
      }
    }

    const urls = getNodeImageUrls(node, definitions)
    for (const url of urls) {
      const reference = references.get(url)
      if (reference) {
        reference.count += 1
      } else {
        references.set(url, { url, count: 1 })
      }
    }
  })

  return {
    references: [...references.values()],
    hasDynamicImgSrc,
  }
}

export function extractImageReferences(source: string): MediaReference[] {
  return extractImageReferencesDetailed(source).references
}

export function countImageReference(source: string, publicUrl: string): number {
  const targetCanonical = canonicalizeReferenceUrl(publicUrl)

  return extractImageReferences(source).reduce(
    (count, reference) =>
      matchesTargetUrl(reference.url, targetCanonical)
        ? count + reference.count
        : count,
    0
  )
}

export function hasMissingImageAlt(source: string): boolean {
  let tree: MdxNode

  try {
    tree = parseMdx(source)
  } catch {
    return false
  }

  let missingAlt = false

  visit(tree as never, "image", ((node: unknown) => {
    const imageNode = node as MdxNode
    if (typeof imageNode.alt !== "string" || !imageNode.alt.trim()) {
      missingAlt = true
    }
  }) as never)

  return missingAlt
}

export function removeImageReferences(
  source: string,
  publicUrl: string
): { source: string; removed: number } {
  const targetCanonical = canonicalizeReferenceUrl(publicUrl)
  let tree: MdxNode

  try {
    tree = parseMdx(source)
  } catch {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  const definitions = collectDefinitions(tree)
  const ranges: Array<{ start: number; end: number }> = []
  let removed = 0
  let hasUnremovableTargetMatch = false

  visitAllNodes(tree, (node, parentNode, ancestors) => {
    // Detect unremovable references to targetCanonical in JSX attributes,
    // conditional/spread expressions, or MDX ESM exports and refuse unsafe removal.
    const nested = collectAllNestedEstreeImgInfo(node)
    if (nested.urls.some((u) => matchesTargetUrl(u, targetCanonical))) {
      hasUnremovableTargetMatch = true
      return
    }

    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      const info = inspectJsxImgSrc(node)
      const mentionsTarget = info.urls.some((u) =>
        matchesTargetUrl(u, targetCanonical)
      )
      if (mentionsTarget && info.removableUrl === null) {
        hasUnremovableTargetMatch = true
        return
      }
    }

    if (!isRemovableTargetNode(node, definitions, targetCanonical)) {
      return
    }

    removed += 1

    if (
      parentNode &&
      parentNode.type === "paragraph" &&
      parentNode.children &&
      parentNode.children.length > 0 &&
      parentNode.children.every((child) =>
        isRemovableTargetNode(child, definitions, targetCanonical)
      )
    ) {
      ranges.push(
        getStandaloneParagraphRange(source, parentNode, ancestors.slice(0, -1))
      )
      return
    }

    if (node.type === "mdxJsxFlowElement") {
      ranges.push(getStandaloneParagraphRange(source, node, ancestors))
      return
    }

    ranges.push(getOffsets(node))
  })

  if (hasUnremovableTargetMatch) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  const uniqueRanges = [
    ...new Map(
      ranges.map((range) => [`${range.start}:${range.end}`, range])
    ).values(),
  ].sort((left, right) => right.start - left.start)

  let rewrittenSource = source

  for (const range of uniqueRanges) {
    rewrittenSource =
      rewrittenSource.slice(0, range.start) + rewrittenSource.slice(range.end)
  }

  if (removed > 0) {
    try {
      const reparsed = parseMdx(rewrittenSource)
      const remainingDefs = collectDefinitions(reparsed)
      let remainingMatches = 0
      visitAllNodes(reparsed, (node) => {
        const urls = getNodeImageUrls(node, remainingDefs)
        if (urls.some((u) => matchesTargetUrl(u, targetCanonical))) {
          remainingMatches += 1
        }
      })
      if (remainingMatches > 0) {
        throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
      }
    } catch {
      throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
    }
  }

  return { source: rewrittenSource, removed }
}

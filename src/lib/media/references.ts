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
  expression?: EstreeNode
  expressions?: EstreeNode[]
  argument?: EstreeNode
  quasis?: Array<{ value?: { cooked?: string | null; raw?: string } }>
  properties?: EstreeNode[]
  key?: EstreeNode
  name?: string
  computed?: boolean
  body?: EstreeNode[]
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
}

// Match real `src=` attribute ONLY when preceded by whitespace or end of a
// quoted attribute value — NEVER after `-` (e.g. `data-src=...`) or identifier chars!
// Supports quoted HTML attributes, unquoted attributes, and static JSX string/template
// literal expressions (`src={"..."}`, `src={'...'}`, `src={`...`}`).
const HTML_IMG_SRC_RE =
  /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)'|([^\s"'=<>`{}]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[(?:\\[\s\S]|[^\[\]\\])+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const URL_BACKSLASH_ESCAPE_RE = /\\([:/._~?#&=+%@-])/g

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

function parseContainerPrefix(line: string): {
  quoteDepth: number
  afterQuotes: string
  afterContainers: string
  hasListMarker: boolean
  listContentIndent: number
} {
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
    listContentIndent += listMatch[1]!.length
    inner = inner.slice(listMatch[1]!.length)
  }

  return {
    quoteDepth,
    afterQuotes,
    afterContainers: inner,
    hasListMarker,
    listContentIndent,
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
  if (/^[ \t]*<\/?[A-Za-z]/.test(afterQuotes)) return true
  return false
}

function findHtmlOrJsxTagEnd(text: string, start: number): number {
  let i = start + 1
  let quote: '"' | "'" | "`" | null = null
  let braceDepth = 0
  while (i < text.length) {
    const ch = text[i]!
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

function stripInlineCodeSpansFromSegment(segment: string): string {
  if (!segment.includes("`")) {
    return segment
  }
  let out = ""
  let i = 0
  while (i < segment.length) {
    // Preserve backticks inside HTML/JSX tag attributes & expressions (e.g.
    // `<img data-a="`" src="..." data-b="`" />` or `<img src={`https://...`} />`).
    if (
      segment[i] === "<" &&
      /^<\/?[A-Za-z]/.test(segment.slice(i, i + 3))
    ) {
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
    // CommonMark §6.1: an odd number of backslashes before a backtick escapes
    // the backtick as literal text — never treat it as an inline code opener.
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
 * Handles top-level fences, JSX-adjacent fences (`<div>\n~~~js`), list fences
 * (`- ~~~js`, `1. ~~~js`, `> - ~~~js`), blockquoted fences (`> ~~~md`), longer
 * closing fences, escaped backticks (`\``), and block-boundary inline-code
 * segmentation so unmatched backticks in separate list items or JSX blocks can
 * never pair across blocks and erase real images.
 */
export function stripExcludedCodeRanges(source: string): string {
  const lines = source.split(/\r?\n/)
  const outLines: string[] = []
  let openFence: {
    char: "`" | "~"
    length: number
    quoteDepth: number
    listFence: boolean
    listMinIndent: number
  } | null = null

  for (const line of lines) {
    const parsed = parseContainerPrefix(line)

    if (openFence) {
      if (parsed.quoteDepth < openFence.quoteDepth) {
        openFence = null
      } else {
        const inner = stripQuoteLevels(line, openFence.quoteDepth)
        const isBlankInner = /^[ \t]*$/.test(inner)
        const innerIndent = countLeadingSpaces(inner)

        // A non-blank line indented LESS than the list item's content column
        // exits the list item and closes any unclosed fence opened inside it.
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

    const fenceTarget = parsed.hasListMarker
      ? parsed.afterContainers
      : parsed.afterQuotes
    const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(fenceTarget)
    if (openMatch) {
      const marker = openMatch[1]!
      const info = openMatch[2]!
      const char = marker[0] as "`" | "~"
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

  // Group non-fence lines into safe inline segments that NEVER cross blank lines,
  // list item boundaries, headings, blockquote depth changes, or standalone JSX tags.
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

/**
 * Balanced-bracket scanner for Markdown inline images (`![alt](url)`), supporting
 * arbitrary nested bracket depth (`![a [b [c]]](url)`), escaped `\]`, multi-line
 * destinations, and angle-bracket destinations (`<https://...>`).
 */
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

    // Walk balanced `[...]` alt text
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

    // Skip whitespace/newlines after `(`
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

/**
 * Fallback scanner used ONLY when full MDX parsing fails (e.g., non-self-closing
 * HTML `<img src="...">` tags or unclosed HTML blocks like `<div>\n![draft](url)`).
 */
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

    // All real fenced code blocks were already removed in `nonCodeSource`, so any
    // remaining `code` node is an indented block (which MDX treats as normal
    // content, not code).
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

  // Container-aware cross-node multi-line fallback: strip leading blockquote `>`
  // prefixes so multi-line Markdown images, JSX `<img>` tags, and link definitions
  // inside blockquotes match cleanly without touching fenced code or inline code.
  const unquotedNonCode = nonCodeSource.replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
  const decodedUnquoted = decodeHtmlCharacterReferences(unquotedNonCode)
  const crossNodeSources =
    decodedUnquoted !== unquotedNonCode
      ? [unquotedNonCode, decodedUnquoted]
      : [unquotedNonCode]

  for (const candidateSource of crossNodeSources) {
    HTML_IMG_SRC_RE.lastIndex = 0
    let match: RegExpExecArray | null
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
      if (src && !references.has(src)) {
        recordUrl(src)
      }
    }

    for (const rawUrl of scanMarkdownImages(candidateSource)) {
      const url = decodeHtmlCharacterReferences(rawUrl).trim()
      if (url && !references.has(url)) {
        recordUrl(url)
      }
    }

    if (candidateSource.includes("![")) {
      MULTILINE_MD_DEF_RE.lastIndex = 0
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

function evaluateStaticEstreeString(expr: EstreeNode | undefined): string | null {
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

function getPropertyKeyName(prop: EstreeNode): string | null {
  if (prop.computed) return null
  if (prop.key?.type === "Identifier" && typeof prop.key.name === "string") {
    return prop.key.name
  }
  if (prop.key?.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value
  }
  return null
}

type JsxImgSrcResult =
  | { kind: "none" }
  | { kind: "static"; url: string }
  | { kind: "dynamic" }

function inspectObjectSpreadForSrc(
  objExpr: EstreeNode,
  current: JsxImgSrcResult
): JsxImgSrcResult {
  let resolved = current
  for (const prop of objExpr.properties ?? []) {
    if (prop.type === "SpreadElement") {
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
    if (prop.type === "Property" && getPropertyKeyName(prop) === "src") {
      const staticVal = evaluateStaticEstreeString(
        prop.value as EstreeNode | undefined
      )
      if (staticVal !== null) {
        const trimmed = staticVal.trim()
        if (trimmed) {
          resolved = { kind: "static", url: trimmed }
        }
      } else {
        resolved = { kind: "dynamic" }
      }
    }
  }
  return resolved
}

function inspectJsxImgSrc(node: MdxNode): JsxImgSrcResult {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    typeof node.name !== "string" ||
    node.name.toLowerCase() !== "img" ||
    !Array.isArray(node.attributes)
  ) {
    return { kind: "none" }
  }

  let resolved: JsxImgSrcResult = { kind: "none" }

  for (const attr of node.attributes) {
    if (attr.type === "mdxJsxAttribute" && attr.name === "src") {
      if (typeof attr.value === "string") {
        const trimmed = attr.value.trim()
        if (trimmed) {
          resolved = { kind: "static", url: trimmed }
        }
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
          if (trimmed) {
            resolved = { kind: "static", url: trimmed }
          }
        } else {
          resolved = { kind: "dynamic" }
        }
      }
      continue
    }

    if (attr.type === "mdxJsxExpressionAttribute") {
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

function getJsxImgSrc(node: MdxNode): string | null {
  const result = inspectJsxImgSrc(node)
  return result.kind === "static" ? result.url : null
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

  const jsxSrc = getJsxImgSrc(node)
  if (jsxSrc) {
    return [jsxSrc]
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

  // Inside a blockquote (`> `) or list item (`- ` / `1. `), NEVER strip trailing
  // line breaks — otherwise the following block (e.g. `<div>` or a fence) gets
  // pulled onto the empty `> ` or `- ` prefix and breaks MDX syntax!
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

  const jsxSrc = getJsxImgSrc(node)
  if (jsxSrc) {
    return matchesTargetUrl(jsxSrc, targetCanonical)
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
    const jsxResult = inspectJsxImgSrc(node)
    if (jsxResult.kind === "dynamic") {
      hasDynamicImgSrc = true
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

  visitAllNodes(tree, (node, parentNode, ancestors) => {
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

  // Always verify the rewritten MDX still parses cleanly and has no remaining
  // reference to the target URL before accepting the rewrite.
  if (removed > 0) {
    try {
      const reparsed = parseMdx(rewrittenSource)
      const remainingDefs = collectDefinitions(reparsed)
      let remainingMatches = 0
      visitAllNodes(reparsed, (node) => {
        if (isRemovableTargetNode(node, remainingDefs, targetCanonical)) {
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

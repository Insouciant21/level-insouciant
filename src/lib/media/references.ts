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

type MdxJsxAttribute = {
  type: string
  name?: string
  value?: unknown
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

const HTML_IMG_SRC_RE =
  /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_IMAGE_RE =
  /!\[(?:\\[\s\S]|\[(?:\\[\s\S]|[^\[\]])*\]|[^\[\]\\])*\]\(\s*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[[^\]]+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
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
 * common named entities such as `&colon;`, `&sol;`, `&amp;`) plus CommonMark
 * ASCII punctuation backslash escapes so fallback scanning and delete-side
 * incomplete-draft checks recognize the same URLs as the MDX parser.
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

function parseBlockquotePrefix(line: string): {
  quoteDepth: number
  rest: string
} {
  let quoteDepth = 0
  let rest = line
  while (true) {
    const match = /^[ \t]*>[ \t]?/.exec(rest)
    if (!match) break
    quoteDepth += 1
    rest = rest.slice(match[0].length)
  }
  return { quoteDepth, rest }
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

function stripInlineCodeSpansFromParagraph(paragraph: string): string {
  if (!paragraph.includes("`")) {
    return paragraph
  }
  let out = ""
  let i = 0
  while (i < paragraph.length) {
    if (paragraph[i] !== "`") {
      out += paragraph[i]
      i += 1
      continue
    }
    let ticks = 0
    while (i + ticks < paragraph.length && paragraph[i + ticks] === "`") {
      ticks += 1
    }
    let j = i + ticks
    let found = -1
    while (j < paragraph.length) {
      if (paragraph[j] !== "`") {
        j += 1
        continue
      }
      let closeTicks = 0
      while (j + closeTicks < paragraph.length && paragraph[j + closeTicks] === "`") {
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
      out += paragraph.slice(i, i + ticks)
      i += ticks
    }
  }
  return out
}

/**
 * Line-oriented MDX fence + inline-code stripper.
 * Unlike CommonMark (where `<div>\n~~~js` swallows the opening fence into an
 * HTML block and misreads the closing `~~~` as an unclosed opening fence!),
 * MDX respects fenced code boundaries inside JSX blocks and disables 4-space
 * indented code blocks. Strips real fenced code blocks (including blockquoted
 * fences and longer closing fences) and inline code spans while preserving all
 * raw HTML, JSX, and 4-space-indented content.
 */
export function stripExcludedCodeRanges(source: string): string {
  const lines = source.split(/\r?\n/)
  const outLines: string[] = []
  let openFence: {
    char: "`" | "~"
    length: number
    quoteDepth: number
  } | null = null

  for (const line of lines) {
    const { quoteDepth, rest } = parseBlockquotePrefix(line)

    if (openFence) {
      if (quoteDepth < openFence.quoteDepth) {
        openFence = null
      } else {
        const inner = stripQuoteLevels(line, openFence.quoteDepth)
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

    const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(rest)
    if (openMatch) {
      const marker = openMatch[1]!
      const info = openMatch[2]!
      const char = marker[0] as "`" | "~"
      if (char === "~" || !info.includes("`")) {
        openFence = { char, length: marker.length, quoteDepth }
        outLines.push("")
        continue
      }
    }

    outLines.push(line)
  }

  // Strip inline code spans per paragraph (never crossing blank lines).
  return outLines
    .join("\n")
    .split(/\n{2,}/)
    .map(stripInlineCodeSpansFromParagraph)
    .join("\n\n")
}

/**
 * Fallback scanner used ONLY when full MDX parsing fails (e.g., non-self-closing
 * HTML `<img src="...">` tags or unclosed HTML blocks like `<div>\n![draft](url)`).
 * Strips real MDX fenced code blocks and inline code spans first so CommonMark
 * HTML-block rules can never confuse fence boundaries, then runs CommonMark + GFM
 * plus container-aware multi-line scanning (handling blockquote continuations,
 * escaped brackets, quoted `>` in `<img>`, and HTML/MDX character references).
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
              imgMatch[1] ?? imgMatch[2] ?? imgMatch[3] ?? ""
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

  // Cross-node reference definitions: e.g. `<div>\n![photo][p]\n\n[p]: https://...`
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
  // inside blockquotes (`> ![a](\n> https://...\n> )`) match cleanly without
  // touching fenced code blocks or inline code spans.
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
        match[1] ?? match[2] ?? match[3] ?? ""
      ).trim()
      if (src && !references.has(src)) {
        recordUrl(src)
      }
    }

    MULTILINE_MD_IMAGE_RE.lastIndex = 0
    while ((match = MULTILINE_MD_IMAGE_RE.exec(candidateSource)) !== null) {
      const url = decodeHtmlCharacterReferences(
        match[1] ?? match[2] ?? ""
      ).trim()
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

function getJsxImgSrc(node: MdxNode): string | null {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    typeof node.name !== "string" ||
    node.name.toLowerCase() !== "img" ||
    !Array.isArray(node.attributes)
  ) {
    return null
  }

  for (const attr of node.attributes) {
    if (
      attr.type === "mdxJsxAttribute" &&
      attr.name === "src" &&
      typeof attr.value === "string" &&
      attr.value.trim()
    ) {
      return attr.value.trim()
    }
  }

  return null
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
      const src = (match[1] ?? match[2] ?? match[3] ?? "").trim()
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
  visitor: (node: MdxNode, parent: MdxNode | undefined) => void
) {
  visit(tree as never, ((
    node: unknown,
    _index: number | undefined,
    parent: unknown
  ) => {
    visitor(node as MdxNode, parent as MdxNode | undefined)
  }) as never)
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
  paragraph: MdxNode
): { start: number; end: number } {
  const { start: paragraphStart, end: paragraphEnd } = getOffsets(paragraph)
  const lineStart = source.lastIndexOf("\n", paragraphStart - 1) + 1
  const leadingText = source.slice(lineStart, paragraphStart)
  let start = /^[\t ]*$/.test(leadingText) ? lineStart : paragraphStart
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

export function extractImageReferences(source: string): MediaReference[] {
  const tree = parseMdx(source)
  const definitions = collectDefinitions(tree)
  const references = new Map<string, MediaReference>()

  visitAllNodes(tree, (node) => {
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

  return [...references.values()]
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

  visitAllNodes(tree, (node, parentNode) => {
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
      ranges.push(getStandaloneParagraphRange(source, parentNode))
      return
    }

    if (node.type === "mdxJsxFlowElement") {
      ranges.push(getStandaloneParagraphRange(source, node))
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

  return { source: rewrittenSource, removed }
}

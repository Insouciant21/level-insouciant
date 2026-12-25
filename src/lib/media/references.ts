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
  /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_IMAGE_RE =
  /!\[(?:\[[^\]]*\]|[^\[\]])*\]\(\s*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[[^\]]+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const MARKDOWN_PUNCT_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g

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
  return decodedRefs.replace(MARKDOWN_PUNCT_ESCAPE_RE, "$1")
}

const commonMarkFallbackParser = unified().use(remarkParse).use(remarkGfm)

function isFencedCodeNode(source: string, node: MdxNode): boolean {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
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

function stripExcludedCodeRangesFromTree(source: string, tree: MdxNode): string {
  const ranges: Array<{ start: number; end: number }> = []
  visitAllNodes(tree, (node) => {
    const isExcluded =
      node.type === "inlineCode" ||
      (node.type === "code" && isFencedCodeNode(source, node))
    if (!isExcluded) return
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start !== undefined && end !== undefined && start < end) {
      ranges.push({ start, end })
    }
  })
  if (ranges.length === 0) {
    return source
  }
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

/**
 * Removes real code regions (fenced code blocks including blockquoted fences and
 * inline code spans) while keeping raw HTML and 4-space-indented content (which
 * are NOT code blocks in MDX). Shared between fallback reference extraction and
 * delete-side incomplete-draft checks so fenced examples never block deletion.
 */
export function stripExcludedCodeRanges(source: string): string {
  const tree = commonMarkFallbackParser.parse(source) as MdxNode
  return stripExcludedCodeRangesFromTree(source, tree)
}

/**
 * Fallback scanner used ONLY when full MDX parsing fails (e.g., non-self-closing
 * HTML `<img src="...">` tags or unclosed HTML blocks like `<div>\n![draft](url)`).
 * Uses CommonMark + GFM (`remark-parse`, without `remark-mdx`) so fenced/blockquote
 * code blocks and inline code spans stay ignored, while raw HTML blocks and
 * 4-space-indented blocks (which are NOT code blocks in MDX) are scanned for all
 * HTTP(S) URLs (including HTML/MDX character-reference-encoded URLs) so managed
 * image URLs still acquire `FOR SHARE` and stay symmetric with the delete-side
 * incomplete-draft guard.
 */
export function extractFallbackImageReferences(source: string): MediaReference[] {
  const tree = commonMarkFallbackParser.parse(source) as MdxNode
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

    // CommonMark treats `<div>\n...` as a raw HTML block and 4-space-indented
    // lines after a blank line as an indented code block, whereas MDX disables
    // indented code blocks completely. Scan raw HTML nodes and non-fenced
    // indented code nodes (both raw and character-reference-decoded) for
    // `<img src=...>`, angle-bracket URLs, and raw HTTP(S) URLs without
    // double-counting URLs already captured above.
    const isIndentedCodeNode =
      node.type === "code" && !isFencedCodeNode(source, node)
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
  // leaves `![photo][p]` inside the `html` node while `[p]: URL` is parsed as a
  // top-level `definition` node without an `imageReference`. Include any uncounted
  // definition URLs when a raw HTML block contains a Markdown image marker (`![`).
  if (hasHtmlImageMarker && definitions.size > 0) {
    for (const defUrl of definitions.values()) {
      const trimmed = decodeHtmlCharacterReferences(defUrl).trim()
      if (trimmed && !references.has(trimmed)) {
        recordUrl(trimmed)
      }
    }
  }

  // Cross-node multi-line fallback on the code-stripped source: CommonMark can
  // split a 4-space-indented `![a](\n` or `<img\n` from a 2-space-indented URL
  // line across two separate AST nodes. Scan non-code source (raw + decoded) for
  // multi-line `<img>`, multi-line Markdown images, and multi-line definitions
  // without touching fenced code blocks or inline code spans.
  const nonCodeSource = stripExcludedCodeRangesFromTree(source, tree)
  const decodedNonCode = decodeHtmlCharacterReferences(nonCodeSource)
  const crossNodeSources =
    decodedNonCode !== nonCodeSource
      ? [nonCodeSource, decodedNonCode]
      : [nonCodeSource]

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

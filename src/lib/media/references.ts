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
const INLINE_CODE_SPAN_RE = /(`+)[\s\S]*?\1/g
const FALLBACK_MD_IMAGE_RE =
  /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
const FALLBACK_DEF_RE =
  /^[ ]{0,3}\[([^\]]+)\]:[ \t]*<?([^>\s]+)>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/gm
const FALLBACK_REF_IMAGE_RE = /!\[([^\]]*)\](?:\[([^\]]*)\])?(?!\()/g

function stripFencedCodeBlocks(source: string): string {
  const lines = source.split(/\r?\n/)
  const kept: string[] = []
  let fenceChar: "`" | "~" | null = null
  let fenceLen = 0

  for (const line of lines) {
    if (fenceChar === null) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (openMatch) {
        const marker = openMatch[1]!
        const info = openMatch[2] ?? ""
        if (marker[0] === "~" || !info.includes("`")) {
          fenceChar = marker[0] as "`" | "~"
          fenceLen = marker.length
          continue
        }
      }
      kept.push(line)
    } else {
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (
        closeMatch &&
        closeMatch[1]![0] === fenceChar &&
        closeMatch[1]!.length >= fenceLen
      ) {
        fenceChar = null
        fenceLen = 0
      }
    }
  }

  return kept.join("\n")
}

function normalizeRefIdentifier(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase()
}

/**
 * Fallback scanner used ONLY when full MDX parsing fails (e.g., non-self-closing
 * HTML `<img src="...">` tags or unfinished draft syntax). Strips CommonMark fenced
 * code blocks (handling closing fences >= opening length) and inline code spans
 * before extracting HTML `<img>`, inline Markdown images, and reference-style images.
 */
export function extractFallbackImageReferences(source: string): MediaReference[] {
  const withoutFences = stripFencedCodeBlocks(source)
  const definitions = new Map<string, string>()

  FALLBACK_DEF_RE.lastIndex = 0
  let defMatch: RegExpExecArray | null
  while ((defMatch = FALLBACK_DEF_RE.exec(withoutFences)) !== null) {
    const id = normalizeRefIdentifier(defMatch[1] ?? "")
    const url = (defMatch[2] ?? "").trim()
    if (id && url && !definitions.has(id)) {
      definitions.set(id, url)
    }
  }

  const withoutCode = withoutFences.replace(INLINE_CODE_SPAN_RE, "")
  const references = new Map<string, MediaReference>()
  const recordUrl = (rawUrl: string) => {
    const trimmed = rawUrl.trim()
    if (!trimmed) return
    const existing = references.get(trimmed)
    if (existing) {
      existing.count += 1
    } else {
      references.set(trimmed, { url: trimmed, count: 1 })
    }
  }

  HTML_IMG_SRC_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HTML_IMG_SRC_RE.exec(withoutCode)) !== null) {
    recordUrl(match[1] ?? match[2] ?? match[3] ?? "")
  }

  FALLBACK_MD_IMAGE_RE.lastIndex = 0
  while ((match = FALLBACK_MD_IMAGE_RE.exec(withoutCode)) !== null) {
    recordUrl(match[1] ?? "")
  }

  if (definitions.size > 0) {
    FALLBACK_REF_IMAGE_RE.lastIndex = 0
    while ((match = FALLBACK_REF_IMAGE_RE.exec(withoutCode)) !== null) {
      const alt = match[1] ?? ""
      const label = match[2]
      const refId = normalizeRefIdentifier(
        label !== undefined && label.trim() !== "" ? label : alt
      )
      const resolved = refId ? definitions.get(refId) : undefined
      if (resolved) {
        recordUrl(resolved)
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

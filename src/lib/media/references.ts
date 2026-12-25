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
  /<(?:img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi
const HTML_IMG_SRCSET_RE =
  /<(?:img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])srcset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi

const commonMarkFallbackParser = unified().use(remarkParse).use(remarkGfm)

export function mayContainImageSyntax(content: string): boolean {
  return (
    content.includes("![") ||
    /<(?:img|MdxBodyImage|source)\b/i.test(content)
  )
}

/**
 * Parses standard HTML `srcset` candidate URLs (comma-separated entries with
 * optional width/density descriptors).
 */
export function parseSrcSetUrls(srcSet: string): string[] {
  const urls: string[] = []
  let i = 0
  const len = srcSet.length
  const isWs = (ch: string) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"

  while (i < len) {
    while (i < len && (isWs(srcSet[i]!) || srcSet[i] === ",")) i += 1
    if (i >= len) break

    const start = i
    while (i < len && !isWs(srcSet[i]!)) i += 1
    let rawUrl = srcSet.slice(start, i)

    if (rawUrl.endsWith(",")) {
      rawUrl = rawUrl.replace(/,+$/, "")
      if (rawUrl) urls.push(rawUrl)
      continue
    }
    if (rawUrl) urls.push(rawUrl)

    let parenDepth = 0
    while (i < len) {
      const ch = srcSet[i]!
      if (ch === "(") parenDepth += 1
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1
      else if (ch === "," && parenDepth === 0) {
        i += 1
        break
      }
      i += 1
    }
  }

  return urls
}

export function normalizeReferenceUrl(url: string): string {
  const trimmed = url.trim()
  if (trimmed.endsWith("://")) {
    return trimmed
  }
  return trimmed.replace(/([^:])\/+$/, "$1")
}

/**
 * Canonicalizes a media reference URL for storage, lookup, and comparison:
 * trims whitespace, strips query/hash/trailing slash, and normalizes HTTP(S)
 * scheme/host casing, default ports, and dot segments while preserving path case.
 */
export function canonicalizeReferenceUrl(url: string): string {
  const normalized = normalizeReferenceUrl(url)
  if (!normalized || normalized.endsWith("://")) {
    return normalized
  }

  if (/^https?:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const pathname = normalized.includes(" ")
          ? parsed.pathname.replace(/%20/g, " ")
          : parsed.pathname
        return normalizeReferenceUrl(
          `${parsed.origin.toLowerCase()}${pathname}`
        )
      }
    } catch {
      // Fall through to string-based canonicalization for malformed URLs.
    }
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

function inspectLiteralJsxImageNode(node: MdxNode): {
  urls: string[]
  removableUrl: string | null
  hasDynamicOrSpread: boolean
} {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    typeof node.name !== "string" ||
    !Array.isArray(node.attributes)
  ) {
    return { urls: [], removableUrl: null, hasDynamicOrSpread: false }
  }

  const isImg = node.name === "img" || node.name === "MdxBodyImage"
  const isSource = node.name === "source"
  if (!isImg && !isSource) {
    return { urls: [], removableUrl: null, hasDynamicOrSpread: false }
  }

  const urls: string[] = []
  let hasDynamicOrSpread = false

  for (const attr of node.attributes) {
    if (attr.type === "mdxJsxExpressionAttribute") {
      hasDynamicOrSpread = true
      continue
    }
    if (attr.type !== "mdxJsxAttribute" || typeof attr.name !== "string") {
      continue
    }
    const lower = attr.name.toLowerCase()
    if (lower !== "src" && lower !== "srcset") continue

    if (typeof attr.value !== "string") {
      hasDynamicOrSpread = true
      continue
    }

    const trimmed = attr.value.trim()
    if (!trimmed) continue
    if (lower === "src") {
      urls.push(trimmed)
    } else {
      urls.push(...parseSrcSetUrls(trimmed))
    }
  }

  const uniqueUrls = [...new Set(urls)]
  const hasChildren = Array.isArray(node.children) && node.children.length > 0
  const distinctCanonicals = [
    ...new Set(uniqueUrls.map((u) => canonicalizeReferenceUrl(u))),
  ]

  const removableUrl =
    isImg &&
    !hasChildren &&
    !hasDynamicOrSpread &&
    distinctCanonicals.length === 1 &&
    uniqueUrls.length > 0
      ? uniqueUrls[0]!
      : null

  return { urls: uniqueUrls, removableUrl, hasDynamicOrSpread }
}

function extractRawHtmlImageUrls(html: string): string[] {
  const urls: string[] = []
  HTML_IMG_SRC_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HTML_IMG_SRC_RE.exec(html)) !== null) {
    const src = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (src) urls.push(src)
  }
  HTML_IMG_SRCSET_RE.lastIndex = 0
  while ((match = HTML_IMG_SRCSET_RE.exec(html)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (raw) urls.push(...parseSrcSetUrls(raw))
  }
  return urls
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
    return inspectLiteralJsxImageNode(node).urls
  }

  if (node.type === "html" && typeof node.value === "string") {
    return extractRawHtmlImageUrls(node.value)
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

/**
 * Simple CommonMark + GFM fallback scanner used ONLY when full MDX parsing
 * fails (e.g. non-self-closing HTML `<img src="...">` or broken draft syntax).
 * Preserves existing references and marks the article `mediaReferencesIncomplete`
 * so permanent deletion conservatively blocks until the draft is fixed.
 */
export function extractFallbackImageReferences(
  source: string
): MediaReference[] {
  const tree = commonMarkFallbackParser.parse(source) as MdxNode
  const definitions = collectDefinitions(tree)
  const references = new Map<string, MediaReference>()

  visitAllNodes(tree, (node) => {
    for (const url of getNodeImageUrls(node, definitions)) {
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

export function extractImageReferences(source: string): MediaReference[] {
  const tree = parseMdx(source)
  const definitions = collectDefinitions(tree)
  const references = new Map<string, MediaReference>()

  visitAllNodes(tree, (node) => {
    for (const url of getNodeImageUrls(node, definitions)) {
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

function matchesTargetUrl(
  candidateUrl: string,
  targetCanonical: string
): boolean {
  return canonicalizeReferenceUrl(candidateUrl) === targetCanonical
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

function getOffsets(node: MdxNode): { start: number; end: number } {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (start === undefined || end === undefined || start > end) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }
  return { start, end }
}

function lineBreakLength(source: string, offset: number): number {
  if (source.slice(offset, offset + 2) === "\r\n") return 2
  return source[offset] === "\n" ? 1 : 0
}

function precedingLineBreakLength(source: string, offset: number): number {
  if (source.slice(offset - 2, offset) === "\r\n") return 2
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
  const prevBreak = precedingLineBreakLength(source, start)
  const hasPrecedingBlankLine =
    start === 0 ||
    (prevBreak > 0 && precedingLineBreakLength(source, start - prevBreak) > 0)
  const firstBreakLength = lineBreakLength(source, end)
  if (firstBreakLength > 0) {
    end += firstBreakLength
    if (hasPrecedingBlankLine) {
      const secondBreakLength = lineBreakLength(source, end)
      if (secondBreakLength > 0) {
        end += secondBreakLength
      }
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

function pictureAncestorHasOtherSources(
  ancestors: MdxNode[],
  targetCanonical: string
): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i]!
    if (
      (ancestor.type === "mdxJsxFlowElement" ||
        ancestor.type === "mdxJsxTextElement") &&
      ancestor.name === "picture"
    ) {
      let hasOther = false
      visitAllNodes(ancestor, (desc) => {
        if (hasOther) return
        if (
          (desc.type === "mdxJsxFlowElement" ||
            desc.type === "mdxJsxTextElement") &&
          desc.name === "source"
        ) {
          const info = inspectLiteralJsxImageNode(desc)
          if (
            info.hasDynamicOrSpread ||
            info.urls.some((u) => !matchesTargetUrl(u, targetCanonical))
          ) {
            hasOther = true
          }
        }
      })
      if (hasOther) return true
    }
  }
  return false
}

function isRemovableTargetNode(
  node: MdxNode,
  definitions: Map<string, string>,
  ancestors: MdxNode[],
  targetCanonical: string
): boolean {
  if (node.type === "image" && typeof node.url === "string") {
    return (
      matchesTargetUrl(node.url, targetCanonical) &&
      !pictureAncestorHasOtherSources(ancestors, targetCanonical)
    )
  }

  if (
    node.type === "imageReference" &&
    typeof node.identifier === "string"
  ) {
    const resolved = definitions.get(node.identifier.trim().toLowerCase())
    return (
      Boolean(resolved && matchesTargetUrl(resolved, targetCanonical)) &&
      !pictureAncestorHasOtherSources(ancestors, targetCanonical)
    )
  }

  if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
    const info = inspectLiteralJsxImageNode(node)
    return (
      info.removableUrl !== null &&
      matchesTargetUrl(info.removableUrl, targetCanonical) &&
      !pictureAncestorHasOtherSources(ancestors, targetCanonical)
    )
  }

  return false
}

function serializeInlineWithoutTargets(
  node: MdxNode,
  definitions: Map<string, string>,
  ancestors: MdxNode[],
  targetCanonical: string | null
): string {
  if (
    targetCanonical !== null &&
    isRemovableTargetNode(node, definitions, ancestors, targetCanonical)
  ) {
    return ""
  }
  if (typeof node.value === "string") {
    return node.value
  }
  if (node.type === "image" && typeof node.url === "string") {
    return `img:${canonicalizeReferenceUrl(node.url)}`
  }
  if (node.type === "imageReference" && typeof node.identifier === "string") {
    const resolved = definitions.get(node.identifier.trim().toLowerCase())
    return resolved ? `img:${canonicalizeReferenceUrl(resolved)}` : ""
  }
  if (Array.isArray(node.children)) {
    const nextAncestors = [...ancestors, node]
    return node.children
      .map((child) =>
        serializeInlineWithoutTargets(
          child,
          definitions,
          nextAncestors,
          targetCanonical
        )
      )
      .join("")
  }
  return ""
}

function buildInlineSignature(
  children: MdxNode[] | undefined,
  definitions: Map<string, string>,
  ancestors: MdxNode[],
  targetCanonical: string | null,
  trimEdgeWhitespace = false
): string {
  if (!Array.isArray(children) || children.length === 0) return ""
  const kept = children.filter(
    (child) =>
      !(
        targetCanonical !== null &&
        isRemovableTargetNode(child, definitions, ancestors, targetCanonical)
      )
  )
  let startIdx = 0
  let endIdx = kept.length
  if (trimEdgeWhitespace) {
    while (
      startIdx < endIdx &&
      kept[startIdx]!.type === "text" &&
      typeof kept[startIdx]!.value === "string" &&
      kept[startIdx]!.value!.trim() === ""
    ) {
      startIdx += 1
    }
    while (
      endIdx > startIdx &&
      kept[endIdx - 1]!.type === "text" &&
      typeof kept[endIdx - 1]!.value === "string" &&
      kept[endIdx - 1]!.value!.trim() === ""
    ) {
      endIdx -= 1
    }
  }
  const tokens: string[] = []
  for (let i = startIdx; i < endIdx; i += 1) {
    const child = kept[i]!
    let token: string
    if (child.type === "text") {
      if (tokens[tokens.length - 1] === "text") continue
      token = "text"
    } else if (child.type === "image" && typeof child.url === "string") {
      token = `image:${canonicalizeReferenceUrl(child.url)}`
    } else if (
      child.type === "imageReference" &&
      typeof child.identifier === "string"
    ) {
      const resolved = definitions.get(child.identifier.trim().toLowerCase())
      token = `image:${resolved ? canonicalizeReferenceUrl(resolved) : ""}`
    } else if (child.type === "link" && typeof child.url === "string") {
      token = `link:${canonicalizeReferenceUrl(child.url)}[${buildInlineSignature(
        child.children,
        definitions,
        [...ancestors, child],
        targetCanonical
      )}]`
    } else if (child.type === "mdxJsxTextElement") {
      token = `jsx:${child.name ?? ""}[${buildInlineSignature(
        child.children,
        definitions,
        [...ancestors, child],
        targetCanonical
      )}]`
    } else if (Array.isArray(child.children)) {
      token = `${child.type}[${buildInlineSignature(
        child.children,
        definitions,
        [...ancestors, child],
        targetCanonical
      )}]`
    } else {
      token = child.type
    }
    tokens.push(token)
  }
  return tokens.join(",")
}

function buildStructuralSignature(
  node: MdxNode,
  definitions: Map<string, string>,
  ancestors: MdxNode[],
  targetCanonical: string | null
): string | null {
  if (
    targetCanonical !== null &&
    isRemovableTargetNode(node, definitions, ancestors, targetCanonical)
  ) {
    return null
  }

  if (node.type === "paragraph") {
    const nextAncestors = [...ancestors, node]
    if (targetCanonical !== null && Array.isArray(node.children)) {
      const emptied = node.children.every(
        (child) =>
          isRemovableTargetNode(
            child,
            definitions,
            nextAncestors,
            targetCanonical
          ) ||
          (child.type === "text" &&
            typeof child.value === "string" &&
            child.value.trim() === "")
      )
      if (emptied) return null
    }
    return `paragraph[${buildInlineSignature(
      node.children,
      definitions,
      nextAncestors,
      targetCanonical,
      true
    )}]`
  }

  if (node.type === "tableCell") {
    const text = serializeInlineWithoutTargets(
      node,
      definitions,
      ancestors,
      targetCanonical
    )
      .replace(/\s+/g, " ")
      .trim()
    const inline = buildInlineSignature(
      node.children,
      definitions,
      [...ancestors, node],
      targetCanonical,
      true
    )
    return `cell(${text}|${inline})`
  }

  if (node.type === "heading") {
    return `heading:${(node as { depth?: number }).depth ?? 0}[${buildInlineSignature(
      node.children,
      definitions,
      [...ancestors, node],
      targetCanonical,
      true
    )}]`
  }

  if (Array.isArray(node.children)) {
    const nextAncestors = [...ancestors, node]
    const childSigs = node.children
      .map((child) =>
        buildStructuralSignature(
          child,
          definitions,
          nextAncestors,
          targetCanonical
        )
      )
      .filter((sig): sig is string => sig !== null)
    const tag =
      node.type === "list"
        ? `list:${Boolean((node as { ordered?: boolean }).ordered)}`
        : node.type === "mdxJsxFlowElement"
          ? `jsx:${node.name ?? ""}`
          : node.type
    return `${tag}[${childSigs.join(",")}]`
  }

  return node.type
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
  const edits: Array<{ start: number; end: number; replacement: string }> = []
  const affectedFirstTableCells = new Map<
    MdxNode,
    { row: MdxNode; cell: MdxNode; firstEditIndex: number }
  >()
  let removed = 0
  let hasUnremovableTargetMatch = false

  visitAllNodes(tree, (node, parentNode, ancestors) => {
    if (node.type === "image" && typeof node.url === "string") {
      if (
        matchesTargetUrl(node.url, targetCanonical) &&
        pictureAncestorHasOtherSources(ancestors, targetCanonical)
      ) {
        hasUnremovableTargetMatch = true
        return
      }
    }

    if (
      node.type === "imageReference" &&
      typeof node.identifier === "string"
    ) {
      const resolved = definitions.get(node.identifier.trim().toLowerCase())
      if (
        resolved &&
        matchesTargetUrl(resolved, targetCanonical) &&
        pictureAncestorHasOtherSources(ancestors, targetCanonical)
      ) {
        hasUnremovableTargetMatch = true
        return
      }
    }

    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      const info = inspectLiteralJsxImageNode(node)
      const mentionsTarget = info.urls.some((u) =>
        matchesTargetUrl(u, targetCanonical)
      )
      if (
        mentionsTarget &&
        (info.removableUrl === null ||
          pictureAncestorHasOtherSources(ancestors, targetCanonical))
      ) {
        hasUnremovableTargetMatch = true
        return
      }
    }

    if (
      !isRemovableTargetNode(node, definitions, ancestors, targetCanonical)
    ) {
      return
    }

    removed += 1

    if (
      parentNode &&
      parentNode.type === "paragraph" &&
      parentNode.children &&
      parentNode.children.length > 0 &&
      parentNode.children.every((child) =>
        isRemovableTargetNode(child, definitions, ancestors, targetCanonical)
      )
    ) {
      const range = getStandaloneParagraphRange(
        source,
        parentNode,
        ancestors.slice(0, -1)
      )
      edits.push({ ...range, replacement: "" })
      return
    }

    if (node.type === "mdxJsxFlowElement") {
      const range = getStandaloneParagraphRange(source, node, ancestors)
      edits.push({ ...range, replacement: "" })
      return
    }

    const editIndex = edits.length
    edits.push({ ...getOffsets(node), replacement: "" })

    // Track removals inside the first cell of a GFM table row so borderless
    // rows keep an explicit leading `|` when their first cell becomes empty.
    for (let i = ancestors.length - 1; i >= 1; i -= 1) {
      const cell = ancestors[i]!
      const row = ancestors[i - 1]!
      if (
        cell.type === "tableCell" &&
        row.type === "tableRow" &&
        Array.isArray(row.children) &&
        row.children[0] === cell
      ) {
        if (!affectedFirstTableCells.has(cell)) {
          affectedFirstTableCells.set(cell, {
            row,
            cell,
            firstEditIndex: editIndex,
          })
        }
        break
      }
    }
  })

  if (hasUnremovableTargetMatch) {
    throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
  }

  for (const { row, cell, firstEditIndex } of affectedFirstTableCells.values()) {
    const rowOffsets = getOffsets(row)
    const rowRaw = source.slice(rowOffsets.start, rowOffsets.end)
    if (/^[\t ]*\|/.test(rowRaw)) {
      continue
    }
    const cellRemaining = serializeInlineWithoutTargets(
      cell,
      definitions,
      [],
      targetCanonical
    ).trim()
    if (cellRemaining === "" && edits[firstEditIndex]) {
      edits[firstEditIndex]!.replacement = "|"
    }
  }

  const uniqueEdits = [
    ...new Map(
      edits.map((edit) => [`${edit.start}:${edit.end}`, edit])
    ).values(),
  ].sort((left, right) => right.start - left.start)

  let rewrittenSource = source
  for (const edit of uniqueEdits) {
    rewrittenSource =
      rewrittenSource.slice(0, edit.start) +
      edit.replacement +
      rewrittenSource.slice(edit.end)
  }

  if (removed > 0) {
    const expectedSignature = buildStructuralSignature(
      tree,
      definitions,
      [],
      targetCanonical
    )
    let reparsed: MdxNode
    try {
      reparsed = parseMdx(rewrittenSource)
    } catch {
      throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
    }
    const remainingDefs = collectDefinitions(reparsed)
    let remainingMatches = 0
    visitAllNodes(reparsed, (node) => {
      if (
        getNodeImageUrls(node, remainingDefs).some((u) =>
          matchesTargetUrl(u, targetCanonical)
        )
      ) {
        remainingMatches += 1
      }
    })
    if (remainingMatches > 0) {
      throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
    }
    const actualSignature = buildStructuralSignature(
      reparsed,
      remainingDefs,
      [],
      null
    )
    if (expectedSignature !== actualSignature) {
      throw new Error("MEDIA_REFERENCE_REWRITE_FAILED")
    }
  }

  return { source: rewrittenSource, removed }
}

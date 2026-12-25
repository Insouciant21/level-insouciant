import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { parseMdxTree } from "@/lib/mdx"
import { visit } from "unist-util-visit"

export type MediaReference = {
  url: string
  count: number
}

export type UncertainUrlPattern =
  | { kind: "any" }
  | { kind: "origin"; origin: string }
  | { kind: "prefix"; prefix: string }
  | { kind: "exact"; canonicalUrl: string }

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
  consequent?: EstreeNode | EstreeNode[]
  alternate?: EstreeNode
  expression?: EstreeNode
  expressions?: EstreeNode[]
  argument?: EstreeNode
  quasis?: Array<{ value?: { cooked?: string | null; raw?: string } }>
  properties?: EstreeNode[]
  key?: EstreeNode
  name?: string | EstreeNode
  computed?: boolean
  body?: EstreeNode[] | EstreeNode
  openingElement?: EstreeNode
  attributes?: EstreeNode[]
  children?: EstreeNode[]
  declarations?: EstreeNode[]
  declaration?: EstreeNode | null
  specifiers?: EstreeNode[]
  local?: EstreeNode | null
  id?: EstreeNode | null
  param?: EstreeNode | null
  params?: EstreeNode[]
  init?: EstreeNode | null
  kind?: string
  callee?: EstreeNode
  arguments?: EstreeNode[]
  elements?: Array<EstreeNode | null>
  object?: EstreeNode
  property?: EstreeNode
  cases?: EstreeNode[]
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

type JsPrimitive = string | number | boolean | null | undefined

type EstreeValueEval = {
  /** All statically enumerable primitive values. */
  values: JsPrimitive[]
  /** True ONLY when expression evaluates to one unambiguous static primitive without identifier/conditional indirection. */
  isExactSingle: boolean
  /** True ONLY when ALL possible runtime outcomes are enumerated in `values` (no unknown values, no truncation). */
  isComplete: boolean
}

type StaticObjectEntry = {
  props: Map<string, EstreeValueEval>
  /** True when an unknown spread, dynamic computed key, alias escape, or mutation may overwrite any key. */
  hasDynamicOverride: boolean
  /** Static values seen under dynamic keys (kept so known URLs remain protected). */
  dynamicValues: JsPrimitive[]
}

type StaticEnv = {
  values: Map<string, EstreeValueEval>
  objects: Map<string, StaticObjectEntry>
  /** Maps identifier aliases like `const MyImg = MdxBodyImage` to `"MdxBodyImage"`. */
  componentAliases: Map<string, "MdxBodyImage">
  /** All top-level bindings declared/imported by the MDX module (e.g. `export const MdxBodyImage = ...`). */
  definedBindings: Set<string>
  shadowed: Set<string>
}

type JsxImgSrcInfo = {
  urls: string[]
  removableUrl: string | null
  hasUncertainSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
}

const STANDALONE_NON_IMG_TAG_LINE_RE =
  /^([ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+)*)([ \t]*(?:<\/?(?!(?:img|mdxbodyimage|source)(?=[\s/>{]|\/\*|\/\/))[A-Za-z][A-Za-z0-9._-]*\b[^\r\n>]*>[ \t]*)+)$/gim

// Match real `src=` / `srcset=` attributes ONLY when preceded by whitespace or
// end of a quoted attribute value — NEVER after `-` (e.g. `data-src=...`).
// Supports quoted, JSX-braced, and unquoted HTML attribute values.
const HTML_IMG_SRC_RE =
  /<(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:img|mdxbodyimage|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)'|([^\s"'=<>`{}]+))/gi
const HTML_IMG_SRCSET_RE =
  /<(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:img|mdxbodyimage|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])srcset\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)'|([^\s"'=<>`{}]+))/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[(?:\\[\s\S]|[^\[\]\\])+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const URL_BACKSLASH_ESCAPE_RE = /\\([:/._~?#&=+%@-])/g
const CONST_DECL_START_RE =
  /(?:^|\n)[ \t]*(?:export\b[\s\S]{0,64}?)?\bconst\b/g

const MAX_CANDIDATE_BRANCHES = 32
const MAX_STATIC_ENV_BINDINGS = 128
const MAX_TAG_LOOKAHEAD_LINES = 64
const MAX_TAG_LOOKAHEAD_CHARS = 16_384
const MAX_TAG_GT_TRIALS = 64
const MAX_MDX_RECOVERY_ATTEMPTS = 8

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

// Match the blog's Markdown + GFM + Math pipeline so inline math `$x`$` never
// confuses CommonMark inline-code detection during Tier 2 fallback.
const commonMarkFallbackParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })

/**
 * Fast, broad pre-filter that skips pure Markdown prose with no `![` and no `<`
 * (e.g. cover-only articles or giant plain lists) while delegating any JSX tag,
 * comment, line break, or component alias to the real MDX parser.
 */
export function mayContainImageSyntax(content: string): boolean {
  if (content.includes("![")) return true
  if (!content.includes("<")) return false
  return (
    /\b(?:src|srcset|img|mdxbodyimage|source|picture)\b/i.test(content) ||
    content.includes("{")
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

type ResolvedImageTagKind =
  | { kind: "none" }
  | { kind: "img"; removable: boolean }
  | { kind: "mdxBodyImage"; removable: boolean }
  | { kind: "source"; removable: false }

function evaluateStaticTagNameValues(
  name: string,
  env: StaticEnv
): { values: JsPrimitive[]; uncertain: boolean; isComponentAlias: boolean } {
  if (name.includes(".")) {
    const parts = name.split(".")
    if (parts.length === 2) {
      const [objName, propName] = parts
      if (objName && propName && !env.shadowed.has(objName)) {
        const objEntry = env.objects.get(objName)
        if (objEntry) {
          const propVal = objEntry.props.get(propName)
          if (objEntry.hasDynamicOverride) {
            return {
              values: [...(propVal?.values ?? []), ...objEntry.dynamicValues],
              uncertain: true,
              isComponentAlias: false,
            }
          }
          if (propVal) {
            return {
              values: propVal.values,
              uncertain: !propVal.isComplete,
              isComponentAlias: false,
            }
          }
        }
      }
    }
    return { values: [], uncertain: false, isComponentAlias: false }
  }

  if (!env.shadowed.has(name)) {
    if (env.componentAliases.get(name) === "MdxBodyImage") {
      return { values: [], uncertain: false, isComponentAlias: true }
    }
    const bound = env.values.get(name)
    if (bound) {
      return {
        values: bound.values,
        uncertain: !bound.isComplete,
        isComponentAlias: false,
      }
    }
  }

  return { values: [], uncertain: false, isComponentAlias: false }
}

/**
 * Resolves whether a JSX element tag name refers to an image-rendering element
 * in MDX (case-sensitive per React/JSX semantics!), honoring:
 * - `content-prose.tsx`'s `remarkBodyImages` rewrite: when the article redefines
 *   `MdxBodyImage`, ordinary MDX flow/text `<img>` elements route to the custom
 *   component and MUST NOT be auto-removed!
 * - Static string/object-member/component aliases (`export const Picture = "img"`,
 *   `export const UI = { Picture: "img" }`, local `const Picture = "img"`).
 */
function resolveJsxImageTagKind(
  name: string | null | undefined,
  env: StaticEnv,
  context: "mdxElement" | "estreeJsx" = "mdxElement"
): ResolvedImageTagKind {
  if (!name) return { kind: "none" }

  if (name === "img") {
    const redirectedToCustom =
      context === "mdxElement" && env.definedBindings.has("MdxBodyImage")
    return {
      kind: "img",
      removable: context === "mdxElement" && !redirectedToCustom,
    }
  }
  if (name === "source") {
    return { kind: "source", removable: false }
  }

  if (name === "MdxBodyImage") {
    if (env.definedBindings.has("MdxBodyImage")) {
      const val = env.values.get("MdxBodyImage")
      if (val && val.values.some((v) => v === "img")) {
        return { kind: "img", removable: false }
      }
      if (val && val.values.some((v) => v === "source")) {
        return { kind: "source", removable: false }
      }
      return { kind: "none" }
    }
    return { kind: "mdxBodyImage", removable: context === "mdxElement" }
  }

  const resolved = evaluateStaticTagNameValues(name, env)
  if (resolved.isComponentAlias) {
    return { kind: "mdxBodyImage", removable: false }
  }
  if (resolved.values.some((v) => v === "img") || resolved.uncertain) {
    return { kind: "img", removable: false }
  }
  if (resolved.values.some((v) => v === "source")) {
    return { kind: "source", removable: false }
  }

  return { kind: "none" }
}

function isPictureTagName(
  name: string | null | undefined,
  env: StaticEnv
): boolean {
  if (!name) return false
  if (name === "picture") return true
  const resolved = evaluateStaticTagNameValues(name, env)
  return resolved.values.some((v) => v === "picture")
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
      if (
        named !== undefined &&
        Object.hasOwn(NAMED_CHARACTER_REFERENCES, named)
      ) {
        return NAMED_CHARACTER_REFERENCES[named]!
      }
      return full
    }
  )
  return decodedRefs.replace(URL_BACKSLASH_ESCAPE_RE, "$1")
}

/**
 * HTML Living Standard `srcset` candidate URL parser. Handles width/density
 * descriptors and URLs containing internal commas (e.g. CDN transform paths).
 */
export function parseSrcSetUrls(srcSet: string): string[] {
  const urls: string[] = []
  let i = 0
  const len = srcSet.length

  const isAsciiWs = (ch: string) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"

  while (i < len) {
    while (i < len && (isAsciiWs(srcSet[i]!) || srcSet[i] === ",")) {
      i += 1
    }
    if (i >= len) break

    const urlStart = i
    while (i < len && !isAsciiWs(srcSet[i]!)) {
      i += 1
    }
    let rawUrl = srcSet.slice(urlStart, i)

    if (rawUrl.endsWith(",")) {
      rawUrl = rawUrl.replace(/,+$/, "")
      if (rawUrl) urls.push(rawUrl)
      continue
    }

    if (rawUrl) urls.push(rawUrl)

    let parenDepth = 0
    while (i < len) {
      const ch = srcSet[i]!
      if (ch === "(") {
        parenDepth += 1
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1
      } else if (ch === "," && parenDepth === 0) {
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
 * Browser-consistent HTTP(S) canonicalization shared across reference tracking,
 * cover checks, URL advisory locks, MediaAsset matching, and MDX rewriting:
 * - Lowercases scheme & hostname (`https://IMG.test` -> `https://img.test`)
 * - Strips default ports (`:443` / `:80`)
 * - Resolves dot segments (`sub/../a.png` -> `a.png`)
 * - Preserves pathname case
 * - Strips `?query`, `#hash`, and trailing `/`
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
        const hadLiteralSpace = normalized.includes(" ")
        const pathname = hadLiteralSpace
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

function normalizeHttpOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null
    }
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

function buildExplicitDefaultPortUrl(canonicalUrl: string): string | null {
  try {
    const parsed = new URL(canonicalUrl.trim())
    if (parsed.port !== "") return null
    if (parsed.protocol === "https:") {
      return `https://${parsed.hostname.toLowerCase()}:443${parsed.pathname}`
    }
    if (parsed.protocol === "http:") {
      return `http://${parsed.hostname.toLowerCase()}:80${parsed.pathname}`
    }
    return null
  } catch {
    return null
  }
}

export function uncertainPatternMatchesCanonicalUrl(
  pattern: UncertainUrlPattern,
  canonicalUrl: string
): boolean {
  if (!canonicalUrl) return false
  if (pattern.kind === "any") return true

  const targetNormalized = canonicalizeReferenceUrl(canonicalUrl)
  const targetOrigin = normalizeHttpOrigin(targetNormalized)

  if (pattern.kind === "origin") {
    if (!targetOrigin) return true
    return targetOrigin === pattern.origin
  }

  if (pattern.kind === "exact") {
    if (pattern.canonicalUrl === targetNormalized) return true
    const decoded = canonicalizeReferenceUrl(
      decodeHtmlCharacterReferences(pattern.canonicalUrl)
    )
    return decoded === targetNormalized
  }

  // `kind === "prefix"` (authority not yet terminated by `/`, `?`, or `#`):
  // Compare against BOTH normalized URL AND explicit-default-port form (`:443`/`:80`)
  // so `"https://img.test:443" + ...` and `"https://img.test:" + ...` match
  // `"https://img.test/post/a.png"` while different domains/non-default ports don't.
  const prefixes = [pattern.prefix]
  const decoded = decodeHtmlCharacterReferences(pattern.prefix)
  if (decoded !== pattern.prefix) prefixes.push(decoded)
  const lowerTarget = targetNormalized.toLowerCase()
  const lowerWithDefaultPort =
    buildExplicitDefaultPortUrl(targetNormalized)?.toLowerCase() ?? null

  for (const prefix of prefixes) {
    const trimmed = prefix.trimStart()
    if (!trimmed) return true
    const lowerPrefix = trimmed.toLowerCase()
    if (
      lowerTarget.startsWith(lowerPrefix) ||
      `${lowerTarget}/`.startsWith(lowerPrefix)
    ) {
      return true
    }
    if (
      lowerWithDefaultPort &&
      (lowerWithDefaultPort.startsWith(lowerPrefix) ||
        `${lowerWithDefaultPort}/`.startsWith(lowerPrefix))
    ) {
      return true
    }
  }
  return false
}

function dedupeUncertainPatterns(
  patterns: UncertainUrlPattern[]
): UncertainUrlPattern[] {
  const seen = new Set<string>()
  const out: UncertainUrlPattern[] = []
  for (const p of patterns) {
    if (p.kind === "any") return [{ kind: "any" }]
    const key =
      p.kind === "exact"
        ? `exact:${p.canonicalUrl}`
        : p.kind === "origin"
          ? `origin:${p.origin}`
          : `prefix:${p.prefix}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(p)
    }
  }
  return out
}

function createEmptyEnv(): StaticEnv {
  return {
    values: new Map(),
    objects: new Map(),
    componentAliases: new Map(),
    definedBindings: new Set(),
    shadowed: new Set(),
  }
}

function cloneStaticEnvForBlock(env: StaticEnv): StaticEnv {
  return {
    values: new Map(env.values),
    objects: new Map(env.objects),
    componentAliases: new Map(env.componentAliases),
    definedBindings: new Set(env.definedBindings),
    shadowed: new Set(env.shadowed),
  }
}

function withShadowedBindings(
  env: StaticEnv,
  names: Iterable<string>
): StaticEnv {
  const nextShadowed = new Set(env.shadowed)
  let added = false
  for (const name of names) {
    if (!nextShadowed.has(name)) {
      nextShadowed.add(name)
      added = true
    }
  }
  if (!added) return env
  return {
    values: env.values,
    objects: env.objects,
    componentAliases: env.componentAliases,
    definedBindings: env.definedBindings,
    shadowed: nextShadowed,
  }
}

function collectPatternBindingNames(
  node: EstreeNode | null | undefined,
  out: Set<string>
): void {
  if (!node || typeof node !== "object") return
  if (node.type === "Identifier" && typeof node.name === "string") {
    out.add(node.name)
    return
  }
  if (node.type === "AssignmentPattern") {
    collectPatternBindingNames(node.left, out)
    return
  }
  if (node.type === "RestElement") {
    collectPatternBindingNames(node.argument, out)
    return
  }
  if (node.type === "ArrayPattern" && Array.isArray(node.elements)) {
    for (const el of node.elements) {
      collectPatternBindingNames(el, out)
    }
    return
  }
  if (node.type === "ObjectPattern" && Array.isArray(node.properties)) {
    for (const prop of node.properties) {
      if (prop.type === "RestElement") {
        collectPatternBindingNames(prop.argument, out)
      } else if (prop.type === "Property") {
        collectPatternBindingNames(prop.value as EstreeNode | undefined, out)
      }
    }
  }
}

function collectHoistedVarNames(
  node: unknown,
  out: Set<string>,
  visited = new Set<unknown>()
): void {
  if (!node || typeof node !== "object" || visited.has(node)) return
  visited.add(node)
  if (Array.isArray(node)) {
    for (const item of node) collectHoistedVarNames(item, out, visited)
    return
  }
  const rec = node as EstreeNode
  if (
    rec.type === "FunctionDeclaration" ||
    rec.type === "FunctionExpression" ||
    rec.type === "ArrowFunctionExpression"
  ) {
    return
  }
  if (
    rec.type === "VariableDeclaration" &&
    rec.kind === "var" &&
    Array.isArray(rec.declarations)
  ) {
    for (const d of rec.declarations) {
      collectPatternBindingNames(d.id, out)
    }
  }
  for (const key of Object.keys(rec)) {
    if (key === "loc" || key === "start" || key === "end") continue
    const val = (rec as Record<string, unknown>)[key]
    if (val && typeof val === "object") {
      collectHoistedVarNames(val, out, visited)
    }
  }
}

function jsAdd(l: JsPrimitive, r: JsPrimitive): string | number {
  if (typeof l === "string" || typeof r === "string") {
    return String(l) + String(r)
  }
  return Number(l) + Number(r)
}

function applyJsBinaryOp(
  operator: string,
  l: JsPrimitive,
  r: JsPrimitive
): { ok: true; value: JsPrimitive } | { ok: false } {
  switch (operator) {
    case "+":
      return { ok: true, value: jsAdd(l, r) }
    case "-":
      return { ok: true, value: Number(l) - Number(r) }
    case "*":
      return { ok: true, value: Number(l) * Number(r) }
    case "/":
      return { ok: true, value: Number(l) / Number(r) }
    case "%":
      return { ok: true, value: Number(l) % Number(r) }
    case "**":
      return { ok: true, value: Number(l) ** Number(r) }
    case "===":
      return { ok: true, value: l === r }
    case "!==":
      return { ok: true, value: l !== r }
    case "==":
      return { ok: true, value: l == r }
    case "!=":
      return { ok: true, value: l != r }
    case "<":
      return {
        ok: true,
        value:
          typeof l === "string" && typeof r === "string"
            ? l < r
            : Number(l) < Number(r),
      }
    case "<=":
      return {
        ok: true,
        value:
          typeof l === "string" && typeof r === "string"
            ? l <= r
            : Number(l) <= Number(r),
      }
    case ">":
      return {
        ok: true,
        value:
          typeof l === "string" && typeof r === "string"
            ? l > r
            : Number(l) > Number(r),
      }
    case ">=":
      return {
        ok: true,
        value:
          typeof l === "string" && typeof r === "string"
            ? l >= r
            : Number(l) >= Number(r),
      }
    default:
      return { ok: false }
  }
}

function applyJsUnaryOp(
  operator: string,
  v: JsPrimitive
): { ok: true; value: JsPrimitive } | { ok: false } {
  switch (operator) {
    case "+":
      return { ok: true, value: Number(v) }
    case "-":
      return { ok: true, value: -Number(v) }
    case "!":
      return { ok: true, value: !v }
    case "~":
      return { ok: true, value: ~Number(v) }
    case "typeof":
      return { ok: true, value: typeof v }
    case "void":
      return { ok: true, value: undefined }
    default:
      return { ok: false }
  }
}

function dedupePrimitives(values: JsPrimitive[]): {
  values: JsPrimitive[]
  truncated: boolean
} {
  const unique: JsPrimitive[] = []
  for (const v of values) {
    if (!unique.some((existing) => Object.is(existing, v))) {
      if (unique.length < MAX_CANDIDATE_BRANCHES) {
        unique.push(v)
      } else {
        return { values: unique, truncated: true }
      }
    }
  }
  return { values: unique, truncated: false }
}

function evaluateEstreeValues(
  expr: EstreeNode | null | undefined,
  env: StaticEnv
): EstreeValueEval {
  if (!expr || typeof expr !== "object") {
    return { values: [], isExactSingle: false, isComplete: false }
  }

  if (expr.type === "Literal") {
    const v = expr.value
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean" ||
      v === null
    ) {
      return { values: [v], isExactSingle: true, isComplete: true }
    }
    return { values: [], isExactSingle: false, isComplete: false }
  }

  if (expr.type === "Identifier" && typeof expr.name === "string") {
    if (env.shadowed.has(expr.name)) {
      return { values: [], isExactSingle: false, isComplete: false }
    }
    const bound = env.values.get(expr.name)
    if (bound) {
      return {
        values: [...bound.values],
        isExactSingle: false,
        isComplete: bound.isComplete,
      }
    }
    if (env.definedBindings.has(expr.name)) {
      return { values: [], isExactSingle: false, isComplete: false }
    }
    if (expr.name === "undefined") {
      return { values: [undefined], isExactSingle: true, isComplete: true }
    }
    return { values: [], isExactSingle: false, isComplete: false }
  }

  if (
    expr.type === "MemberExpression" &&
    expr.object?.type === "Identifier" &&
    typeof expr.object.name === "string" &&
    !env.shadowed.has(expr.object.name)
  ) {
    const objEntry = env.objects.get(expr.object.name)
    if (objEntry) {
      let propName: string | null = null
      if (
        !expr.computed &&
        expr.property?.type === "Identifier" &&
        typeof expr.property.name === "string"
      ) {
        propName = expr.property.name
      } else if (expr.computed) {
        const keyEval = evaluateEstreeValues(expr.property, env)
        if (keyEval.isComplete && keyEval.values.length === 1) {
          propName = String(keyEval.values[0])
        }
      }
      if (propName !== null) {
        const val = objEntry.props.get(propName)
        if (objEntry.hasDynamicOverride) {
          const combined = dedupePrimitives([
            ...(val?.values ?? []),
            ...objEntry.dynamicValues,
          ])
          return {
            values: combined.values,
            isExactSingle: false,
            isComplete: false,
          }
        }
        if (val) {
          return {
            values: [...val.values],
            isExactSingle: false,
            isComplete: val.isComplete,
          }
        }
      }
    }
    return { values: [], isExactSingle: false, isComplete: false }
  }

  if (expr.type === "UnaryExpression" && typeof expr.operator === "string") {
    const arg = evaluateEstreeValues(expr.argument, env)
    if (arg.values.length === 0) {
      return { values: [], isExactSingle: false, isComplete: false }
    }
    const results: JsPrimitive[] = []
    for (const v of arg.values) {
      const applied = applyJsUnaryOp(expr.operator, v)
      if (!applied.ok) {
        return { values: [], isExactSingle: false, isComplete: false }
      }
      results.push(applied.value)
    }
    const { values, truncated } = dedupePrimitives(results)
    return {
      values,
      isExactSingle: arg.isExactSingle && values.length === 1 && !truncated,
      isComplete: arg.isComplete && !truncated,
    }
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
    let truncated = false

    for (let i = 0; i < expressions.length; i += 1) {
      const sub = evaluateEstreeValues(expressions[i], env)
      const tail = expr.quasis[i + 1]?.value?.cooked ?? ""
      if (!sub.isExactSingle) allExactSingle = false
      if (!sub.isComplete) allComplete = false
      if (sub.values.length === 0) {
        return { values: [], isExactSingle: false, isComplete: false }
      }
      const nextCombos: string[] = []
      const seen = new Set<string>()
      for (const prefix of combinations) {
        for (const part of sub.values) {
          const joined = prefix + String(part) + tail
          if (!seen.has(joined)) {
            if (nextCombos.length < MAX_CANDIDATE_BRANCHES) {
              seen.add(joined)
              nextCombos.push(joined)
            } else {
              truncated = true
            }
          }
        }
      }
      combinations = nextCombos
    }

    return {
      values: combinations,
      isExactSingle: allExactSingle && combinations.length === 1 && !truncated,
      isComplete: allComplete && !truncated,
    }
  }

  if (expr.type === "BinaryExpression" && typeof expr.operator === "string") {
    const left = evaluateEstreeValues(expr.left, env)
    const right = evaluateEstreeValues(expr.right, env)
    if (left.values.length === 0 || right.values.length === 0) {
      return { values: [], isExactSingle: false, isComplete: false }
    }
    const combined: JsPrimitive[] = []
    let truncated = false
    for (const l of left.values) {
      for (const r of right.values) {
        const applied = applyJsBinaryOp(expr.operator, l, r)
        if (!applied.ok) {
          return { values: [], isExactSingle: false, isComplete: false }
        }
        if (combined.length < MAX_CANDIDATE_BRANCHES * 2) {
          combined.push(applied.value)
        } else {
          truncated = true
        }
      }
    }
    const deduped = dedupePrimitives(combined)
    const isTruncated = truncated || deduped.truncated
    return {
      values: deduped.values,
      isExactSingle:
        left.isExactSingle &&
        right.isExactSingle &&
        deduped.values.length === 1 &&
        !isTruncated,
      isComplete: left.isComplete && right.isComplete && !isTruncated,
    }
  }

  if (expr.type === "ConditionalExpression") {
    const testEval = evaluateEstreeValues(expr.test, env)
    if (testEval.isComplete && testEval.values.length === 1) {
      const chosen = Boolean(testEval.values[0])
        ? evaluateEstreeValues(expr.consequent as EstreeNode | undefined, env)
        : evaluateEstreeValues(expr.alternate, env)
      return {
        values: chosen.values,
        isExactSingle: false,
        isComplete: chosen.isComplete,
      }
    }
    const cons = evaluateEstreeValues(
      expr.consequent as EstreeNode | undefined,
      env
    )
    const alt = evaluateEstreeValues(expr.alternate, env)
    const deduped = dedupePrimitives([...cons.values, ...alt.values])
    return {
      values: deduped.values,
      isExactSingle: false,
      isComplete: cons.isComplete && alt.isComplete && !deduped.truncated,
    }
  }

  if (expr.type === "LogicalExpression") {
    const left = evaluateEstreeValues(expr.left, env)
    if (left.isComplete && left.values.length === 1) {
      const lv = left.values[0]
      if (expr.operator === "&&") {
        if (!lv) return { values: [lv], isExactSingle: false, isComplete: true }
        const right = evaluateEstreeValues(expr.right, env)
        return {
          values: right.values,
          isExactSingle: false,
          isComplete: right.isComplete,
        }
      }
      if (expr.operator === "||") {
        if (lv) return { values: [lv], isExactSingle: false, isComplete: true }
        const right = evaluateEstreeValues(expr.right, env)
        return {
          values: right.values,
          isExactSingle: false,
          isComplete: right.isComplete,
        }
      }
      if (expr.operator === "??") {
        if (lv !== null && lv !== undefined) {
          return { values: [lv], isExactSingle: false, isComplete: true }
        }
        const right = evaluateEstreeValues(expr.right, env)
        return {
          values: right.values,
          isExactSingle: false,
          isComplete: right.isComplete,
        }
      }
    }
    const right = evaluateEstreeValues(expr.right, env)
    const leftFiltered =
      expr.operator === "??"
        ? left.values.filter((v) => v !== null && v !== undefined)
        : left.values
    const deduped = dedupePrimitives([...leftFiltered, ...right.values])
    return {
      values: deduped.values,
      isExactSingle: false,
      isComplete: left.isComplete && right.isComplete && !deduped.truncated,
    }
  }

  if (
    expr.type === "SequenceExpression" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length > 0
  ) {
    const last = evaluateEstreeValues(
      expr.expressions[expr.expressions.length - 1],
      env
    )
    return {
      values: last.values,
      isExactSingle: false,
      isComplete: last.isComplete,
    }
  }

  return { values: [], isExactSingle: false, isComplete: false }
}

function buildPatternFromStringPrefix(rawPrefix: string): UncertainUrlPattern {
  const trimmed = rawPrefix.trimStart()
  if (!trimmed) return { kind: "any" }

  if (/^https?:\/\//i.test(trimmed)) {
    const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3)
    const hasAuthorityTerminator = /[/?#]/.test(afterScheme)
    if (hasAuthorityTerminator) {
      if (trimmed.includes("?") || trimmed.includes("#")) {
        return { kind: "exact", canonicalUrl: canonicalizeReferenceUrl(trimmed) }
      }
      const origin = normalizeHttpOrigin(trimmed)
      if (origin) {
        return { kind: "origin", origin }
      }
      return { kind: "any" }
    }
    return { kind: "prefix", prefix: trimmed.toLowerCase() }
  }

  return { kind: "any" }
}

function extractLeadingStringPrefix(
  expr: EstreeNode | null | undefined,
  env: StaticEnv
): string | null {
  if (!expr || typeof expr !== "object") return null

  const evaluated = evaluateEstreeValues(expr, env)
  if (
    evaluated.isComplete &&
    evaluated.values.length === 1 &&
    typeof evaluated.values[0] === "string"
  ) {
    return evaluated.values[0]
  }

  if (expr.type === "TemplateLiteral" && Array.isArray(expr.quasis)) {
    const q0 = expr.quasis[0]?.value?.cooked ?? ""
    if (q0.length > 0) return q0
    if (Array.isArray(expr.expressions) && expr.expressions.length > 0) {
      return extractLeadingStringPrefix(expr.expressions[0], env)
    }
    return null
  }

  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const leftPrefix = extractLeadingStringPrefix(expr.left, env)
    if (leftPrefix !== null) return leftPrefix
    return null
  }

  return null
}

function buildUncertainPatternsFromExpr(
  expr: EstreeNode | null | undefined,
  env: StaticEnv,
  isSrcSet: boolean
): UncertainUrlPattern[] {
  if (isSrcSet || !expr || typeof expr !== "object") {
    return [{ kind: "any" }]
  }

  if (expr.type === "ConditionalExpression") {
    const testEval = evaluateEstreeValues(expr.test, env)
    if (testEval.isComplete && testEval.values.length === 1) {
      return buildUncertainPatternsFromExpr(
        Boolean(testEval.values[0])
          ? (expr.consequent as EstreeNode | undefined)
          : expr.alternate,
        env,
        false
      )
    }
    return dedupeUncertainPatterns([
      ...buildUncertainPatternsFromExpr(
        expr.consequent as EstreeNode | undefined,
        env,
        false
      ),
      ...buildUncertainPatternsFromExpr(expr.alternate, env, false),
    ])
  }

  if (expr.type === "LogicalExpression") {
    const leftEval = evaluateEstreeValues(expr.left, env)
    if (leftEval.isComplete && leftEval.values.length === 1) {
      const lv = leftEval.values[0]
      if (expr.operator === "&&" && lv) {
        return buildUncertainPatternsFromExpr(expr.right, env, false)
      }
      if (expr.operator === "||" && !lv) {
        return buildUncertainPatternsFromExpr(expr.right, env, false)
      }
      if (expr.operator === "??" && (lv === null || lv === undefined)) {
        return buildUncertainPatternsFromExpr(expr.right, env, false)
      }
    }
    return dedupeUncertainPatterns([
      ...buildUncertainPatternsFromExpr(expr.left, env, false),
      ...buildUncertainPatternsFromExpr(expr.right, env, false),
    ])
  }

  const prefix = extractLeadingStringPrefix(expr, env)
  if (prefix !== null && prefix.length > 0) {
    return [buildPatternFromStringPrefix(prefix)]
  }

  return [{ kind: "any" }]
}

function extractStringCandidates(
  valEval: EstreeValueEval,
  isSrcSet: boolean
): {
  urls: string[]
  isExactSingleUrl: boolean
  singleUrl: string | null
} {
  const stringVals = valEval.values
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)

  if (!isSrcSet) {
    const unique = [...new Set(stringVals)]
    const isExactSingleUrl =
      valEval.isExactSingle &&
      valEval.isComplete &&
      unique.length === 1 &&
      valEval.values.length === 1
    return {
      urls: unique,
      isExactSingleUrl,
      singleUrl: isExactSingleUrl ? unique[0]! : null,
    }
  }

  const parsedUrls = [
    ...new Set(stringVals.flatMap((s) => parseSrcSetUrls(s)).filter(Boolean)),
  ]
  const canonicals = [
    ...new Set(parsedUrls.map((u) => canonicalizeReferenceUrl(u))),
  ]
  const isExactSingleUrl =
    valEval.isExactSingle &&
    valEval.isComplete &&
    canonicals.length === 1 &&
    parsedUrls.length > 0
  return {
    urls: parsedUrls,
    isExactSingleUrl,
    singleUrl: isExactSingleUrl ? parsedUrls[0]! : null,
  }
}

function unwrapEstreeExpression(
  estree: EstreeNode | undefined
): EstreeNode | undefined {
  if (!estree || !Array.isArray(estree.body) || estree.body.length === 0) {
    return undefined
  }
  const stmt = estree.body[0]
  if (stmt?.type === "ExpressionStatement") {
    return stmt.expression
  }
  return undefined
}

/**
 * Sound escape / mutation analysis for static object constants:
 * Marks an identifier as escaped/mutated if it appears ANYWHERE in a non-read-only
 * position (aliasing `const alias = settings`, method calls `settings.update()`,
 * passing to functions `Object.assign(settings, ...)`, assignments, `delete`,
 * storing in another object/array, etc.). Only read-only property reads,
 * `<img {...obj} />`, `{ ...obj }` shallow copies, and `<Obj.Prop />` are safe!
 */
function collectEscapedOrMutatedIdentifiers(
  root: unknown,
  out: Set<string>,
  visited = new Set<unknown>()
): void {
  const walk = (
    node: unknown,
    parent: EstreeNode | null,
    grandParent: EstreeNode | null,
    keyInParent: string | null,
    parentKeyInGrandParent: string | null
  ) => {
    if (!node || typeof node !== "object" || visited.has(node)) return
    visited.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, parent, grandParent, keyInParent, parentKeyInGrandParent)
      }
      return
    }

    const rec = node as EstreeNode

    if (rec.type === "Identifier" && typeof rec.name === "string" && parent) {
      const isNonValuePosition =
        (parent.type === "VariableDeclarator" && keyInParent === "id") ||
        (parent.type === "Property" &&
          keyInParent === "key" &&
          !parent.computed) ||
        (parent.type === "MemberExpression" &&
          keyInParent === "property" &&
          !parent.computed) ||
        (parent.type === "FunctionDeclaration" && keyInParent === "id") ||
        (parent.type === "FunctionExpression" && keyInParent === "id") ||
        (parent.type === "ClassDeclaration" && keyInParent === "id") ||
        (parent.type === "ClassExpression" && keyInParent === "id") ||
        (parent.type === "ImportSpecifier" ||
          parent.type === "ImportDefaultSpecifier" ||
          parent.type === "ImportNamespaceSpecifier") ||
        (parent.type === "ExportSpecifier" && keyInParent === "exported")

      if (!isNonValuePosition) {
        const isSafePropertyRead =
          parent.type === "MemberExpression" &&
          keyInParent === "object" &&
          !(
            grandParent?.type === "CallExpression" &&
            parentKeyInGrandParent === "callee"
          ) &&
          !(
            grandParent?.type === "AssignmentExpression" &&
            parentKeyInGrandParent === "left"
          ) &&
          !(
            grandParent?.type === "UpdateExpression" &&
            parentKeyInGrandParent === "argument"
          ) &&
          !(
            grandParent?.type === "UnaryExpression" &&
            grandParent.operator === "delete" &&
            parentKeyInGrandParent === "argument"
          )

        const isSafeJsxSpread =
          parent.type === "JSXSpreadAttribute" && keyInParent === "argument"

        const isSafeMdxExpressionSpread =
          parent.type === "ExpressionStatement" &&
          keyInParent === "expression" &&
          grandParent?.type === "Program"

        const isSafeObjSpread =
          parent.type === "SpreadElement" &&
          keyInParent === "argument" &&
          grandParent?.type === "ObjectExpression"

        const isSafeJsxMember =
          parent.type === "JSXMemberExpression" && keyInParent === "object"

        if (
          !isSafePropertyRead &&
          !isSafeJsxSpread &&
          !isSafeMdxExpressionSpread &&
          !isSafeObjSpread &&
          !isSafeJsxMember
        ) {
          out.add(rec.name)
        }
      }
    }

    for (const key of Object.keys(rec)) {
      if (key === "loc" || key === "start" || key === "end") continue
      const val = (rec as Record<string, unknown>)[key]
      if (val && typeof val === "object") {
        walk(val, rec, parent, key, keyInParent)
      }
    }
  }

  walk(root, null, null, null, null)
}

function populateObjectEntryFromExpr(
  objExpr: EstreeNode,
  env: StaticEnv,
  entry: StaticObjectEntry
): void {
  if (objExpr.type !== "ObjectExpression" || !Array.isArray(objExpr.properties)) {
    entry.hasDynamicOverride = true
    return
  }

  for (const prop of objExpr.properties) {
    if (prop.type === "SpreadElement") {
      const arg = prop.argument
      if (arg?.type === "ObjectExpression") {
        populateObjectEntryFromExpr(arg, env, entry)
      } else if (
        arg?.type === "Identifier" &&
        typeof arg.name === "string" &&
        !env.shadowed.has(arg.name)
      ) {
        const refEntry = env.objects.get(arg.name)
        if (refEntry) {
          for (const [k, v] of refEntry.props.entries()) {
            entry.props.set(k, v)
          }
          if (refEntry.hasDynamicOverride) {
            entry.hasDynamicOverride = true
            entry.dynamicValues.push(...refEntry.dynamicValues)
          }
        } else {
          entry.hasDynamicOverride = true
        }
      } else {
        entry.hasDynamicOverride = true
      }
      continue
    }

    if (prop.type === "Property") {
      const keyInfo = evaluatePropertyKey(prop, env)
      const valEval = evaluateEstreeValues(
        prop.value as EstreeNode | undefined,
        env
      )
      if (keyInfo.kind === "exact") {
        entry.props.set(keyInfo.name, valEval)
      } else {
        entry.hasDynamicOverride = true
        entry.dynamicValues.push(...valEval.values)
      }
    }
  }
}

function collectStaticEnvFromProgram(
  program: EstreeNode | undefined,
  env: StaticEnv,
  escapedOrMutatedIds: Set<string>
): void {
  if (!program || !Array.isArray(program.body)) return
  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration" && Array.isArray(stmt.specifiers)) {
      for (const spec of stmt.specifiers) {
        if (
          spec.local?.type === "Identifier" &&
          typeof spec.local.name === "string"
        ) {
          env.definedBindings.add(spec.local.name)
        }
      }
      continue
    }

    const decl =
      stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt
    if (!decl) continue

    if (
      (decl.type === "FunctionDeclaration" ||
        decl.type === "ClassDeclaration") &&
      decl.id?.type === "Identifier" &&
      typeof decl.id.name === "string"
    ) {
      env.definedBindings.add(decl.id.name)
      continue
    }

    if (
      decl.type === "VariableDeclaration" &&
      Array.isArray(decl.declarations)
    ) {
      for (const declarator of decl.declarations) {
        collectPatternBindingNames(declarator.id, env.definedBindings)

        if (
          decl.kind !== "const" ||
          env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS ||
          declarator.id?.type !== "Identifier" ||
          typeof declarator.id.name !== "string" ||
          !declarator.init
        ) {
          continue
        }
        const varName = declarator.id.name

        if (
          declarator.init.type === "Identifier" &&
          declarator.init.name === "MdxBodyImage" &&
          !env.definedBindings.has("MdxBodyImage")
        ) {
          env.componentAliases.set(varName, "MdxBodyImage")
          continue
        }

        if (declarator.init.type === "ObjectExpression") {
          const entry: StaticObjectEntry = {
            props: new Map(),
            hasDynamicOverride: escapedOrMutatedIds.has(varName),
            dynamicValues: [],
          }
          populateObjectEntryFromExpr(declarator.init, env, entry)
          env.objects.set(varName, entry)
          continue
        }

        const evaluated = evaluateEstreeValues(declarator.init, env)
        if (evaluated.values.length > 0 || evaluated.isComplete) {
          env.values.set(varName, evaluated)
        }
      }
    }
  }
}

function collectStaticEnvFromTree(tree: MdxNode): StaticEnv {
  const env = createEmptyEnv()
  const escapedOrMutatedIds = new Set<string>()
  visitAllNodes(tree, (node) => {
    if (node.data?.estree) {
      collectEscapedOrMutatedIdentifiers(node.data.estree, escapedOrMutatedIds)
    }
    if (Array.isArray(node.attributes)) {
      for (const attr of node.attributes) {
        if (attr.data?.estree) {
          collectEscapedOrMutatedIdentifiers(
            attr.data.estree,
            escapedOrMutatedIds
          )
        }
        if (
          attr.value &&
          typeof attr.value === "object" &&
          attr.value.data?.estree
        ) {
          collectEscapedOrMutatedIdentifiers(
            attr.value.data.estree,
            escapedOrMutatedIds
          )
        }
      }
    }
  })

  if (!Array.isArray(tree.children)) return env
  for (const child of tree.children) {
    if (child.type === "mdxjsEsm") {
      collectStaticEnvFromProgram(child.data?.estree, env, escapedOrMutatedIds)
    }
  }
  return env
}

function evaluatePropertyKey(
  prop: EstreeNode,
  env: StaticEnv
): { kind: "exact"; name: string } | { kind: "dynamic" } {
  if (!prop.computed) {
    if (prop.key?.type === "Identifier" && typeof prop.key.name === "string") {
      return { kind: "exact", name: prop.key.name }
    }
    if (prop.key?.type === "Literal" && typeof prop.key.value === "string") {
      return { kind: "exact", name: prop.key.value }
    }
    return { kind: "dynamic" }
  }
  const evaluated = evaluateEstreeValues(prop.key, env)
  if (evaluated.isComplete && evaluated.values.length === 1) {
    return { kind: "exact", name: String(evaluated.values[0]) }
  }
  return { kind: "dynamic" }
}

type InternalAttrState = {
  srcBySpelling: Map<
    string,
    {
      urls: string[]
      exactSingle: boolean
      uncertain: boolean
      patterns: UncertainUrlPattern[]
    }
  >
  srcSetBySpelling: Map<
    string,
    {
      urls: string[]
      exactSingle: boolean
      uncertain: boolean
      patterns: UncertainUrlPattern[]
    }
  >
  spreadSrcUncertain: boolean
  spreadSrcPatterns: UncertainUrlPattern[]
  spreadSrcSetUncertain: boolean
  spreadSrcSetPatterns: UncertainUrlPattern[]
  extraUrls: string[]
}

function createInitialAttrState(): InternalAttrState {
  return {
    srcBySpelling: new Map(),
    srcSetBySpelling: new Map(),
    spreadSrcUncertain: false,
    spreadSrcPatterns: [],
    spreadSrcSetUncertain: false,
    spreadSrcSetPatterns: [],
    extraUrls: [],
  }
}

function cloneAttrState(state: InternalAttrState): InternalAttrState {
  return {
    srcBySpelling: new Map(state.srcBySpelling),
    srcSetBySpelling: new Map(state.srcSetBySpelling),
    spreadSrcUncertain: state.spreadSrcUncertain,
    spreadSrcPatterns: [...state.spreadSrcPatterns],
    spreadSrcSetUncertain: state.spreadSrcSetUncertain,
    spreadSrcSetPatterns: [...state.spreadSrcSetPatterns],
    extraUrls: [...state.extraUrls],
  }
}

function setAttrSlotLiteral(
  state: InternalAttrState,
  attrName: string,
  rawValue: string
): InternalAttrState {
  const next = cloneAttrState(state)
  const lower = attrName.toLowerCase()
  const trimmed = rawValue.trim()

  if (lower === "src") {
    next.srcBySpelling.set(attrName, {
      urls: trimmed ? [trimmed] : [],
      exactSingle: true,
      uncertain: false,
      patterns: [],
    })
    if (attrName === "src") {
      next.spreadSrcUncertain = false
      next.spreadSrcPatterns = []
    }
    return next
  }

  if (lower === "srcset") {
    const parsed = trimmed ? parseSrcSetUrls(trimmed) : []
    const canonicals = [
      ...new Set(parsed.map((u) => canonicalizeReferenceUrl(u))),
    ]
    next.srcSetBySpelling.set(attrName, {
      urls: parsed,
      exactSingle: canonicals.length <= 1,
      uncertain: false,
      patterns: [],
    })
    return next
  }

  return next
}

function applySrcExprToState(
  state: InternalAttrState,
  attrName: string,
  expr: EstreeNode | undefined,
  env: StaticEnv
): InternalAttrState {
  const next = cloneAttrState(state)
  const lower = attrName.toLowerCase()
  const isSrcSet = lower === "srcset"
  const valEval = evaluateEstreeValues(expr, env)
  const extracted = extractStringCandidates(valEval, isSrcSet)
  const patterns = !valEval.isComplete
    ? buildUncertainPatternsFromExpr(expr, env, isSrcSet)
    : []

  const slotMap = isSrcSet ? next.srcSetBySpelling : next.srcBySpelling
  const prevSlot = slotMap.get(attrName)
  slotMap.set(attrName, {
    urls: valEval.isComplete
      ? extracted.urls
      : [...new Set([...(prevSlot?.urls ?? []), ...extracted.urls])],
    exactSingle: valEval.isComplete && extracted.isExactSingleUrl,
    uncertain: !valEval.isComplete,
    patterns,
  })

  if (!isSrcSet && attrName === "src" && valEval.isComplete) {
    next.spreadSrcUncertain = false
    next.spreadSrcPatterns = []
  }

  return next
}

function applyEvaluatedPropToState(
  state: InternalAttrState,
  attrName: string,
  valEval: EstreeValueEval
): InternalAttrState {
  const next = cloneAttrState(state)
  const lower = attrName.toLowerCase()
  const isSrcSet = lower === "srcset"
  const extracted = extractStringCandidates(valEval, isSrcSet)
  const slotMap = isSrcSet ? next.srcSetBySpelling : next.srcBySpelling
  const prevSlot = slotMap.get(attrName)
  slotMap.set(attrName, {
    urls: valEval.isComplete
      ? extracted.urls
      : [...new Set([...(prevSlot?.urls ?? []), ...extracted.urls])],
    // Values read via an external identifier object spread are NEVER treated as
    // safe to auto-remove.
    exactSingle: false,
    uncertain: !valEval.isComplete,
    patterns: !valEval.isComplete ? [{ kind: "any" }] : [],
  })
  if (!isSrcSet && attrName === "src" && valEval.isComplete) {
    next.spreadSrcUncertain = false
    next.spreadSrcPatterns = []
  }
  return next
}

function markUnknownSpread(state: InternalAttrState): InternalAttrState {
  const next = cloneAttrState(state)
  next.spreadSrcUncertain = true
  next.spreadSrcPatterns = [{ kind: "any" }]
  next.spreadSrcSetUncertain = true
  next.spreadSrcSetPatterns = [{ kind: "any" }]
  return next
}

function mergeBranchStates(
  a: InternalAttrState,
  b: InternalAttrState
): InternalAttrState {
  const merged = createInitialAttrState()

  const mergeMaps = (
    m1: InternalAttrState["srcBySpelling"],
    m2: InternalAttrState["srcBySpelling"],
    out: InternalAttrState["srcBySpelling"]
  ) => {
    const keys = new Set([...m1.keys(), ...m2.keys()])
    for (const k of keys) {
      const s1 = m1.get(k)
      const s2 = m2.get(k)
      out.set(k, {
        urls: [...new Set([...(s1?.urls ?? []), ...(s2?.urls ?? [])])],
        exactSingle: false,
        uncertain: Boolean(s1?.uncertain || s2?.uncertain),
        patterns: dedupeUncertainPatterns([
          ...(s1?.patterns ?? []),
          ...(s2?.patterns ?? []),
        ]),
      })
    }
  }

  mergeMaps(a.srcBySpelling, b.srcBySpelling, merged.srcBySpelling)
  mergeMaps(a.srcSetBySpelling, b.srcSetBySpelling, merged.srcSetBySpelling)
  merged.spreadSrcUncertain = a.spreadSrcUncertain || b.spreadSrcUncertain
  merged.spreadSrcPatterns = dedupeUncertainPatterns([
    ...a.spreadSrcPatterns,
    ...b.spreadSrcPatterns,
  ])
  merged.spreadSrcSetUncertain =
    a.spreadSrcSetUncertain || b.spreadSrcSetUncertain
  merged.spreadSrcSetPatterns = dedupeUncertainPatterns([
    ...a.spreadSrcSetPatterns,
    ...b.spreadSrcSetPatterns,
  ])
  merged.extraUrls = [...new Set([...a.extraUrls, ...b.extraUrls])]
  return merged
}

function finalizeImgState(
  tagKind: ResolvedImageTagKind,
  hasChildren: boolean,
  state: InternalAttrState
): JsxImgSrcInfo {
  const srcUrls: string[] = []
  const srcSetUrls: string[] = []
  let hasUncertainSrc = state.spreadSrcUncertain || state.spreadSrcSetUncertain
  const uncertainPatterns: UncertainUrlPattern[] = [
    ...state.spreadSrcPatterns,
    ...state.spreadSrcSetPatterns,
  ]

  let allSlotsExactSingle = true
  for (const slot of state.srcBySpelling.values()) {
    for (const u of slot.urls) srcUrls.push(u)
    if (!slot.exactSingle) allSlotsExactSingle = false
    if (slot.uncertain) {
      hasUncertainSrc = true
      uncertainPatterns.push(...slot.patterns)
    }
  }
  for (const slot of state.srcSetBySpelling.values()) {
    for (const u of slot.urls) srcSetUrls.push(u)
    if (!slot.exactSingle) allSlotsExactSingle = false
    if (slot.uncertain) {
      hasUncertainSrc = true
      uncertainPatterns.push(...slot.patterns)
    }
  }

  const hasSpellingConflict =
    state.srcBySpelling.size > 1 || state.srcSetBySpelling.size > 1

  const allUrls = [...new Set([...srcUrls, ...srcSetUrls, ...state.extraUrls])]
  const finalPatterns = hasUncertainSrc
    ? dedupeUncertainPatterns(
        uncertainPatterns.length > 0 ? uncertainPatterns : [{ kind: "any" }]
      )
    : []

  let removableUrl: string | null = null
  if (
    tagKind.kind !== "none" &&
    tagKind.removable &&
    !hasChildren &&
    !hasUncertainSrc &&
    !hasSpellingConflict &&
    allSlotsExactSingle &&
    state.extraUrls.length === 0 &&
    allUrls.length > 0
  ) {
    const distinctCanonicals = [
      ...new Set(allUrls.map((u) => canonicalizeReferenceUrl(u))),
    ]
    if (distinctCanonicals.length === 1) {
      removableUrl = allUrls[0]!
    }
  }

  return {
    urls: allUrls,
    removableUrl,
    hasUncertainSrc,
    uncertainPatterns: finalPatterns,
  }
}

function applySpreadExpressionToImgState(
  expr: EstreeNode | null | undefined,
  state: InternalAttrState,
  env: StaticEnv
): InternalAttrState {
  if (!expr || typeof expr !== "object") {
    return markUnknownSpread(state)
  }

  if (
    expr.type === "Identifier" &&
    typeof expr.name === "string" &&
    !env.shadowed.has(expr.name)
  ) {
    const objEntry = env.objects.get(expr.name)
    if (objEntry) {
      let next = cloneAttrState(state)
      for (const [key, valEval] of objEntry.props.entries()) {
        const lower = key.toLowerCase()
        if (lower === "src" || lower === "srcset") {
          next = applyEvaluatedPropToState(next, key, valEval)
        }
      }
      if (objEntry.hasDynamicOverride) {
        const extraSrc = extractStringCandidates(
          {
            values: objEntry.dynamicValues,
            isExactSingle: false,
            isComplete: false,
          },
          false
        ).urls
        const extraSrcSet = extractStringCandidates(
          {
            values: objEntry.dynamicValues,
            isExactSingle: false,
            isComplete: false,
          },
          true
        ).urls
        next.extraUrls = [
          ...new Set([...next.extraUrls, ...extraSrc, ...extraSrcSet]),
        ]
        next = markUnknownSpread(next)
      }
      return next
    }
    return markUnknownSpread(state)
  }

  if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
    let next = state
    for (const prop of expr.properties) {
      if (prop.type === "SpreadElement") {
        next = applySpreadExpressionToImgState(prop.argument, next, env)
        continue
      }
      if (prop.type === "Property") {
        const keyInfo = evaluatePropertyKey(prop, env)
        if (keyInfo.kind === "dynamic") {
          const valEval = evaluateEstreeValues(
            prop.value as EstreeNode | undefined,
            env
          )
          const extraSrc = extractStringCandidates(valEval, false).urls
          const extraSrcSet = extractStringCandidates(valEval, true).urls
          next = markUnknownSpread(next)
          next.extraUrls = [
            ...new Set([...next.extraUrls, ...extraSrc, ...extraSrcSet]),
          ]
          continue
        }
        const lowerKey = keyInfo.name.toLowerCase()
        if (lowerKey === "src" || lowerKey === "srcset") {
          next = applySrcExprToState(
            next,
            keyInfo.name,
            prop.value as EstreeNode | undefined,
            env
          )
        }
      }
    }
    return next
  }

  if (expr.type === "ConditionalExpression") {
    const testEval = evaluateEstreeValues(expr.test, env)
    if (testEval.isComplete && testEval.values.length === 1) {
      const chosen = Boolean(testEval.values[0])
        ? applySpreadExpressionToImgState(
            expr.consequent as EstreeNode | undefined,
            state,
            env
          )
        : applySpreadExpressionToImgState(expr.alternate, state, env)
      return mergeBranchStates(chosen, chosen)
    }
    const cons = applySpreadExpressionToImgState(
      expr.consequent as EstreeNode | undefined,
      state,
      env
    )
    const alt = applySpreadExpressionToImgState(expr.alternate, state, env)
    return mergeBranchStates(cons, alt)
  }

  if (expr.type === "LogicalExpression") {
    const leftEval = evaluateEstreeValues(expr.left, env)
    if (leftEval.isComplete && leftEval.values.length === 1) {
      const lv = leftEval.values[0]
      if (expr.operator === "&&") {
        const res = lv
          ? applySpreadExpressionToImgState(expr.right, state, env)
          : state
        return mergeBranchStates(res, res)
      }
      if (expr.operator === "||") {
        const res = lv
          ? applySpreadExpressionToImgState(expr.left, state, env)
          : applySpreadExpressionToImgState(expr.right, state, env)
        return mergeBranchStates(res, res)
      }
      if (expr.operator === "??") {
        const res =
          lv !== null && lv !== undefined
            ? applySpreadExpressionToImgState(expr.left, state, env)
            : applySpreadExpressionToImgState(expr.right, state, env)
        return mergeBranchStates(res, res)
      }
    }
    const left = applySpreadExpressionToImgState(expr.left, state, env)
    const right = applySpreadExpressionToImgState(expr.right, state, env)
    return mergeBranchStates(mergeBranchStates(state, left), right)
  }

  if (
    expr.type === "SequenceExpression" &&
    Array.isArray(expr.expressions) &&
    expr.expressions.length > 0
  ) {
    const res = applySpreadExpressionToImgState(
      expr.expressions[expr.expressions.length - 1],
      state,
      env
    )
    return mergeBranchStates(res, res)
  }

  return markUnknownSpread(state)
}

function inspectJsxImgSrc(node: MdxNode, env: StaticEnv): JsxImgSrcInfo {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    !Array.isArray(node.attributes)
  ) {
    return {
      urls: [],
      removableUrl: null,
      hasUncertainSrc: false,
      uncertainPatterns: [],
    }
  }

  const tagKind = resolveJsxImageTagKind(node.name, env, "mdxElement")
  if (tagKind.kind === "none") {
    return {
      urls: [],
      removableUrl: null,
      hasUncertainSrc: false,
      uncertainPatterns: [],
    }
  }

  let state = createInitialAttrState()

  for (const attr of node.attributes) {
    if (attr.type === "mdxJsxAttribute" && typeof attr.name === "string") {
      const lowerAttr = attr.name.toLowerCase()
      if (lowerAttr !== "src" && lowerAttr !== "srcset") continue

      if (typeof attr.value === "string") {
        state = setAttrSlotLiteral(state, attr.name, attr.value)
        continue
      }

      if (
        attr.value &&
        typeof attr.value === "object" &&
        attr.value.type === "mdxJsxAttributeValueExpression"
      ) {
        const expr = unwrapEstreeExpression(attr.value.data?.estree)
        state = applySrcExprToState(state, attr.name, expr, env)
      }
      continue
    }

    if (attr.type === "mdxJsxExpressionAttribute") {
      const expr = unwrapEstreeExpression(attr.data?.estree)
      state = applySpreadExpressionToImgState(expr, state, env)
    }
  }

  const hasChildren = Array.isArray(node.children) && node.children.length > 0
  return finalizeImgState(tagKind, hasChildren, state)
}

function getJsxTagName(nameNode: string | EstreeNode | undefined): string | null {
  if (!nameNode || typeof nameNode !== "object") return null
  if (nameNode.type === "JSXIdentifier" && typeof nameNode.name === "string") {
    return nameNode.name
  }
  if (nameNode.type === "JSXMemberExpression") {
    const left = getJsxTagName(nameNode.object)
    const right = getJsxTagName(nameNode.property)
    if (left && right) return `${left}.${right}`
  }
  return null
}

function inspectEstreeJsxImgElement(
  jsxEl: EstreeNode,
  env: StaticEnv
): JsxImgSrcInfo {
  const opening = jsxEl.openingElement
  const tagName = opening ? getJsxTagName(opening.name) : null
  if (!opening || opening.type !== "JSXOpeningElement") {
    return {
      urls: [],
      removableUrl: null,
      hasUncertainSrc: false,
      uncertainPatterns: [],
    }
  }

  const tagKind = resolveJsxImageTagKind(tagName, env, "estreeJsx")
  if (tagKind.kind === "none") {
    return {
      urls: [],
      removableUrl: null,
      hasUncertainSrc: false,
      uncertainPatterns: [],
    }
  }

  let state = createInitialAttrState()

  for (const attr of opening.attributes ?? []) {
    if (attr.type === "JSXAttribute") {
      const attrName = getJsxTagName(attr.name)
      if (!attrName) continue
      const lowerAttr = attrName.toLowerCase()
      if (lowerAttr !== "src" && lowerAttr !== "srcset") continue

      const val = attr.value as EstreeNode | undefined
      if (val?.type === "Literal" && typeof val.value === "string") {
        state = setAttrSlotLiteral(state, attrName, val.value)
      } else if (val?.type === "JSXExpressionContainer") {
        state = applySrcExprToState(state, attrName, val.expression, env)
      }
      continue
    }

    if (attr.type === "JSXSpreadAttribute") {
      state = applySpreadExpressionToImgState(attr.argument, state, env)
    }
  }

  const hasChildren = Array.isArray(jsxEl.children) && jsxEl.children.length > 0
  return finalizeImgState(tagKind, hasChildren, state)
}

function collectEstreeNestedImgInfo(
  estree: EstreeNode | undefined,
  env: StaticEnv
): {
  urls: string[]
  hasUncertainSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
} {
  const urls: string[] = []
  let hasUncertainSrc = false
  const uncertainPatterns: UncertainUrlPattern[] = []
  if (!estree || typeof estree !== "object") {
    return { urls, hasUncertainSrc, uncertainPatterns }
  }

  const escapedInEstree = new Set<string>()
  collectEscapedOrMutatedIdentifiers(estree, escapedInEstree)

  const visited = new Set<unknown>()
  const walk = (node: unknown, currentEnv: StaticEnv) => {
    if (!node || typeof node !== "object" || visited.has(node)) return
    visited.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item, currentEnv)
      return
    }
    const rec = node as EstreeNode

    let nextEnv = currentEnv
    if (
      rec.type === "FunctionDeclaration" ||
      rec.type === "FunctionExpression" ||
      rec.type === "ArrowFunctionExpression"
    ) {
      const shadowed = new Set<string>()
      if (rec.id) collectPatternBindingNames(rec.id, shadowed)
      for (const p of rec.params ?? []) {
        collectPatternBindingNames(p, shadowed)
      }
      if (rec.body) {
        collectHoistedVarNames(rec.body, shadowed)
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (rec.type === "BlockStatement" && Array.isArray(rec.body)) {
      // Evaluate local `const` bindings (e.g. `const Picture = "img"`) into a
      // scoped child env while shadowing all non-const / unresolvable local
      // bindings so outer module constants are never mistakenly substituted!
      const blockEnv = cloneStaticEnvForBlock(currentEnv)
      for (const stmt of rec.body) {
        if (
          stmt.type === "VariableDeclaration" &&
          Array.isArray(stmt.declarations)
        ) {
          for (const d of stmt.declarations) {
            const boundNames = new Set<string>()
            collectPatternBindingNames(d.id, boundNames)
            for (const name of boundNames) {
              blockEnv.shadowed.add(name)
              blockEnv.values.delete(name)
              blockEnv.objects.delete(name)
              blockEnv.componentAliases.delete(name)
            }
            if (
              stmt.kind === "const" &&
              d.id?.type === "Identifier" &&
              typeof d.id.name === "string" &&
              d.init
            ) {
              const localName = d.id.name
              if (d.init.type === "ObjectExpression") {
                const entry: StaticObjectEntry = {
                  props: new Map(),
                  hasDynamicOverride: escapedInEstree.has(localName),
                  dynamicValues: [],
                }
                populateObjectEntryFromExpr(d.init, blockEnv, entry)
                blockEnv.shadowed.delete(localName)
                blockEnv.objects.set(localName, entry)
              } else {
                const evalRes = evaluateEstreeValues(d.init, blockEnv)
                if (evalRes.values.length > 0 || evalRes.isComplete) {
                  blockEnv.shadowed.delete(localName)
                  blockEnv.values.set(localName, evalRes)
                }
              }
            }
          }
        } else if (
          (stmt.type === "FunctionDeclaration" ||
            stmt.type === "ClassDeclaration") &&
          stmt.id
        ) {
          const names = new Set<string>()
          collectPatternBindingNames(stmt.id, names)
          for (const n of names) blockEnv.shadowed.add(n)
        }
      }
      nextEnv = blockEnv
    } else if (
      rec.type === "ForStatement" &&
      rec.init?.type === "VariableDeclaration" &&
      Array.isArray(rec.init.declarations)
    ) {
      const shadowed = new Set<string>()
      for (const d of rec.init.declarations) {
        collectPatternBindingNames(d.id, shadowed)
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (
      (rec.type === "ForInStatement" || rec.type === "ForOfStatement") &&
      rec.left
    ) {
      const shadowed = new Set<string>()
      if (
        rec.left.type === "VariableDeclaration" &&
        Array.isArray(rec.left.declarations)
      ) {
        for (const d of rec.left.declarations) {
          collectPatternBindingNames(d.id, shadowed)
        }
      } else {
        collectPatternBindingNames(rec.left, shadowed)
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (rec.type === "CatchClause" && rec.param) {
      const shadowed = new Set<string>()
      collectPatternBindingNames(rec.param, shadowed)
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (rec.type === "SwitchStatement" && Array.isArray(rec.cases)) {
      const shadowed = new Set<string>()
      for (const c of rec.cases) {
        if (Array.isArray(c.consequent)) {
          for (const stmt of c.consequent) {
            if (
              stmt.type === "VariableDeclaration" &&
              Array.isArray(stmt.declarations)
            ) {
              for (const d of stmt.declarations) {
                collectPatternBindingNames(d.id, shadowed)
              }
            }
          }
        }
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (
      (rec.type === "ClassDeclaration" || rec.type === "ClassExpression") &&
      rec.id
    ) {
      const shadowed = new Set<string>()
      collectPatternBindingNames(rec.id, shadowed)
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    }

    if (rec.type === "JSXElement") {
      const info = inspectEstreeJsxImgElement(rec, nextEnv)
      for (const u of info.urls) {
        urls.push(u)
      }
      if (info.hasUncertainSrc) {
        hasUncertainSrc = true
        uncertainPatterns.push(...info.uncertainPatterns)
      }
    }

    for (const key of Object.keys(rec)) {
      if (key === "loc" || key === "start" || key === "end") continue
      const val = (rec as Record<string, unknown>)[key]
      if (val && typeof val === "object") {
        walk(val, nextEnv)
      }
    }
  }

  walk(estree, env)
  return {
    urls,
    hasUncertainSrc,
    uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
  }
}

function collectAllNestedEstreeImgInfo(
  node: MdxNode,
  env: StaticEnv
): {
  urls: string[]
  hasUncertainSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
} {
  const urls: string[] = []
  let hasUncertainSrc = false
  const uncertainPatterns: UncertainUrlPattern[] = []

  const merge = (estree: EstreeNode | undefined) => {
    if (!estree) return
    const info = collectEstreeNestedImgInfo(estree, env)
    for (const u of info.urls) urls.push(u)
    if (info.hasUncertainSrc) {
      hasUncertainSrc = true
      uncertainPatterns.push(...info.uncertainPatterns)
    }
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

  return {
    urls,
    hasUncertainSrc,
    uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
  }
}

// ---------------------------------------------------------------------------
// Tier 1 (MDX container recovery) + Tier 2 (CommonMark+GFM+Math+MDX O(N) fallback)
// ---------------------------------------------------------------------------

function tryRecoverMdxByClosingTags(source: string): MdxNode | null {
  let candidate = source
  for (let i = 0; i < MAX_MDX_RECOVERY_ATTEMPTS; i += 1) {
    try {
      return parseMdxTree(candidate) as MdxNode
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const match = /Expected a closing tag for `<([A-Za-z][A-Za-z0-9._-]*)>`/.exec(
        msg
      )
      if (!match?.[1]) {
        return null
      }
      candidate = `${candidate}\n</${match[1]}>`
    }
  }
  return null
}

function neutralizeStandaloneWrapperTags(source: string): string {
  return source.replace(
    STANDALONE_NON_IMG_TAG_LINE_RE,
    (_full, prefix: string, tagPart: string) =>
      prefix + " ".repeat(tagPart.length)
  )
}

function extractFencedSubRangesFromCodeBlock(
  text: string,
  baseStart: number
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  let pos = 0
  let openFence: { char: "`" | "~"; length: number; start: number } | null =
    null

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos)
    const lineEnd = nl === -1 ? text.length : nl + 1
    const rawLine = text.slice(pos, nl === -1 ? text.length : nl)
    const stripped = rawLine
      .replace(/^(?:[ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+))+/g, "")
      .trimStart()

    if (openFence) {
      const closeMatch = /^(`{3,}|~{3,})[ \t\r]*$/.exec(stripped)
      if (
        closeMatch &&
        closeMatch[1]![0] === openFence.char &&
        closeMatch[1]!.length >= openFence.length
      ) {
        ranges.push({
          start: baseStart + openFence.start,
          end: baseStart + lineEnd,
        })
        openFence = null
      }
    } else {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(stripped)
      if (openMatch) {
        const marker = openMatch[1]!
        const info = openMatch[2] ?? ""
        const char = marker[0] as "`" | "~"
        if (char === "~" || !info.includes("`")) {
          openFence = { char, length: marker.length, start: pos }
        }
      }
    }
    pos = lineEnd
  }

  if (openFence) {
    ranges.push({
      start: baseStart + openFence.start,
      end: baseStart + text.length,
    })
  }
  return ranges
}

function mergeRanges(
  ranges: Array<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  if (ranges.length <= 1) return ranges
  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = [ranges[0]!]
  for (let i = 1; i < ranges.length; i += 1) {
    const cur = ranges[i]!
    const prev = merged[merged.length - 1]!
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end
    } else {
      merged.push(cur)
    }
  }
  return merged
}

function findMarkdownCodeRanges(
  source: string,
  options?: { fencesOnly?: boolean }
): Array<{ start: number; end: number }> {
  const neutralized = neutralizeStandaloneWrapperTags(source)
  const tree = commonMarkFallbackParser.parse(neutralized) as MdxNode
  const ranges: Array<{ start: number; end: number }> = []

  visitAllNodes(tree, (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined || start >= end) return

    if (node.type === "inlineCode") {
      if (!options?.fencesOnly) {
        ranges.push({ start, end })
      }
      return
    }

    if (node.type === "code") {
      const raw = neutralized.slice(start, end)
      const firstLine = raw.split(/\r?\n/, 1)[0] ?? ""
      // Strip ONLY real container prefixes (`>`, `- `, `1. `), preserving raw
      // 4-space indentation so indented code blocks starting with `~~~` are
      // properly split into genuine fenced sub-ranges!
      const afterContainer = firstLine.replace(
        /^(?:[ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+))+/g,
        ""
      )
      const leadingIndent = afterContainer.match(/^[ \t]*/)?.[0] ?? ""
      const indentSpaces = leadingIndent.replace(/\t/g, "    ").length
      const strippedFirst = afterContainer.trimStart()

      if (/^(?:`{3,}|~{3,})/.test(strippedFirst)) {
        if (indentSpaces >= 4) {
          for (const sub of extractFencedSubRangesFromCodeBlock(raw, start)) {
            ranges.push(sub)
          }
        } else {
          ranges.push({ start, end })
        }
      }
    }
  })

  return mergeRanges(ranges)
}

function isOffsetInsideRanges(
  offset: number,
  ranges: Array<{ start: number; end: number }>
): boolean {
  for (const r of ranges) {
    if (offset < r.start) return false
    if (offset >= r.start && offset < r.end) return true
  }
  return false
}

function maskRangePreservingStructure(
  source: string,
  start: number,
  end: number
): string {
  const slice = source.slice(start, end)
  let masked = ""
  let lineIndex = 0
  let i = 0
  while (i < slice.length) {
    if (lineIndex > 0) {
      const qMatch = /^[ \t]*(?:>[ \t]?)+/.exec(slice.slice(i))
      if (qMatch) {
        masked += qMatch[0]
        i += qMatch[0].length
      }
    }
    while (i < slice.length) {
      const ch = slice[i]!
      if (ch === "\n") {
        masked += "\n"
        i += 1
        lineIndex += 1
        break
      }
      if (ch === "\r") {
        masked += "\r"
        i += 1
        continue
      }
      masked += " "
      i += 1
    }
  }
  return source.slice(0, start) + masked + source.slice(end)
}

function applyMaskedRanges(
  source: string,
  ranges: Array<{ start: number; end: number }>
): string {
  let out = source
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const r = ranges[i]!
    out = maskRangePreservingStructure(out, r.start, r.end)
  }
  return out
}

function countQuoteDepthBeforeOffset(source: string, offset: number): number {
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1
  let rest = source.slice(lineStart, offset)
  let depth = 0
  while (true) {
    const qMatch = /^[ \t]*>[ \t]?/.exec(rest)
    if (qMatch) {
      depth += 1
      rest = rest.slice(qMatch[0].length)
      continue
    }
    const lMatch = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(rest)
    if (lMatch) {
      rest = rest.slice(lMatch[0].length)
      continue
    }
    break
  }
  return depth
}

function buildUnquotedTagSlice(
  source: string,
  start: number
): { text: string; map: number[] } {
  const quoteDepth = countQuoteDepthBeforeOffset(source, start)
  const chars: string[] = []
  const map: number[] = []

  let pos = start
  let lineCount = 0
  const maxEnd = Math.min(source.length, start + MAX_TAG_LOOKAHEAD_CHARS)

  while (pos < maxEnd && lineCount < MAX_TAG_LOOKAHEAD_LINES) {
    if (lineCount > 0 && quoteDepth > 0) {
      let cur = pos
      let stripped = 0
      while (stripped < quoteDepth && cur < maxEnd) {
        const rest = source.slice(cur, Math.min(maxEnd, cur + 32))
        const qMatch = /^[ \t]*>[ \t]?/.exec(rest)
        if (!qMatch) break
        cur += qMatch[0].length
        stripped += 1
      }
      if (stripped < quoteDepth) {
        const lineEnd = source.indexOf("\n", cur)
        const lineRest = source.slice(
          cur,
          lineEnd === -1 ? maxEnd : Math.min(lineEnd, maxEnd)
        )
        if (/^[ \t\r]*$/.test(lineRest)) {
          break
        }
      }
      pos = cur
    }

    while (pos < maxEnd) {
      const ch = source[pos]!
      chars.push(ch)
      map.push(pos)
      pos += 1
      if (ch === "\n") {
        lineCount += 1
        break
      }
    }
  }

  return { text: chars.join(""), map }
}

function parseStandaloneJsxImageTagAt(
  source: string,
  start: number,
  env: StaticEnv
):
  | {
      ok: true
      end: number
      urls: string[]
      hasUncertainSrc: boolean
      uncertainPatterns: UncertainUrlPattern[]
    }
  | { ok: false } {
  const { text, map } = buildUnquotedTagSlice(source, start)
  const needsExprWrapper = /^<(?:\s|\/\*|\/\/)/.test(text)

  let gtCursor = 1
  let trials = 0
  while (gtCursor < text.length && trials < MAX_TAG_GT_TRIALS) {
    const gtPos = text.indexOf(">", gtCursor)
    if (gtPos === -1) break
    gtCursor = gtPos + 1
    trials += 1

    const candidate = text.slice(0, gtPos + 1)
    const selfClosing = /\/\s*>$/.test(candidate)
      ? candidate
      : `${candidate.slice(0, -1)} />`

    const attempts = needsExprWrapper
      ? [`{${selfClosing}}`]
      : [selfClosing, `{${selfClosing}}`]

    for (const attemptSource of attempts) {
      try {
        const tagTree = parseMdxTree(attemptSource) as MdxNode
        const urls: string[] = []
        let hasUncertainSrc = false
        const uncertainPatterns: UncertainUrlPattern[] = []
        let foundImageElement = false

        visitAllNodes(tagTree, (node) => {
          if (
            node.type === "mdxJsxFlowElement" ||
            node.type === "mdxJsxTextElement"
          ) {
            const tagKind = resolveJsxImageTagKind(node.name, env, "mdxElement")
            if (tagKind.kind !== "none") {
              foundImageElement = true
              const jsxInfo = inspectJsxImgSrc(node, env)
              for (const u of jsxInfo.urls) urls.push(u)
              if (jsxInfo.hasUncertainSrc) {
                hasUncertainSrc = true
                uncertainPatterns.push(...jsxInfo.uncertainPatterns)
              }
            }
          }
          const nested = collectAllNestedEstreeImgInfo(node, env)
          if (nested.urls.length > 0 || nested.hasUncertainSrc) {
            foundImageElement = true
          }
          for (const u of nested.urls) urls.push(u)
          if (nested.hasUncertainSrc) {
            hasUncertainSrc = true
            uncertainPatterns.push(...nested.uncertainPatterns)
          }
        })

        if (!foundImageElement && attemptSource.startsWith("{")) {
          const first = tagTree.children?.[0]
          const expr = unwrapEstreeExpression(first?.data?.estree)
          if (
            expr?.type === "JSXElement" &&
            resolveJsxImageTagKind(
              getJsxTagName(expr.openingElement?.name),
              env,
              "estreeJsx"
            ).kind !== "none"
          ) {
            foundImageElement = true
          }
        }

        if (foundImageElement) {
          return {
            ok: true,
            end: map[gtPos]! + 1,
            urls,
            hasUncertainSrc,
            uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
          }
        }
      } catch {
        // Keep searching for the true closing `>`.
      }
    }
  }

  return { ok: false }
}

/**
 * Finds valid MDX `{...}` expressions containing backticks outside fenced code
 * blocks, EXTRACTS any nested JSX images / uncertain patterns from their parsed
 * ESTree BEFORE masking them, so `{<img src={`...`} />}` is never lost while
 * `{"`"}` can never corrupt subsequent Markdown inline-code scanning.
 */
function extractAndMaskMdxExpressionsWithBackticks(
  source: string,
  fenceRanges: Array<{ start: number; end: number }>,
  env: StaticEnv
): {
  masked: string
  urls: string[]
  hasUncertainSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
} {
  const urls: string[] = []
  let hasUncertainSrc = false
  const uncertainPatterns: UncertainUrlPattern[] = []
  if (!source.includes("`")) {
    return { masked: source, urls, hasUncertainSrc, uncertainPatterns }
  }

  const toMask: Array<{ start: number; end: number }> = []
  let i = 0
  while (i < source.length) {
    if (source[i] !== "{" || isOffsetInsideRanges(i, fenceRanges)) {
      i += 1
      continue
    }
    const slice = source.slice(i, Math.min(source.length, i + 1024))
    if (!slice.includes("`")) {
      i += 1
      continue
    }
    let matchedEnd = -1
    let braceCursor = 1
    let trials = 0
    while (braceCursor < slice.length && trials < 32) {
      const closeIdx = slice.indexOf("}", braceCursor)
      if (closeIdx === -1) break
      braceCursor = closeIdx + 1
      trials += 1
      const candidate = slice.slice(0, closeIdx + 1)
      if (!candidate.includes("`")) continue
      try {
        const tree = parseMdxTree(candidate) as MdxNode
        const first = tree.children?.[0]
        if (
          first &&
          (first.type === "mdxFlowExpression" ||
            (first.type === "paragraph" &&
              first.children?.length === 1 &&
              first.children[0]?.type === "mdxTextExpression"))
        ) {
          visitAllNodes(tree, (node) => {
            const nested = collectAllNestedEstreeImgInfo(node, env)
            for (const u of nested.urls) urls.push(u)
            if (nested.hasUncertainSrc) {
              hasUncertainSrc = true
              uncertainPatterns.push(...nested.uncertainPatterns)
            }
          })
          matchedEnd = i + closeIdx + 1
          break
        }
      } catch {
        // Continue searching for matching `}`.
      }
    }
    if (matchedEnd !== -1) {
      toMask.push({ start: i, end: matchedEnd })
      i = matchedEnd
    } else {
      i += 1
    }
  }
  return {
    masked: toMask.length > 0 ? applyMaskedRanges(source, toMask) : source,
    urls,
    hasUncertainSrc,
    uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
  }
}

function collectFallbackStaticEnv(source: string): StaticEnv {
  const env = createEmptyEnv()
  const escapedOrMutated = new Set<string>()
  CONST_DECL_START_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CONST_DECL_START_RE.exec(source)) !== null) {
    if (env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS) break
    const start = match[0].startsWith("\n") ? match.index + 1 : match.index
    // Collect up to the next blank line (handles multi-line `export const\nPicture = "img"`).
    let end = source.indexOf("\n\n", start)
    if (end === -1) end = Math.min(source.length, start + 512)
    const stmtSlice = source.slice(start, Math.min(end, start + 512))
    try {
      const tree = parseMdxTree(stmtSlice) as MdxNode
      for (const child of tree.children ?? []) {
        if (child.type === "mdxjsEsm") {
          collectStaticEnvFromProgram(
            child.data?.estree,
            env,
            escapedOrMutated
          )
        }
      }
    } catch {
      // Try first line alone if block contained trailing syntax.
      const firstNl = stmtSlice.indexOf("\n")
      if (firstNl > 0) {
        try {
          const tree = parseMdxTree(stmtSlice.slice(0, firstNl)) as MdxNode
          for (const child of tree.children ?? []) {
            if (child.type === "mdxjsEsm") {
              collectStaticEnvFromProgram(
                child.data?.estree,
                env,
                escapedOrMutated
              )
            }
          }
        } catch {
          // Ignore incomplete const statements.
        }
      }
    }
  }
  return env
}

function buildFallbackTagStartRegex(env: StaticEnv): RegExp {
  const tagNames = new Set<string>(["img", "mdxbodyimage", "source"])
  for (const [alias] of env.componentAliases.entries()) {
    tagNames.add(alias)
  }
  for (const [name, val] of env.values.entries()) {
    if (val.values.some((v) => v === "img" || v === "source")) {
      tagNames.add(name)
    }
  }
  for (const [objName, entry] of env.objects.entries()) {
    for (const [propName, val] of entry.props.entries()) {
      if (
        entry.hasDynamicOverride ||
        val.values.some((v) => v === "img" || v === "source")
      ) {
        tagNames.add(`${objName}.${propName}`)
      }
    }
  }
  const alternation = [...tagNames]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|")
  return new RegExp(
    `<(?:\\s|\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*\\n)*(?:${alternation})(?=[\\s/>{]|\\/\\*|\\/\\/)`,
    "gi"
  )
}

function extractRawHtmlImgUrls(text: string): string[] {
  const urls: string[] = []
  HTML_IMG_SRC_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HTML_IMG_SRC_RE.exec(text)) !== null) {
    const src = decodeHtmlCharacterReferences(
      m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? ""
    ).trim()
    if (src) urls.push(src)
  }
  HTML_IMG_SRCSET_RE.lastIndex = 0
  while ((m = HTML_IMG_SRCSET_RE.exec(text)) !== null) {
    const raw = decodeHtmlCharacterReferences(
      m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? ""
    ).trim()
    for (const u of parseSrcSetUrls(raw)) {
      if (u) urls.push(u)
    }
  }
  return urls
}

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1
  }
  return count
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

function extractFromMdxTree(tree: MdxNode): {
  references: MediaReference[]
  hasDynamicImgSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
} {
  const definitions = collectDefinitions(tree)
  const env = collectStaticEnvFromTree(tree)
  const references = new Map<string, MediaReference>()
  let hasDynamicImgSrc = false
  const uncertainPatterns: UncertainUrlPattern[] = []

  visitAllNodes(tree, (node) => {
    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      const ownInfo = inspectJsxImgSrc(node, env)
      if (ownInfo.hasUncertainSrc) {
        hasDynamicImgSrc = true
        uncertainPatterns.push(...ownInfo.uncertainPatterns)
      }
      const nestedInfo = collectAllNestedEstreeImgInfo(node, env)
      if (nestedInfo.hasUncertainSrc) {
        hasDynamicImgSrc = true
        uncertainPatterns.push(...nestedInfo.uncertainPatterns)
      }
    } else if (
      node.type === "mdxjsEsm" ||
      node.type === "mdxFlowExpression" ||
      node.type === "mdxTextExpression"
    ) {
      const nestedInfo = collectAllNestedEstreeImgInfo(node, env)
      if (nestedInfo.hasUncertainSrc) {
        hasDynamicImgSrc = true
        uncertainPatterns.push(...nestedInfo.uncertainPatterns)
      }
    }

    const urls = getNodeImageUrls(node, definitions, env)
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
    uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
  }
}

function analyzeFallbackMdx(source: string): {
  references: MediaReference[]
  hasUncertainImgSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
  nonCodeSource: string
} {
  // Tier 1: Recover unclosed JSX containers (`<div>`, `<section>`, etc.) via
  // the real MDX parser in ONE pass!
  const recoveredTree = tryRecoverMdxByClosingTags(source)
  if (recoveredTree) {
    const extracted = extractFromMdxTree(recoveredTree)
    const codeRanges: Array<{ start: number; end: number }> = []
    visitAllNodes(recoveredTree, (node) => {
      if (node.type !== "code" && node.type !== "inlineCode") return
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start === undefined || end === undefined || start >= source.length) {
        return
      }
      codeRanges.push({ start, end: Math.min(end, source.length) })
    })
    const nonCodeSource = applyMaskedRanges(source, mergeRanges(codeRanges))
    const mergedRefs = new Map<string, MediaReference>(
      extracted.references.map((r) => [r.url, { ...r }])
    )
    if (nonCodeSource.includes("![")) {
      const unquoted = nonCodeSource.replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
      const decoded = decodeHtmlCharacterReferences(unquoted)
      for (const candidate of decoded !== unquoted
        ? [unquoted, decoded]
        : [unquoted]) {
        MULTILINE_MD_DEF_RE.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = MULTILINE_MD_DEF_RE.exec(candidate)) !== null) {
          const url = decodeHtmlCharacterReferences(
            match[1] ?? match[2] ?? ""
          ).trim()
          if (url && !mergedRefs.has(url)) {
            mergedRefs.set(url, { url, count: 1 })
          }
        }
      }
    }
    return {
      references: [...mergedRefs.values()],
      hasUncertainImgSrc: extracted.hasDynamicImgSrc,
      uncertainPatterns: extracted.uncertainPatterns,
      nonCodeSource,
    }
  }

  // Tier 2: O(N) CommonMark+GFM+Math+MDX fallback for genuinely broken JSX / raw HTML.
  let working = source
  let fenceRanges = findMarkdownCodeRanges(working, { fencesOnly: true })
  const preEnv = collectFallbackStaticEnv(
    applyMaskedRanges(working, fenceRanges)
  )

  const references = new Map<string, MediaReference>()
  let hasUncertainImgSrc = false
  const uncertainPatterns: UncertainUrlPattern[] = []

  const recordUrl = (url: string) => {
    const trimmed = url.trim()
    if (!trimmed) return
    const existing = references.get(trimmed)
    if (existing) {
      existing.count += 1
    } else {
      references.set(trimmed, { url: trimmed, count: 1 })
    }
  }

  // Extract images from AND mask valid `{...}` MDX expressions containing
  // backticks BEFORE inline-code detection so `{<img src={`...`} />}` is
  // extracted while `{"`"}` never swallows subsequent Markdown images!
  const exprScan = extractAndMaskMdxExpressionsWithBackticks(
    working,
    fenceRanges,
    preEnv
  )
  working = exprScan.masked
  for (const u of exprScan.urls) {
    const decoded = decodeHtmlCharacterReferences(u).trim()
    if (decoded) recordUrl(decoded)
  }
  if (exprScan.hasUncertainSrc) {
    hasUncertainImgSrc = true
    uncertainPatterns.push(...exprScan.uncertainPatterns)
  }

  const initialInlineCodeRanges = findMarkdownCodeRanges(working)
  const tagStartRe = buildFallbackTagStartRegex(preEnv)

  // Phase 1: Single left-to-right scan for standalone JSX/HTML image tags & aliases.
  tagStartRe.lastIndex = 0
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = tagStartRe.exec(working)) !== null) {
    const start = tagMatch.index
    if (
      isOffsetInsideRanges(start, fenceRanges) ||
      isOffsetInsideRanges(start, initialInlineCodeRanges)
    ) {
      continue
    }

    const parsedTag = parseStandaloneJsxImageTagAt(source, start, preEnv)
    if (parsedTag.ok) {
      for (const u of parsedTag.urls) {
        const decoded = decodeHtmlCharacterReferences(u).trim()
        if (decoded) recordUrl(decoded)
      }
      if (parsedTag.hasUncertainSrc) {
        hasUncertainImgSrc = true
        uncertainPatterns.push(...parsedTag.uncertainPatterns)
      }

      const rawSlice = source.slice(start, parsedTag.end)
      working = maskRangePreservingStructure(working, start, parsedTag.end)
      if (
        rawSlice.includes("\n") &&
        (rawSlice.includes("~~~") || rawSlice.includes("```"))
      ) {
        fenceRanges = findMarkdownCodeRanges(working, { fencesOnly: true })
      }
      tagStartRe.lastIndex = parsedTag.end
    } else {
      const tagEndIdx = source.indexOf(">", start + 1)
      const fallbackSlice = source.slice(
        start,
        tagEndIdx !== -1 && tagEndIdx - start <= 2048
          ? tagEndIdx + 1
          : Math.min(source.length, start + 2048)
      )
      const rawUrls = extractRawHtmlImgUrls(fallbackSlice)
      for (const u of rawUrls) {
        recordUrl(u)
      }
      const hasSrcAttr = /\bsrc\s*=/i.test(fallbackSlice)
      const hasSrcSetAttr = /\bsrcset\s*=/i.test(fallbackSlice)
      const hasDynamicBrace = fallbackSlice.includes("{")
      const unclosedTag = tagEndIdx === -1
      if (
        rawUrls.length === 0 ||
        hasDynamicBrace ||
        unclosedTag ||
        (hasSrcAttr && hasSrcSetAttr && rawUrls.length < 2)
      ) {
        hasUncertainImgSrc = true
        uncertainPatterns.push({ kind: "any" })
      }
    }
  }

  // Phase 2: Compute final Markdown code ranges ONCE after all JSX tags/expressions are masked.
  const finalCodeRanges = findMarkdownCodeRanges(working)
  const nonCodeSource = applyMaskedRanges(source, finalCodeRanges)
  const nonCodeWorking = applyMaskedRanges(working, finalCodeRanges)
  const neutralizedForTree = neutralizeStandaloneWrapperTags(nonCodeWorking)
  const tree = commonMarkFallbackParser.parse(neutralizedForTree) as MdxNode
  const definitions = collectDefinitions(tree)

  let hasHtmlImageMarker = false

  visitAllNodes(tree, (node) => {
    const directUrls = getNodeImageUrls(node, definitions, preEnv)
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
          for (const src of extractRawHtmlImgUrls(text)) {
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

  const unquotedNonCode = nonCodeWorking.replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
  const decodedUnquoted = decodeHtmlCharacterReferences(unquotedNonCode)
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

  return {
    references: [...references.values()],
    hasUncertainImgSrc,
    uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
    nonCodeSource,
  }
}

export function stripExcludedCodeRanges(source: string): string {
  return analyzeFallbackMdx(source).nonCodeSource
}

export function extractFallbackImageReferencesDetailed(source: string): {
  references: MediaReference[]
  hasUncertainImgSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
} {
  const res = analyzeFallbackMdx(source)
  return {
    references: res.references,
    hasUncertainImgSrc: res.hasUncertainImgSrc,
    uncertainPatterns: res.uncertainPatterns,
  }
}

export function extractFallbackImageReferences(
  source: string
): MediaReference[] {
  return analyzeFallbackMdx(source).references
}

// ---------------------------------------------------------------------------
// Primary MDX AST extraction & safe rewriting
// ---------------------------------------------------------------------------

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

function getNodeImageUrls(
  node: MdxNode,
  definitions: Map<string, string>,
  env: StaticEnv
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
    const own = inspectJsxImgSrc(node, env).urls
    const nested = collectAllNestedEstreeImgInfo(node, env).urls
    return nested.length > 0 ? [...own, ...nested] : own
  }

  if (
    node.type === "mdxjsEsm" ||
    node.type === "mdxFlowExpression" ||
    node.type === "mdxTextExpression"
  ) {
    return collectAllNestedEstreeImgInfo(node, env).urls
  }

  if (node.type === "html" && typeof node.value === "string") {
    return extractRawHtmlImgUrls(node.value)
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

function matchesTargetUrl(
  candidateUrl: string,
  targetCanonical: string
): boolean {
  return canonicalizeReferenceUrl(candidateUrl) === targetCanonical
}

function pictureAncestorHasOtherSources(
  ancestors: MdxNode[],
  env: StaticEnv,
  targetCanonical: string
): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i]!
    if (
      (ancestor.type === "mdxJsxFlowElement" ||
        ancestor.type === "mdxJsxTextElement") &&
      isPictureTagName(ancestor.name, env)
    ) {
      let hasOtherOrUncertain = false
      visitAllNodes(ancestor, (desc) => {
        if (hasOtherOrUncertain) return
        if (
          desc.type === "mdxJsxFlowElement" ||
          desc.type === "mdxJsxTextElement"
        ) {
          const kind = resolveJsxImageTagKind(desc.name, env, "mdxElement")
          if (kind.kind === "source") {
            const info = inspectJsxImgSrc(desc, env)
            if (
              info.hasUncertainSrc ||
              info.urls.some((u) => !matchesTargetUrl(u, targetCanonical))
            ) {
              hasOtherOrUncertain = true
            }
          }
        }
        const nested = collectAllNestedEstreeImgInfo(desc, env)
        if (
          nested.hasUncertainSrc ||
          nested.urls.some((u) => !matchesTargetUrl(u, targetCanonical))
        ) {
          hasOtherOrUncertain = true
        }
      })
      if (hasOtherOrUncertain) return true
    }
  }
  return false
}

function isRemovableTargetNode(
  node: MdxNode,
  definitions: Map<string, string>,
  env: StaticEnv,
  ancestors: MdxNode[],
  targetCanonical: string
): boolean {
  if (node.type === "image" && typeof node.url === "string") {
    if (!matchesTargetUrl(node.url, targetCanonical)) return false
    return !pictureAncestorHasOtherSources(ancestors, env, targetCanonical)
  }

  if (
    node.type === "imageReference" &&
    typeof node.identifier === "string"
  ) {
    const resolved = definitions.get(node.identifier.trim().toLowerCase())
    if (!resolved || !matchesTargetUrl(resolved, targetCanonical)) return false
    return !pictureAncestorHasOtherSources(ancestors, env, targetCanonical)
  }

  if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
    const info = inspectJsxImgSrc(node, env)
    if (
      info.removableUrl === null ||
      !matchesTargetUrl(info.removableUrl, targetCanonical)
    ) {
      return false
    }
    return !pictureAncestorHasOtherSources(ancestors, env, targetCanonical)
  }

  return false
}

export function extractImageReferencesDetailed(source: string): {
  references: MediaReference[]
  hasDynamicImgSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
} {
  const tree = parseMdx(source)
  return extractFromMdxTree(tree)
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
  const env = collectStaticEnvFromTree(tree)
  const ranges: Array<{ start: number; end: number }> = []
  let removed = 0
  let hasUnremovableTargetMatch = false

  visitAllNodes(tree, (node, parentNode, ancestors) => {
    const nested = collectAllNestedEstreeImgInfo(node, env)
    if (
      nested.urls.some((u) => matchesTargetUrl(u, targetCanonical)) ||
      nested.uncertainPatterns.some((p) =>
        uncertainPatternMatchesCanonicalUrl(p, targetCanonical)
      )
    ) {
      hasUnremovableTargetMatch = true
      return
    }

    if (node.type === "image" && typeof node.url === "string") {
      if (
        matchesTargetUrl(node.url, targetCanonical) &&
        pictureAncestorHasOtherSources(ancestors, env, targetCanonical)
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
        pictureAncestorHasOtherSources(ancestors, env, targetCanonical)
      ) {
        hasUnremovableTargetMatch = true
        return
      }
    }

    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      const info = inspectJsxImgSrc(node, env)
      const mentionsTarget =
        info.urls.some((u) => matchesTargetUrl(u, targetCanonical)) ||
        info.uncertainPatterns.some((p) =>
          uncertainPatternMatchesCanonicalUrl(p, targetCanonical)
        )
      if (mentionsTarget) {
        if (
          info.removableUrl === null ||
          pictureAncestorHasOtherSources(ancestors, env, targetCanonical)
        ) {
          hasUnremovableTargetMatch = true
          return
        }
      }
    }

    if (
      !isRemovableTargetNode(
        node,
        definitions,
        env,
        ancestors,
        targetCanonical
      )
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
        isRemovableTargetNode(
          child,
          definitions,
          env,
          ancestors,
          targetCanonical
        )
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
      const remainingEnv = collectStaticEnvFromTree(reparsed)
      let remainingMatches = 0
      visitAllNodes(reparsed, (node) => {
        const urls = getNodeImageUrls(node, remainingDefs, remainingEnv)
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

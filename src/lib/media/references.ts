import remarkGfm from "remark-gfm"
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
  body?: EstreeNode[] | EstreeNode
  openingElement?: EstreeNode
  attributes?: EstreeNode[]
  children?: EstreeNode[]
  declarations?: EstreeNode[]
  declaration?: EstreeNode | null
  id?: EstreeNode | null
  params?: EstreeNode[]
  init?: EstreeNode | null
  kind?: string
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

type JsPrimitive = string | number | boolean | null | undefined

type EstreeValueEval = {
  /** All statically enumerable primitive values. */
  values: JsPrimitive[]
  /** True ONLY when expression evaluates to one unambiguous static primitive without identifier/conditional indirection. */
  isExactSingle: boolean
  /** True ONLY when ALL possible runtime outcomes are enumerated in `values` (no unknown values, no truncation). */
  isComplete: boolean
}

type StaticEnv = {
  values: Map<string, EstreeValueEval>
  objects: Map<string, Map<string, EstreeValueEval>>
  shadowed: Set<string>
}

type JsxImgSrcInfo = {
  urls: string[]
  removableUrl: string | null
  hasUncertainSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
}

const IMAGE_SYNTAX_PREFILTER_RE =
  /!\[|<\s*(?:img|mdxbodyimage|source)(?=[\s/>]|$)/i
const IMAGE_TAG_START_RE = /<\s*(?:img|mdxbodyimage|source)(?=[\s/>])/gi
// Standalone non-image HTML open/close wrapper tags on a line (e.g. `<div>`,
// `</div>`, `> <div>`, `- <div>`) are neutralized to spaces of identical length
// before CommonMark parsing so HTML blocks never swallow subsequent Markdown
// fences or paragraphs (MDX disables CommonMark HTML blocks).
const STANDALONE_NON_IMG_TAG_LINE_RE =
  /^([ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+)*)([ \t]*(?:<\/?(?!(?:img|mdxbodyimage|source)(?=[\s/>]))[A-Za-z][A-Za-z0-9._-]*\b[^\r\n>]*>[ \t]*)+)$/gim

// Match real `src=` attribute ONLY when preceded by whitespace or end of a
// quoted attribute value — NEVER after `-` (e.g. `data-src=...`).
const HTML_IMG_SRC_RE =
  /<\s*(?:img|mdxbodyimage|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])src\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)'|([^\s"'=<>`{}]+))/gi
const HTML_IMG_SRCSET_RE =
  /<\s*(?:img|mdxbodyimage|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?(?:[\s"'])srcset\s*=\s*(?:\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\}|"([^"]+)"|'([^']+)')/gi
const ANGLE_BRACKET_URL_RE = /<(https?:\/\/[^<>\r\n]+)>/gi
const RAW_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>()`]+/gi
const MULTILINE_MD_DEF_RE =
  /^[ \t]*\[(?:\\[\s\S]|[^\[\]\\])+\]:[ \t]*\r?\n?[ \t]*(?:<(https?:\/\/[^<>\r\n]+)>|(https?:\/\/[^\s"'<>()`]+))/gm
const CHAR_REF_RE = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g
const URL_BACKSLASH_ESCAPE_RE = /\\([:/._~?#&=+%@-])/g
const STANDALONE_CONST_LINE_RE = /^[ \t]*(?:export[ \t]+)?const[ \t]+[A-Za-z_$][A-Za-z0-9_$]*[ \t]*=.*$/gm

const MAX_CANDIDATE_BRANCHES = 32
const MAX_STATIC_ENV_BINDINGS = 128
const MAX_TAG_LOOKAHEAD_LINES = 64
const MAX_TAG_LOOKAHEAD_CHARS = 16_384
const MAX_TAG_GT_TRIALS = 64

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

const commonMarkFallbackParser = unified().use(remarkParse).use(remarkGfm)

export function mayContainImageSyntax(content: string): boolean {
  return IMAGE_SYNTAX_PREFILTER_RE.test(content)
}

function isImageTagName(name: string | null | undefined): boolean {
  if (!name) return false
  const lower = name.toLowerCase()
  return lower === "img" || name === "MdxBodyImage" || lower === "source"
}

function isRemovableImageTagName(name: string | null | undefined): boolean {
  if (!name) return false
  const lower = name.toLowerCase()
  return lower === "img" || name === "MdxBodyImage"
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

    // Skip optional descriptor up to the next unparenthesized comma.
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

export function uncertainPatternMatchesCanonicalUrl(
  pattern: UncertainUrlPattern,
  canonicalUrl: string
): boolean {
  if (!canonicalUrl) return false
  if (pattern.kind === "any") return true
  if (pattern.kind === "exact") {
    return (
      pattern.canonicalUrl === canonicalUrl ||
      canonicalizeReferenceUrl(decodeHtmlCharacterReferences(pattern.canonicalUrl)) ===
        canonicalUrl
    )
  }
  const prefixes = [pattern.prefix]
  const decoded = decodeHtmlCharacterReferences(pattern.prefix)
  if (decoded !== pattern.prefix) prefixes.push(decoded)
  for (const prefix of prefixes) {
    if (!prefix) return true
    if (
      canonicalUrl.startsWith(prefix) ||
      `${canonicalUrl}/`.startsWith(prefix)
    ) {
      return true
    }
  }
  return false
}

function dedupeUncertainPatterns(
  patterns: UncertainUrlPattern[]
): UncertainUrlPattern[] {
  if (patterns.some((p) => p.kind === "any")) {
    return [{ kind: "any" }]
  }
  const seen = new Set<string>()
  const out: UncertainUrlPattern[] = []
  for (const p of patterns) {
    if (p.kind === "any") return [{ kind: "any" }]
    const key =
      p.kind === "exact" ? `exact:${p.canonicalUrl}` : `prefix:${p.prefix}`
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
    shadowed: new Set(),
  }
}

function withShadowedBindings(env: StaticEnv, names: Iterable<string>): StaticEnv {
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
  const unique = [...new Set(values)]
  if (unique.length > MAX_CANDIDATE_BRANCHES) {
    return {
      values: unique.slice(0, MAX_CANDIDATE_BRANCHES),
      truncated: true,
    }
  }
  return { values: unique, truncated: false }
}

/**
 * Evaluates JS/JSX AST expressions while preserving true JS primitive types
 * (so `1 + 2` evaluates to `3`, `${false}` evaluates to `"false"`, static
 * `false ? "x" : "a"` folds accurately, module `const` bindings resolve, and
 * branch truncation always sets `isComplete: false`).
 */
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
    if (expr.name === "undefined") {
      return { values: [undefined], isExactSingle: true, isComplete: true }
    }
    const bound = env.values.get(expr.name)
    if (bound) {
      // Module const lookup is never marked `isExactSingle` so automatic node
      // removal refuses rewriting expressions bound to external identifiers.
      return {
        values: [...bound.values],
        isExactSingle: false,
        isComplete: bound.isComplete,
      }
    }
    return { values: [], isExactSingle: false, isComplete: false }
  }

  if (
    expr.type === "MemberExpression" &&
    expr.object?.type === "Identifier" &&
    typeof expr.object.name === "string" &&
    !env.shadowed.has(expr.object.name)
  ) {
    const objMap = env.objects.get(expr.object.name)
    if (objMap) {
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
        const val = objMap.get(propName)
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
        ? evaluateEstreeValues(expr.consequent, env)
        : evaluateEstreeValues(expr.alternate, env)
      return {
        values: chosen.values,
        isExactSingle: false,
        isComplete: chosen.isComplete,
      }
    }
    const cons = evaluateEstreeValues(expr.consequent, env)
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

function buildPatternFromStringPrefix(prefix: string): UncertainUrlPattern {
  if (!prefix) return { kind: "any" }
  if (prefix.includes("?") || prefix.includes("#")) {
    return { kind: "exact", canonicalUrl: canonicalizeReferenceUrl(prefix) }
  }
  return { kind: "prefix", prefix }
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
        Boolean(testEval.values[0]) ? expr.consequent : expr.alternate,
        env,
        false
      )
    }
    return dedupeUncertainPatterns([
      ...buildUncertainPatternsFromExpr(expr.consequent, env, false),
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
  const canonicals = [...new Set(parsedUrls.map((u) => canonicalizeReferenceUrl(u)))]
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

function collectStaticEnvFromProgram(
  program: EstreeNode | undefined,
  env: StaticEnv
): void {
  if (!program || !Array.isArray(program.body)) return
  for (const stmt of program.body) {
    if (env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS) return
    const decl =
      stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt
    if (
      decl?.type === "VariableDeclaration" &&
      decl.kind === "const" &&
      Array.isArray(decl.declarations)
    ) {
      for (const declarator of decl.declarations) {
        if (env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS) {
          return
        }
        if (
          declarator.id?.type !== "Identifier" ||
          typeof declarator.id.name !== "string" ||
          !declarator.init
        ) {
          continue
        }
        const varName = declarator.id.name
        if (
          declarator.init.type === "ObjectExpression" &&
          Array.isArray(declarator.init.properties)
        ) {
          const propMap = new Map<string, EstreeValueEval>()
          for (const prop of declarator.init.properties) {
            if (prop.type !== "Property") continue
            const keyInfo = evaluatePropertyKey(prop, env)
            if (keyInfo.kind === "exact") {
              const valEval = evaluateEstreeValues(
                prop.value as EstreeNode | undefined,
                env
              )
              if (valEval.values.length > 0 || valEval.isComplete) {
                propMap.set(keyInfo.name, valEval)
              }
            }
          }
          if (propMap.size > 0) {
            env.objects.set(varName, propMap)
          }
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
  if (!Array.isArray(tree.children)) return env
  for (const child of tree.children) {
    if (child.type === "mdxjsEsm") {
      collectStaticEnvFromProgram(child.data?.estree, env)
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
  srcUrls: string[]
  srcExactSingle: boolean
  srcUncertain: boolean
  srcSetUrls: string[]
  srcSetExactSingle: boolean
  srcSetUncertain: boolean
  uncertainPatterns: UncertainUrlPattern[]
}

function createInitialAttrState(): InternalAttrState {
  return {
    srcUrls: [],
    srcExactSingle: true,
    srcUncertain: false,
    srcSetUrls: [],
    srcSetExactSingle: true,
    srcSetUncertain: false,
    uncertainPatterns: [],
  }
}

function finalizeImgState(
  tagName: string,
  state: InternalAttrState
): JsxImgSrcInfo {
  const allUrls = [...new Set([...state.srcUrls, ...state.srcSetUrls])]
  const hasUncertainSrc = state.srcUncertain || state.srcSetUncertain
  const uncertainPatterns = hasUncertainSrc
    ? dedupeUncertainPatterns(
        state.uncertainPatterns.length > 0
          ? state.uncertainPatterns
          : [{ kind: "any" }]
      )
    : []

  let removableUrl: string | null = null
  if (
    isRemovableImageTagName(tagName) &&
    !hasUncertainSrc &&
    allUrls.length > 0 &&
    (state.srcUrls.length === 0 || state.srcExactSingle) &&
    (state.srcSetUrls.length === 0 || state.srcSetExactSingle)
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
    uncertainPatterns,
  }
}

function applySrcValueToState(
  state: InternalAttrState,
  expr: EstreeNode | undefined,
  env: StaticEnv,
  isSrcSet: boolean
): InternalAttrState {
  const valEval = evaluateEstreeValues(expr, env)
  const extracted = extractStringCandidates(valEval, isSrcSet)
  const nextPatterns = !valEval.isComplete
    ? dedupeUncertainPatterns([
        ...state.uncertainPatterns,
        ...buildUncertainPatternsFromExpr(expr, env, isSrcSet),
      ])
    : state.uncertainPatterns

  if (!isSrcSet) {
    if (valEval.isComplete && extracted.isExactSingleUrl) {
      return {
        ...state,
        srcUrls: extracted.urls,
        srcExactSingle: true,
        srcUncertain: false,
        uncertainPatterns: state.srcSetUncertain ? state.uncertainPatterns : [],
      }
    }
    return {
      ...state,
      srcUrls: valEval.isComplete
        ? extracted.urls
        : [...new Set([...state.srcUrls, ...extracted.urls])],
      srcExactSingle: false,
      srcUncertain: !valEval.isComplete,
      uncertainPatterns: nextPatterns,
    }
  }

  if (valEval.isComplete && extracted.isExactSingleUrl) {
    return {
      ...state,
      srcSetUrls: extracted.urls,
      srcSetExactSingle: true,
      srcSetUncertain: false,
      uncertainPatterns: state.srcUncertain ? state.uncertainPatterns : [],
    }
  }
  return {
    ...state,
    srcSetUrls: valEval.isComplete
      ? extracted.urls
      : [...new Set([...state.srcSetUrls, ...extracted.urls])],
    srcSetExactSingle: false,
    srcSetUncertain: !valEval.isComplete,
    uncertainPatterns: nextPatterns,
  }
}

function mergeBranchStates(
  a: InternalAttrState,
  b: InternalAttrState
): InternalAttrState {
  return {
    srcUrls: [...new Set([...a.srcUrls, ...b.srcUrls])],
    srcExactSingle: false,
    srcUncertain: a.srcUncertain || b.srcUncertain,
    srcSetUrls: [...new Set([...a.srcSetUrls, ...b.srcSetUrls])],
    srcSetExactSingle: false,
    srcSetUncertain: a.srcSetUncertain || b.srcSetUncertain,
    uncertainPatterns: dedupeUncertainPatterns([
      ...a.uncertainPatterns,
      ...b.uncertainPatterns,
    ]),
  }
}

function applySpreadExpressionToImgState(
  expr: EstreeNode | null | undefined,
  state: InternalAttrState,
  env: StaticEnv
): InternalAttrState {
  if (!expr || typeof expr !== "object") {
    return {
      ...state,
      srcExactSingle: false,
      srcSetExactSingle: false,
      srcUncertain: true,
      uncertainPatterns: [{ kind: "any" }],
    }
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
          next = {
            ...next,
            srcUrls: [...new Set([...next.srcUrls, ...extraSrc, ...extraSrcSet])],
            srcExactSingle: false,
            srcSetExactSingle: false,
            srcUncertain: true,
            uncertainPatterns: [{ kind: "any" }],
          }
          continue
        }
        const lowerKey = keyInfo.name.toLowerCase()
        if (lowerKey === "src") {
          next = applySrcValueToState(
            next,
            prop.value as EstreeNode | undefined,
            env,
            false
          )
        } else if (lowerKey === "srcset") {
          next = applySrcValueToState(
            next,
            prop.value as EstreeNode | undefined,
            env,
            true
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
        ? applySpreadExpressionToImgState(expr.consequent, state, env)
        : applySpreadExpressionToImgState(expr.alternate, state, env)
      return {
        ...chosen,
        srcExactSingle: false,
        srcSetExactSingle: false,
      }
    }
    const cons = applySpreadExpressionToImgState(expr.consequent, state, env)
    const alt = applySpreadExpressionToImgState(expr.alternate, state, env)
    return mergeBranchStates(cons, alt)
  }

  if (expr.type === "LogicalExpression") {
    const leftEval = evaluateEstreeValues(expr.left, env)
    if (leftEval.isComplete && leftEval.values.length === 1) {
      const lv = leftEval.values[0]
      if (expr.operator === "&&") {
        return lv
          ? {
              ...applySpreadExpressionToImgState(expr.right, state, env),
              srcExactSingle: false,
              srcSetExactSingle: false,
            }
          : { ...state, srcExactSingle: false, srcSetExactSingle: false }
      }
      if (expr.operator === "||") {
        return lv
          ? {
              ...applySpreadExpressionToImgState(expr.left, state, env),
              srcExactSingle: false,
              srcSetExactSingle: false,
            }
          : {
              ...applySpreadExpressionToImgState(expr.right, state, env),
              srcExactSingle: false,
              srcSetExactSingle: false,
            }
      }
      if (expr.operator === "??") {
        return lv !== null && lv !== undefined
          ? {
              ...applySpreadExpressionToImgState(expr.left, state, env),
              srcExactSingle: false,
              srcSetExactSingle: false,
            }
          : {
              ...applySpreadExpressionToImgState(expr.right, state, env),
              srcExactSingle: false,
              srcSetExactSingle: false,
            }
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
    return {
      ...res,
      srcExactSingle: false,
      srcSetExactSingle: false,
    }
  }

  return {
    ...state,
    srcExactSingle: false,
    srcSetExactSingle: false,
    srcUncertain: true,
    uncertainPatterns: [{ kind: "any" }],
  }
}

function inspectJsxImgSrc(node: MdxNode, env: StaticEnv): JsxImgSrcInfo {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    !isImageTagName(node.name) ||
    !Array.isArray(node.attributes)
  ) {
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
      const isSrcSet = lowerAttr === "srcset"

      if (typeof attr.value === "string") {
        const trimmed = attr.value.trim()
        if (!isSrcSet) {
          state = {
            ...state,
            srcUrls: trimmed ? [trimmed] : [],
            srcExactSingle: true,
            srcUncertain: false,
            uncertainPatterns: state.srcSetUncertain
              ? state.uncertainPatterns
              : [],
          }
        } else {
          const parsed = trimmed ? parseSrcSetUrls(trimmed) : []
          const canonicals = [
            ...new Set(parsed.map((u) => canonicalizeReferenceUrl(u))),
          ]
          state = {
            ...state,
            srcSetUrls: parsed,
            srcSetExactSingle: canonicals.length <= 1,
            srcSetUncertain: false,
            uncertainPatterns: state.srcUncertain
              ? state.uncertainPatterns
              : [],
          }
        }
        continue
      }

      if (
        attr.value &&
        typeof attr.value === "object" &&
        attr.value.type === "mdxJsxAttributeValueExpression"
      ) {
        const expr = unwrapEstreeExpression(attr.value.data?.estree)
        state = applySrcValueToState(state, expr, env, isSrcSet)
      }
      continue
    }

    if (attr.type === "mdxJsxExpressionAttribute") {
      const expr = unwrapEstreeExpression(attr.data?.estree)
      state = applySpreadExpressionToImgState(expr, state, env)
    }
  }

  return finalizeImgState(node.name!, state)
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

function inspectEstreeJsxImgElement(
  jsxEl: EstreeNode,
  env: StaticEnv
): JsxImgSrcInfo {
  const opening = jsxEl.openingElement
  const tagName = opening ? getJsxIdentifierName(opening.name) : null
  if (
    !opening ||
    opening.type !== "JSXOpeningElement" ||
    !isImageTagName(tagName)
  ) {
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
      const attrName = getJsxIdentifierName(attr.name)
      if (!attrName) continue
      const lowerAttr = attrName.toLowerCase()
      if (lowerAttr !== "src" && lowerAttr !== "srcset") continue
      const isSrcSet = lowerAttr === "srcset"

      const val = attr.value as EstreeNode | undefined
      if (val?.type === "Literal" && typeof val.value === "string") {
        const trimmed = val.value.trim()
        if (!isSrcSet) {
          state = {
            ...state,
            srcUrls: trimmed ? [trimmed] : [],
            srcExactSingle: true,
            srcUncertain: false,
            uncertainPatterns: state.srcSetUncertain
              ? state.uncertainPatterns
              : [],
          }
        } else {
          const parsed = trimmed ? parseSrcSetUrls(trimmed) : []
          const canonicals = [
            ...new Set(parsed.map((u) => canonicalizeReferenceUrl(u))),
          ]
          state = {
            ...state,
            srcSetUrls: parsed,
            srcSetExactSingle: canonicals.length <= 1,
            srcSetUncertain: false,
            uncertainPatterns: state.srcUncertain
              ? state.uncertainPatterns
              : [],
          }
        }
      } else if (val?.type === "JSXExpressionContainer") {
        state = applySrcValueToState(state, val.expression, env, isSrcSet)
      }
      continue
    }

    if (attr.type === "JSXSpreadAttribute") {
      state = applySpreadExpressionToImgState(attr.argument, state, env)
    }
  }

  return finalizeImgState(tagName!, state)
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
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (rec.type === "BlockStatement" && Array.isArray(rec.body)) {
      const shadowed = new Set<string>()
      for (const stmt of rec.body) {
        if (
          stmt.type === "VariableDeclaration" &&
          Array.isArray(stmt.declarations)
        ) {
          for (const d of stmt.declarations) {
            collectPatternBindingNames(d.id, shadowed)
          }
        } else if (stmt.type === "FunctionDeclaration" && stmt.id) {
          collectPatternBindingNames(stmt.id, shadowed)
        }
      }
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

/**
 * Collects nested JSX `<img>` / `<MdxBodyImage>` / `<source>` URLs from ANY
 * ESTree attached to an MDX node (`mdxjsEsm`, `mdxFlowExpression`,
 * `mdxTextExpression`, and all JSX element attributes/spreads).
 */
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
// Real CommonMark + GFM + MDX fallback engine
// ---------------------------------------------------------------------------

function neutralizeStandaloneWrapperTags(source: string): string {
  return source.replace(
    STANDALONE_NON_IMG_TAG_LINE_RE,
    (_full, prefix: string, tagPart: string) =>
      prefix + " ".repeat(tagPart.length)
  )
}

function findMarkdownCodeRanges(
  source: string
): Array<{ start: number; end: number }> {
  const neutralized = neutralizeStandaloneWrapperTags(source)
  const tree = commonMarkFallbackParser.parse(neutralized) as MdxNode
  const ranges: Array<{ start: number; end: number }> = []

  visitAllNodes(tree, (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined || start >= end) return

    if (node.type === "inlineCode") {
      ranges.push({ start, end })
      return
    }

    if (node.type === "code") {
      // MDX disables 4-space indented code blocks; exclude ONLY fenced blocks.
      const firstLine = neutralized.slice(start, end).split(/\r?\n/, 1)[0] ?? ""
      const strippedFirst = firstLine
        .replace(/^[ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+)*/g, "")
        .trimStart()
      if (/^(?:`{3,}|~{3,})/.test(strippedFirst)) {
        ranges.push({ start, end })
      }
    }
  })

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
        // An unquoted blank line ends the blockquote; non-blank lines can be
        // lazy continuations of a multi-line JSX tag inside the blockquote.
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
  const hasLeadingSpaceAfterLt = /^<\s+/.test(text)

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

    const attempts = hasLeadingSpaceAfterLt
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
            (node.type === "mdxJsxFlowElement" ||
              node.type === "mdxJsxTextElement") &&
            isImageTagName(node.name)
          ) {
            foundImageElement = true
            const jsxInfo = inspectJsxImgSrc(node, env)
            for (const u of jsxInfo.urls) urls.push(u)
            if (jsxInfo.hasUncertainSrc) {
              hasUncertainSrc = true
              uncertainPatterns.push(...jsxInfo.uncertainPatterns)
            }
          }
          const nested = collectAllNestedEstreeImgInfo(node, env)
          if (
            nested.urls.length > 0 ||
            nested.hasUncertainSrc ||
            node.type === "mdxFlowExpression" ||
            node.type === "mdxTextExpression"
          ) {
            if (nested.urls.length > 0 || nested.hasUncertainSrc) {
              foundImageElement = true
            }
            for (const u of nested.urls) urls.push(u)
            if (nested.hasUncertainSrc) {
              hasUncertainSrc = true
              uncertainPatterns.push(...nested.uncertainPatterns)
            }
          }
        })

        // Also accept valid self-closing `<img alt="x" />` without `src`.
        if (!foundImageElement && attemptSource.startsWith("{")) {
          // Verify ESTree actually contained an image JSXElement.
          const first = tagTree.children?.[0]
          const expr = unwrapEstreeExpression(first?.data?.estree)
          if (
            expr?.type === "JSXElement" &&
            isImageTagName(getJsxIdentifierName(expr.openingElement?.name))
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
        // Keep searching for the true closing `>` (e.g. past `1 > 0` or `=>`).
      }
    }
  }

  return { ok: false }
}

function collectFallbackStaticEnv(source: string): StaticEnv {
  const env = createEmptyEnv()
  STANDALONE_CONST_LINE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = STANDALONE_CONST_LINE_RE.exec(source)) !== null) {
    if (env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS) break
    try {
      const tree = parseMdxTree(match[0]) as MdxNode
      for (const child of tree.children ?? []) {
        if (child.type === "mdxjsEsm") {
          collectStaticEnvFromProgram(child.data?.estree, env)
        }
      }
    } catch {
      // Ignore incomplete const lines.
    }
  }
  return env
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
      m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? ""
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

function analyzeFallbackMdx(source: string): {
  references: MediaReference[]
  hasUncertainImgSrc: boolean
  uncertainPatterns: UncertainUrlPattern[]
  nonCodeSource: string
} {
  let working = source
  let codeRanges = findMarkdownCodeRanges(working)
  const preEnv = collectFallbackStaticEnv(applyMaskedRanges(working, codeRanges))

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

  // Phase 1: Left-to-right real MDX JSX image tag extraction outside code ranges.
  // Valid JSX tags are masked in `working` so backticks, pipes, or `~~~` inside
  // JSX attribute strings / template literals can never corrupt Markdown parsing.
  IMAGE_TAG_START_RE.lastIndex = 0
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = IMAGE_TAG_START_RE.exec(working)) !== null) {
    const start = tagMatch.index
    if (isOffsetInsideRanges(start, codeRanges)) {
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
        rawSlice.includes("\n") ||
        rawSlice.includes("`") ||
        rawSlice.includes("~") ||
        rawSlice.includes("|")
      ) {
        codeRanges = findMarkdownCodeRanges(working)
      }
      IMAGE_TAG_START_RE.lastIndex = parsedTag.end
    } else {
      // Unparseable image tag (e.g. unclosed tag or raw HTML syntax): extract
      // whatever raw HTML `src` / `srcset` attributes are present and record
      // conservative uncertain protection if it contains dynamic `{...}` or
      // failed to close cleanly.
      const fallbackSlice = source.slice(
        start,
        Math.min(source.length, start + 2048)
      )
      const rawUrls = extractRawHtmlImgUrls(fallbackSlice)
      for (const u of rawUrls) {
        recordUrl(u)
      }
      if (rawUrls.length === 0 || fallbackSlice.includes("{")) {
        hasUncertainImgSrc = true
        uncertainPatterns.push({ kind: "any" })
      }
    }
  }

  // Phase 2: Mask exact Markdown fenced code & inline code ranges.
  const nonCodeSource = applyMaskedRanges(source, codeRanges)
  const nonCodeWorking = applyMaskedRanges(working, codeRanges)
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

function matchesTargetUrl(candidateUrl: string, targetCanonical: string): boolean {
  return canonicalizeReferenceUrl(candidateUrl) === targetCanonical
}

function isRemovableTargetNode(
  node: MdxNode,
  definitions: Map<string, string>,
  env: StaticEnv,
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
    const info = inspectJsxImgSrc(node, env)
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
  uncertainPatterns: UncertainUrlPattern[]
} {
  const tree = parseMdx(source)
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

    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
      const info = inspectJsxImgSrc(node, env)
      const mentionsTarget =
        info.urls.some((u) => matchesTargetUrl(u, targetCanonical)) ||
        info.uncertainPatterns.some((p) =>
          uncertainPatternMatchesCanonicalUrl(p, targetCanonical)
        )
      if (mentionsTarget && info.removableUrl === null) {
        hasUnremovableTargetMatch = true
        return
      }
    }

    if (!isRemovableTargetNode(node, definitions, env, targetCanonical)) {
      return
    }

    removed += 1

    if (
      parentNode &&
      parentNode.type === "paragraph" &&
      parentNode.children &&
      parentNode.children.length > 0 &&
      parentNode.children.every((child) =>
        isRemovableTargetNode(child, definitions, env, targetCanonical)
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

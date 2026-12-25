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

const commonMarkFallbackParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: true })

const BLOCKED_REFERENCE_STATUSES = new Set([
  "DELETING",
  "DELETE_FAILED",
  "DELETED",
])

const STANDALONE_NON_IMG_TAG_LINE_RE =
  /^([ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+)*)([ \t]*(?:<\/?(?!(?:img|mdxbodyimage|source)(?=[\s/>{]|\/\*|\/\/))[A-Za-z][A-Za-z0-9._-]*\b[^\r\n>]*>[ \t]*)+)$/gim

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

function mayContainImageSyntax(content) {
  if (content.includes("![")) return true
  if (!content.includes("<")) return false
  return (
    /\b(?:src|srcset|img|mdxbodyimage|source|picture)\b/i.test(content) ||
    content.includes("{")
  )
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function evaluateStaticTagNameValues(name, env) {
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

function resolveJsxImageTagKind(name, env, context = "mdxElement") {
  if (!name || typeof name !== "string") return { kind: "none" }

  if (name === "img") {
    const redirectedToCustom =
      context === "mdxElement" && env.definedBindings.has("MdxBodyImage")
    return {
      kind: "img",
      removable: context === "mdxElement" && !redirectedToCustom,
    }
  }
  if (name === "source") return { kind: "source", removable: false }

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

function decodeHtmlCharacterReferences(input) {
  if (!input.includes("&") && !input.includes("\\")) {
    return input
  }
  const decodedRefs = input.replace(
    CHAR_REF_RE,
    (full, dec, hex, named) => {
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
        return NAMED_CHARACTER_REFERENCES[named]
      }
      return full
    }
  )
  return decodedRefs.replace(URL_BACKSLASH_ESCAPE_RE, "$1")
}

function parseSrcSetUrls(srcSet) {
  const urls = []
  let i = 0
  const len = srcSet.length
  const isAsciiWs = (ch) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"

  while (i < len) {
    while (i < len && (isAsciiWs(srcSet[i]) || srcSet[i] === ",")) {
      i += 1
    }
    if (i >= len) break

    const urlStart = i
    while (i < len && !isAsciiWs(srcSet[i])) {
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
      const ch = srcSet[i]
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

export function normalizeAssetUrl(url) {
  const trimmed = url.trim()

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

  if (/^https?:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const hadLiteralSpace = normalized.includes(" ")
        const pathname = hadLiteralSpace
          ? parsed.pathname.replace(/%20/g, " ")
          : parsed.pathname
        return normalizeAssetUrl(`${parsed.origin.toLowerCase()}${pathname}`)
      }
    } catch {
      // Fall through to string-based canonicalization.
    }
  }

  const queryOrHashIndex = normalized.search(/[?#]/)
  if (queryOrHashIndex === -1) {
    return normalized
  }

  return normalizeAssetUrl(normalized.slice(0, queryOrHashIndex))
}

function normalizeHttpOrigin(rawUrl) {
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

function buildExplicitDefaultPortUrl(canonicalUrl) {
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

function uncertainPatternMatchesCanonicalUrl(pattern, canonicalUrl) {
  if (!canonicalUrl) return false
  if (pattern.kind === "any") return true

  const targetNormalized = canonicalizeAssetUrl(canonicalUrl)
  const targetOrigin = normalizeHttpOrigin(targetNormalized)

  if (pattern.kind === "origin") {
    if (!targetOrigin) return true
    return targetOrigin === pattern.origin
  }

  if (pattern.kind === "exact") {
    if (pattern.canonicalUrl === targetNormalized) return true
    const decoded = canonicalizeAssetUrl(
      decodeHtmlCharacterReferences(pattern.canonicalUrl)
    )
    return decoded === targetNormalized
  }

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

function dedupeUncertainPatterns(patterns) {
  const seen = new Set()
  const out = []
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

function createEmptyEnv() {
  return {
    values: new Map(),
    objects: new Map(),
    componentAliases: new Map(),
    definedBindings: new Set(),
    shadowed: new Set(),
  }
}

function cloneStaticEnvForBlock(env) {
  return {
    values: new Map(env.values),
    objects: new Map(env.objects),
    componentAliases: new Map(env.componentAliases),
    definedBindings: new Set(env.definedBindings),
    shadowed: new Set(env.shadowed),
  }
}

function withShadowedBindings(env, names) {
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

function collectPatternBindingNames(node, out) {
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
        collectPatternBindingNames(prop.value, out)
      }
    }
  }
}

function collectHoistedVarNames(node, out, visited = new Set()) {
  if (!node || typeof node !== "object" || visited.has(node)) return
  visited.add(node)
  if (Array.isArray(node)) {
    for (const item of node) collectHoistedVarNames(item, out, visited)
    return
  }
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return
  }
  if (
    node.type === "VariableDeclaration" &&
    node.kind === "var" &&
    Array.isArray(node.declarations)
  ) {
    for (const d of node.declarations) {
      collectPatternBindingNames(d.id, out)
    }
  }
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end") continue
    const val = node[key]
    if (val && typeof val === "object") {
      collectHoistedVarNames(val, out, visited)
    }
  }
}

function jsAdd(l, r) {
  if (typeof l === "string" || typeof r === "string") {
    return String(l) + String(r)
  }
  return Number(l) + Number(r)
}

function applyJsBinaryOp(operator, l, r) {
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

function applyJsUnaryOp(operator, v) {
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

function dedupePrimitives(values) {
  const unique = []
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

function evaluateEstreeValues(expr, env) {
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
      let propName = null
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
    const results = []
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

    let combinations = [expr.quasis[0]?.value?.cooked ?? ""]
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
      const nextCombos = []
      const seen = new Set()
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
    const combined = []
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

function buildPatternFromStringPrefix(rawPrefix) {
  const trimmed = rawPrefix.trimStart()
  if (!trimmed) return { kind: "any" }

  if (/^https?:\/\//i.test(trimmed)) {
    const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3)
    if (/[/?#]/.test(afterScheme)) {
      if (trimmed.includes("?") || trimmed.includes("#")) {
        return { kind: "exact", canonicalUrl: canonicalizeAssetUrl(trimmed) }
      }
      const origin = normalizeHttpOrigin(trimmed)
      if (origin) return { kind: "origin", origin }
      return { kind: "any" }
    }
    return { kind: "prefix", prefix: trimmed.toLowerCase() }
  }

  return { kind: "any" }
}

function extractLeadingStringPrefix(expr, env) {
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

function buildUncertainPatternsFromExpr(expr, env, isSrcSet) {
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

function extractStringCandidates(valEval, isSrcSet) {
  const stringVals = valEval.values
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)

  if (!isSrcSet) {
    return { urls: [...new Set(stringVals)] }
  }

  return {
    urls: [
      ...new Set(stringVals.flatMap((s) => parseSrcSetUrls(s)).filter(Boolean)),
    ],
  }
}

function unwrapEstreeExpression(estree) {
  if (!estree || !Array.isArray(estree.body) || estree.body.length === 0) {
    return undefined
  }
  const stmt = estree.body[0]
  if (stmt?.type === "ExpressionStatement") {
    return stmt.expression
  }
  return undefined
}

function evaluatePropertyKey(prop, env) {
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

function collectEscapedOrMutatedIdentifiers(root, out, visited = new Set()) {
  const walk = (
    node,
    parent,
    grandParent,
    keyInParent,
    parentKeyInGrandParent
  ) => {
    if (!node || typeof node !== "object" || visited.has(node)) return
    visited.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, parent, grandParent, keyInParent, parentKeyInGrandParent)
      }
      return
    }

    if (node.type === "Identifier" && typeof node.name === "string" && parent) {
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
        parent.type === "ImportSpecifier" ||
        parent.type === "ImportDefaultSpecifier" ||
        parent.type === "ImportNamespaceSpecifier" ||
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
          out.add(node.name)
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue
      const val = node[key]
      if (val && typeof val === "object") {
        walk(val, node, parent, key, keyInParent)
      }
    }
  }

  walk(root, null, null, null, null)
}

function populateObjectEntryFromExpr(objExpr, env, entry) {
  if (
    objExpr.type !== "ObjectExpression" ||
    !Array.isArray(objExpr.properties)
  ) {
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
      const valEval = evaluateEstreeValues(prop.value, env)
      if (keyInfo.kind === "exact") {
        entry.props.set(keyInfo.name, valEval)
      } else {
        entry.hasDynamicOverride = true
        entry.dynamicValues.push(...valEval.values)
      }
    }
  }
}

function collectStaticEnvFromProgram(program, env, escapedOrMutatedIds) {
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
          const entry = {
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

function collectStaticEnvFromTree(tree) {
  const env = createEmptyEnv()
  const escapedOrMutatedIds = new Set()
  visit(tree, (node) => {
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

function createInitialAttrState() {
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

function cloneAttrState(state) {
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

function setAttrSlotLiteral(state, attrName, rawValue) {
  const next = cloneAttrState(state)
  const lower = attrName.toLowerCase()
  const trimmed = rawValue.trim()

  if (lower === "src") {
    next.srcBySpelling.set(attrName, {
      urls: trimmed ? [trimmed] : [],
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
    next.srcSetBySpelling.set(attrName, {
      urls: trimmed ? parseSrcSetUrls(trimmed) : [],
      uncertain: false,
      patterns: [],
    })
    return next
  }

  return next
}

function applySrcExprToState(state, attrName, expr, env) {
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
    uncertain: !valEval.isComplete,
    patterns,
  })

  if (!isSrcSet && attrName === "src" && valEval.isComplete) {
    next.spreadSrcUncertain = false
    next.spreadSrcPatterns = []
  }

  return next
}

function applyEvaluatedPropToState(state, attrName, valEval) {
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
    uncertain: !valEval.isComplete,
    patterns: !valEval.isComplete ? [{ kind: "any" }] : [],
  })
  if (!isSrcSet && attrName === "src" && valEval.isComplete) {
    next.spreadSrcUncertain = false
    next.spreadSrcPatterns = []
  }
  return next
}

function markUnknownSpread(state) {
  const next = cloneAttrState(state)
  next.spreadSrcUncertain = true
  next.spreadSrcPatterns = [{ kind: "any" }]
  next.spreadSrcSetUncertain = true
  next.spreadSrcSetPatterns = [{ kind: "any" }]
  return next
}

function mergeBranchStates(a, b) {
  const merged = createInitialAttrState()
  const mergeMaps = (m1, m2, out) => {
    const keys = new Set([...m1.keys(), ...m2.keys()])
    for (const k of keys) {
      const s1 = m1.get(k)
      const s2 = m2.get(k)
      out.set(k, {
        urls: [...new Set([...(s1?.urls ?? []), ...(s2?.urls ?? [])])],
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

function finalizeImgState(state) {
  const urls = []
  let hasUncertainSrc = state.spreadSrcUncertain || state.spreadSrcSetUncertain
  const uncertainPatterns = [
    ...state.spreadSrcPatterns,
    ...state.spreadSrcSetPatterns,
  ]

  for (const slot of state.srcBySpelling.values()) {
    for (const u of slot.urls) urls.push(u)
    if (slot.uncertain) {
      hasUncertainSrc = true
      uncertainPatterns.push(...slot.patterns)
    }
  }
  for (const slot of state.srcSetBySpelling.values()) {
    for (const u of slot.urls) urls.push(u)
    if (slot.uncertain) {
      hasUncertainSrc = true
      uncertainPatterns.push(...slot.patterns)
    }
  }

  return {
    urls: [...new Set([...urls, ...state.extraUrls])],
    hasUncertainSrc,
    uncertainPatterns: hasUncertainSrc
      ? dedupeUncertainPatterns(
          uncertainPatterns.length > 0 ? uncertainPatterns : [{ kind: "any" }]
        )
      : [],
  }
}

function applySpreadExpressionToImgState(expr, state, env) {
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
          { values: objEntry.dynamicValues, isComplete: false },
          false
        ).urls
        const extraSrcSet = extractStringCandidates(
          { values: objEntry.dynamicValues, isComplete: false },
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
          const valEval = evaluateEstreeValues(prop.value, env)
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
          next = applySrcExprToState(next, keyInfo.name, prop.value, env)
        }
      }
    }
    return next
  }

  if (expr.type === "ConditionalExpression") {
    const testEval = evaluateEstreeValues(expr.test, env)
    if (testEval.isComplete && testEval.values.length === 1) {
      return Boolean(testEval.values[0])
        ? applySpreadExpressionToImgState(expr.consequent, state, env)
        : applySpreadExpressionToImgState(expr.alternate, state, env)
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
          ? applySpreadExpressionToImgState(expr.right, state, env)
          : state
      }
      if (expr.operator === "||") {
        return lv
          ? applySpreadExpressionToImgState(expr.left, state, env)
          : applySpreadExpressionToImgState(expr.right, state, env)
      }
      if (expr.operator === "??") {
        return lv !== null && lv !== undefined
          ? applySpreadExpressionToImgState(expr.left, state, env)
          : applySpreadExpressionToImgState(expr.right, state, env)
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
    return applySpreadExpressionToImgState(
      expr.expressions[expr.expressions.length - 1],
      state,
      env
    )
  }

  return markUnknownSpread(state)
}

function inspectJsxImgSrc(node, env) {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    !Array.isArray(node.attributes)
  ) {
    return { urls: [], hasUncertainSrc: false, uncertainPatterns: [] }
  }

  if (resolveJsxImageTagKind(node.name, env, "mdxElement").kind === "none") {
    return { urls: [], hasUncertainSrc: false, uncertainPatterns: [] }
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
  return finalizeImgState(state)
}

function getJsxTagName(nameNode) {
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

function inspectEstreeJsxImgElement(jsxEl, env) {
  const opening = jsxEl.openingElement
  const tagName = opening ? getJsxTagName(opening.name) : null
  if (
    !opening ||
    opening.type !== "JSXOpeningElement" ||
    resolveJsxImageTagKind(tagName, env, "estreeJsx").kind === "none"
  ) {
    return { urls: [], hasUncertainSrc: false, uncertainPatterns: [] }
  }

  let state = createInitialAttrState()
  for (const attr of opening.attributes ?? []) {
    if (attr.type === "JSXAttribute") {
      const attrName = getJsxTagName(attr.name)
      if (!attrName) continue
      const lowerAttr = attrName.toLowerCase()
      if (lowerAttr !== "src" && lowerAttr !== "srcset") continue
      const val = attr.value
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
  return finalizeImgState(state)
}

function collectEstreeNestedImgInfo(estree, env) {
  const urls = []
  let hasUncertainSrc = false
  const uncertainPatterns = []
  if (!estree || typeof estree !== "object") {
    return { urls, hasUncertainSrc, uncertainPatterns }
  }

  const escapedInEstree = new Set()
  collectEscapedOrMutatedIdentifiers(estree, escapedInEstree)

  const visited = new Set()
  const walk = (node, currentEnv) => {
    if (!node || typeof node !== "object" || visited.has(node)) return
    visited.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item, currentEnv)
      return
    }

    let nextEnv = currentEnv
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      const shadowed = new Set()
      if (node.id) collectPatternBindingNames(node.id, shadowed)
      for (const p of node.params ?? []) {
        collectPatternBindingNames(p, shadowed)
      }
      if (node.body) {
        collectHoistedVarNames(node.body, shadowed)
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (node.type === "BlockStatement" && Array.isArray(node.body)) {
      const blockEnv = cloneStaticEnvForBlock(currentEnv)
      for (const stmt of node.body) {
        if (
          stmt.type === "VariableDeclaration" &&
          Array.isArray(stmt.declarations)
        ) {
          for (const d of stmt.declarations) {
            const boundNames = new Set()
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
                const entry = {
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
          const names = new Set()
          collectPatternBindingNames(stmt.id, names)
          for (const n of names) blockEnv.shadowed.add(n)
        }
      }
      nextEnv = blockEnv
    } else if (
      node.type === "ForStatement" &&
      node.init?.type === "VariableDeclaration" &&
      Array.isArray(node.init.declarations)
    ) {
      const shadowed = new Set()
      for (const d of node.init.declarations) {
        collectPatternBindingNames(d.id, shadowed)
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (
      (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
      node.left
    ) {
      const shadowed = new Set()
      if (
        node.left.type === "VariableDeclaration" &&
        Array.isArray(node.left.declarations)
      ) {
        for (const d of node.left.declarations) {
          collectPatternBindingNames(d.id, shadowed)
        }
      } else {
        collectPatternBindingNames(node.left, shadowed)
      }
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (node.type === "CatchClause" && node.param) {
      const shadowed = new Set()
      collectPatternBindingNames(node.param, shadowed)
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (node.type === "SwitchStatement" && Array.isArray(node.cases)) {
      const shadowed = new Set()
      for (const c of node.cases) {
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
      (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
      node.id
    ) {
      const shadowed = new Set()
      collectPatternBindingNames(node.id, shadowed)
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    }

    if (node.type === "JSXElement") {
      const info = inspectEstreeJsxImgElement(node, nextEnv)
      for (const u of info.urls) urls.push(u)
      if (info.hasUncertainSrc) {
        hasUncertainSrc = true
        uncertainPatterns.push(...info.uncertainPatterns)
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue
      const val = node[key]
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

function collectAllNestedEstreeImgInfo(node, env) {
  const urls = []
  let hasUncertainSrc = false
  const uncertainPatterns = []

  const merge = (estree) => {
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
// Tier 1 + Tier 2 fallback engine (mirror of src/lib/media/references.ts)
// ---------------------------------------------------------------------------

function tryRecoverMdxByClosingTags(source) {
  let candidate = source
  for (let i = 0; i < MAX_MDX_RECOVERY_ATTEMPTS; i += 1) {
    try {
      return mdxImageParser.parse(candidate)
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

function neutralizeStandaloneWrapperTags(source) {
  return source.replace(
    STANDALONE_NON_IMG_TAG_LINE_RE,
    (_full, prefix, tagPart) => prefix + " ".repeat(tagPart.length)
  )
}

function extractFencedSubRangesFromCodeBlock(text, baseStart) {
  const ranges = []
  let pos = 0
  let openFence = null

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
        closeMatch[1][0] === openFence.char &&
        closeMatch[1].length >= openFence.length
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
        const marker = openMatch[1]
        const info = openMatch[2] ?? ""
        const char = marker[0]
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

function mergeRanges(ranges) {
  if (ranges.length <= 1) return ranges
  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = [ranges[0]]
  for (let i = 1; i < ranges.length; i += 1) {
    const cur = ranges[i]
    const prev = merged[merged.length - 1]
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end
    } else {
      merged.push(cur)
    }
  }
  return merged
}

function findMarkdownCodeRanges(source, options) {
  const neutralized = neutralizeStandaloneWrapperTags(source)
  const tree = commonMarkFallbackParser.parse(neutralized)
  const ranges = []

  visit(tree, (node) => {
    const start = node.position?.start?.offset
    const end = node.position?.end?.offset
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

function isOffsetInsideRanges(offset, ranges) {
  for (const r of ranges) {
    if (offset < r.start) return false
    if (offset >= r.start && offset < r.end) return true
  }
  return false
}

function maskRangePreservingStructure(source, start, end) {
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
      const ch = slice[i]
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

function applyMaskedRanges(source, ranges) {
  let out = source
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const r = ranges[i]
    out = maskRangePreservingStructure(out, r.start, r.end)
  }
  return out
}

function countQuoteDepthBeforeOffset(source, offset) {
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

function buildUnquotedTagSlice(source, start) {
  const quoteDepth = countQuoteDepthBeforeOffset(source, start)
  const chars = []
  const map = []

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
      const ch = source[pos]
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

function parseStandaloneJsxImageTagAt(source, start, env) {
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
        const tagTree = mdxImageParser.parse(attemptSource)
        const urls = []
        let hasUncertainSrc = false
        const uncertainPatterns = []
        let foundImageElement = false

        visit(tagTree, (node) => {
          if (
            node.type === "mdxJsxFlowElement" ||
            node.type === "mdxJsxTextElement"
          ) {
            if (resolveJsxImageTagKind(node.name, env, "mdxElement").kind !== "none") {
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
            end: map[gtPos] + 1,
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

function extractAndMaskMdxExpressionsWithBackticks(source, fenceRanges, env) {
  const urls = []
  let hasUncertainSrc = false
  const uncertainPatterns = []
  if (!source.includes("`")) {
    return { masked: source, urls, hasUncertainSrc, uncertainPatterns }
  }

  const toMask = []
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
        const tree = mdxImageParser.parse(candidate)
        const first = tree.children?.[0]
        if (
          first &&
          (first.type === "mdxFlowExpression" ||
            (first.type === "paragraph" &&
              first.children?.length === 1 &&
              first.children[0]?.type === "mdxTextExpression"))
        ) {
          visit(tree, (node) => {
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
        // Continue searching.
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

function collectFallbackStaticEnv(source) {
  const env = createEmptyEnv()
  const escapedOrMutated = new Set()
  CONST_DECL_START_RE.lastIndex = 0
  let match
  while ((match = CONST_DECL_START_RE.exec(source)) !== null) {
    if (env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS) break
    const start = match[0].startsWith("\n") ? match.index + 1 : match.index
    let end = source.indexOf("\n\n", start)
    if (end === -1) end = Math.min(source.length, start + 512)
    const stmtSlice = source.slice(start, Math.min(end, start + 512))
    try {
      const tree = mdxImageParser.parse(stmtSlice)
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
      const firstNl = stmtSlice.indexOf("\n")
      if (firstNl > 0) {
        try {
          const tree = mdxImageParser.parse(stmtSlice.slice(0, firstNl))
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

function buildFallbackTagStartRegex(env) {
  const tagNames = new Set(["img", "mdxbodyimage", "source"])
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

function extractRawHtmlImgUrls(text) {
  const urls = []
  HTML_IMG_SRC_RE.lastIndex = 0
  let m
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

function countPrecedingBackslashes(text, index) {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1
  }
  return count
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

function collectFromParsedMdxTree(tree, addRef) {
  const env = collectStaticEnvFromTree(tree)
  const definitions = new Map()
  let hasUncertainImgSrc = false
  const uncertainPatterns = []

  visit(tree, "definition", (def) => {
    if (typeof def.identifier === "string" && typeof def.url === "string") {
      const key = def.identifier.trim().toLowerCase()
      if (key && !definitions.has(key)) {
        definitions.set(key, def.url)
      }
    }
  })

  visit(tree, (node) => {
    if (node.type === "image" && typeof node.url === "string") {
      addRef(node.url)
      return
    }
    if (
      node.type === "imageReference" &&
      typeof node.identifier === "string"
    ) {
      const resolved = definitions.get(node.identifier.trim().toLowerCase())
      if (resolved) addRef(resolved)
      return
    }
    if (
      node.type === "mdxJsxFlowElement" ||
      node.type === "mdxJsxTextElement"
    ) {
      const jsxInfo = inspectJsxImgSrc(node, env)
      if (jsxInfo.hasUncertainSrc) {
        hasUncertainImgSrc = true
        uncertainPatterns.push(...jsxInfo.uncertainPatterns)
      }
      for (const u of jsxInfo.urls) addRef(u)

      const nested = collectAllNestedEstreeImgInfo(node, env)
      if (nested.hasUncertainSrc) {
        hasUncertainImgSrc = true
        uncertainPatterns.push(...nested.uncertainPatterns)
      }
      for (const u of nested.urls) addRef(u)
      return
    }
    if (
      node.type === "mdxjsEsm" ||
      node.type === "mdxFlowExpression" ||
      node.type === "mdxTextExpression"
    ) {
      const nested = collectAllNestedEstreeImgInfo(node, env)
      if (nested.hasUncertainSrc) {
        hasUncertainImgSrc = true
        uncertainPatterns.push(...nested.uncertainPatterns)
      }
      for (const u of nested.urls) addRef(u)
      return
    }
    if (node.type === "html" && typeof node.value === "string") {
      for (const src of extractRawHtmlImgUrls(node.value)) {
        addRef(src)
      }
    }
  })

  return {
    hasUncertainImgSrc,
    uncertainPatterns: dedupeUncertainPatterns(uncertainPatterns),
  }
}

export function collectArticleMediaUrlReferences(content, cover) {
  const refsByUrl = new Map()
  let syntaxParseFailed = false
  let hasUncertainImgSrc = false
  let uncertainPatterns = []

  const addRef = (rawUrl) => {
    const canonical = canonicalizeAssetUrl(rawUrl)
    if (!canonical) return
    const existing = refsByUrl.get(canonical)
    if (existing) {
      existing.contentReferenceCount += 1
    } else {
      refsByUrl.set(canonical, {
        contentReferenceCount: 1,
        coverReference: false,
      })
    }
  }

  if (typeof content === "string" && mayContainImageSyntax(content)) {
    try {
      const tree = mdxImageParser.parse(content)
      const res = collectFromParsedMdxTree(tree, addRef)
      hasUncertainImgSrc = res.hasUncertainImgSrc
      uncertainPatterns = res.uncertainPatterns
    } catch {
      syntaxParseFailed = true

      const recoveredTree = tryRecoverMdxByClosingTags(content)
      if (recoveredTree) {
        const res = collectFromParsedMdxTree(recoveredTree, addRef)
        hasUncertainImgSrc = res.hasUncertainImgSrc
        uncertainPatterns = res.uncertainPatterns

        const codeRanges = []
        visit(recoveredTree, (node) => {
          if (node.type !== "code" && node.type !== "inlineCode") return
          const start = node.position?.start?.offset
          const end = node.position?.end?.offset
          if (
            start === undefined ||
            end === undefined ||
            start >= content.length
          ) {
            return
          }
          codeRanges.push({ start, end: Math.min(end, content.length) })
        })
        const nonCodeSource = applyMaskedRanges(
          content,
          mergeRanges(codeRanges)
        )
        if (nonCodeSource.includes("![")) {
          const unquoted = nonCodeSource.replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
          const decoded = decodeHtmlCharacterReferences(unquoted)
          for (const candidate of decoded !== unquoted
            ? [unquoted, decoded]
            : [unquoted]) {
            MULTILINE_MD_DEF_RE.lastIndex = 0
            let match
            while ((match = MULTILINE_MD_DEF_RE.exec(candidate)) !== null) {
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
      } else {
        let working = content
        let fenceRanges = findMarkdownCodeRanges(working, { fencesOnly: true })
        const preEnv = collectFallbackStaticEnv(
          applyMaskedRanges(working, fenceRanges)
        )
        const exprScan = extractAndMaskMdxExpressionsWithBackticks(
          working,
          fenceRanges,
          preEnv
        )
        working = exprScan.masked
        for (const u of exprScan.urls) {
          const decoded = decodeHtmlCharacterReferences(u).trim()
          if (decoded) addRef(decoded)
        }
        if (exprScan.hasUncertainSrc) {
          hasUncertainImgSrc = true
          uncertainPatterns.push(...exprScan.uncertainPatterns)
        }

        const initialInlineCodeRanges = findMarkdownCodeRanges(working)
        const tagStartRe = buildFallbackTagStartRegex(preEnv)

        tagStartRe.lastIndex = 0
        let tagMatch
        while ((tagMatch = tagStartRe.exec(working)) !== null) {
          const start = tagMatch.index
          if (
            isOffsetInsideRanges(start, fenceRanges) ||
            isOffsetInsideRanges(start, initialInlineCodeRanges)
          ) {
            continue
          }
          const parsedTag = parseStandaloneJsxImageTagAt(content, start, preEnv)
          if (parsedTag.ok) {
            for (const u of parsedTag.urls) {
              const decoded = decodeHtmlCharacterReferences(u).trim()
              if (decoded) addRef(decoded)
            }
            if (parsedTag.hasUncertainSrc) {
              hasUncertainImgSrc = true
              uncertainPatterns.push(...parsedTag.uncertainPatterns)
            }
            const rawSlice = content.slice(start, parsedTag.end)
            working = maskRangePreservingStructure(
              working,
              start,
              parsedTag.end
            )
            if (
              rawSlice.includes("\n") &&
              (rawSlice.includes("~~~") || rawSlice.includes("```"))
            ) {
              fenceRanges = findMarkdownCodeRanges(working, {
                fencesOnly: true,
              })
            }
            tagStartRe.lastIndex = parsedTag.end
          } else {
            const tagEndIdx = content.indexOf(">", start + 1)
            const fallbackSlice = content.slice(
              start,
              tagEndIdx !== -1 && tagEndIdx - start <= 2048
                ? tagEndIdx + 1
                : Math.min(content.length, start + 2048)
            )
            const rawUrls = extractRawHtmlImgUrls(fallbackSlice)
            for (const u of rawUrls) addRef(u)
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

        const finalCodeRanges = findMarkdownCodeRanges(working)
        const nonCodeWorking = applyMaskedRanges(working, finalCodeRanges)
        const neutralizedForTree =
          neutralizeStandaloneWrapperTags(nonCodeWorking)
        const tree = commonMarkFallbackParser.parse(neutralizedForTree)
        const definitions = new Map()
        visit(tree, "definition", (def) => {
          if (
            typeof def.identifier === "string" &&
            typeof def.url === "string"
          ) {
            const key = def.identifier.trim().toLowerCase()
            if (key && !definitions.has(key)) {
              definitions.set(key, def.url)
            }
          }
        })

        let hasHtmlImageMarker = false
        visit(tree, (node) => {
          const recordedInNode = new Set()
          const recordOnce = (rawUrl) => {
            const decoded = decodeHtmlCharacterReferences(rawUrl).trim()
            const canonical = canonicalizeAssetUrl(decoded)
            if (canonical && !recordedInNode.has(canonical)) {
              addRef(decoded)
              recordedInNode.add(canonical)
            }
          }

          if (node.type === "image" && typeof node.url === "string") {
            recordOnce(node.url)
            return
          }
          if (
            node.type === "imageReference" &&
            typeof node.identifier === "string"
          ) {
            const resolved = definitions.get(
              node.identifier.trim().toLowerCase()
            )
            if (resolved) recordOnce(resolved)
            return
          }
          if (
            (node.type === "html" || node.type === "code") &&
            typeof node.value === "string"
          ) {
            const decodedValue = decodeHtmlCharacterReferences(node.value)
            if (node.value.includes("![") || decodedValue.includes("![")) {
              hasHtmlImageMarker = true
            }
            const scanText = (text) => {
              for (const src of extractRawHtmlImgUrls(text)) {
                recordOnce(src)
              }
              ANGLE_BRACKET_URL_RE.lastIndex = 0
              let match
              while ((match = ANGLE_BRACKET_URL_RE.exec(text)) !== null) {
                if (match[1]) recordOnce(match[1])
              }
              const strippedAngle = text.replace(ANGLE_BRACKET_URL_RE, " ")
              RAW_HTTP_URL_RE.lastIndex = 0
              while ((match = RAW_HTTP_URL_RE.exec(strippedAngle)) !== null) {
                if (match[0]) recordOnce(match[0])
              }
            }
            scanText(node.value)
            if (decodedValue !== node.value) {
              scanText(decodedValue)
            }
          }
        })

        if (hasHtmlImageMarker && definitions.size > 0) {
          for (const defUrl of definitions.values()) {
            const decoded = decodeHtmlCharacterReferences(defUrl).trim()
            const canonical = canonicalizeAssetUrl(decoded)
            if (canonical && !refsByUrl.has(canonical)) {
              addRef(decoded)
            }
          }
        }

        const unquotedNonCode = nonCodeWorking.replace(
          /^[ \t]*(?:>[ \t]?)+/gm,
          ""
        )
        const decodedUnquoted = decodeHtmlCharacterReferences(unquotedNonCode)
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
            while (
              (match = MULTILINE_MD_DEF_RE.exec(candidateSource)) !== null
            ) {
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
  refsByUrl.uncertainPatterns = dedupeUncertainPatterns(uncertainPatterns)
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

export async function syncArticleMediaReferencesInTx(
  tx,
  currentArticle,
  options = {}
) {
  const {
    precomputed = null,
    enforceBlockedStatus = false,
    assetIdByNormalizedUrl = null,
  } = options

  const refsByUrl =
    precomputed ??
    collectArticleMediaUrlReferences(
      currentArticle.content,
      currentArticle.cover
    )
  const desiredIncomplete = Boolean(refsByUrl.parseFailed)
  const uncertainPatterns = Array.isArray(refsByUrl.uncertainPatterns)
    ? refsByUrl.uncertainPatterns
    : []
  const needsIncompleteUpdate =
    typeof currentArticle.mediaReferencesIncomplete === "boolean"
      ? currentArticle.mediaReferencesIncomplete !== desiredIncomplete
      : desiredIncomplete

  if (desiredIncomplete && typeof tx.$executeRaw === "function") {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtext('media-incomplete-draft-guard'))`
    )
  }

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
    if (enforceBlockedStatus) {
      for (const asset of matchedAssets) {
        if (asset.status && BLOCKED_REFERENCE_STATUSES.has(asset.status)) {
          throw new Error("MEDIA_ASSET_DELETING")
        }
      }
    }
    lookupMap = new Map(
      matchedAssets.map((asset) => [
        canonicalizeAssetUrl(asset.publicUrl),
        asset.id,
      ])
    )
  }

  if (
    enforceBlockedStatus &&
    uncertainPatterns.length > 0 &&
    typeof tx.mediaAsset?.findMany === "function"
  ) {
    const blockedAssets = await tx.mediaAsset.findMany({
      where: {
        status: { in: ["DELETING", "DELETE_FAILED", "DELETED"] },
      },
      select: {
        id: true,
        publicUrl: true,
        status: true,
      },
    })
    for (const blocked of blockedAssets ?? []) {
      const canonicalBlocked = canonicalizeAssetUrl(blocked.publicUrl)
      if (
        canonicalBlocked &&
        uncertainPatterns.some((pattern) =>
          uncertainPatternMatchesCanonicalUrl(pattern, canonicalBlocked)
        )
      ) {
        throw new Error("MEDIA_ASSET_DELETING")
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
}

export async function syncArticleMediaReferences(
  client,
  article,
  assetIdByNormalizedUrl
) {
  const precomputed = collectArticleMediaUrlReferences(
    article.content,
    article.cover
  )

  await client.$transaction(async (tx) => {
    let currentArticle = article
    let effectivePrecomputed = precomputed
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
      if (
        currentArticle.content !== article.content ||
        currentArticle.cover !== article.cover
      ) {
        effectivePrecomputed = collectArticleMediaUrlReferences(
          currentArticle.content,
          currentArticle.cover
        )
      }
    }

    await syncArticleMediaReferencesInTx(tx, currentArticle, {
      precomputed: effectivePrecomputed,
      enforceBlockedStatus: false,
      assetIdByNormalizedUrl: assetIdByNormalizedUrl ?? null,
    })
  })
}

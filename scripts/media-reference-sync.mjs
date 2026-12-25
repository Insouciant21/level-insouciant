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

const IMAGE_SYNTAX_PREFILTER_RE =
  /!\[|<\s*(?:img|mdxbodyimage|source)(?=[\s/>]|$)/i
const IMAGE_TAG_START_RE = /<\s*(?:img|mdxbodyimage|source)(?=[\s/>])/gi
const STANDALONE_NON_IMG_TAG_LINE_RE =
  /^([ \t]*(?:(?:>[ \t]?)|(?:[-+*]|\d{1,9}[.)])[ \t]+)*)([ \t]*(?:<\/?(?!(?:img|mdxbodyimage|source)(?=[\s/>]))[A-Za-z][A-Za-z0-9._-]*\b[^\r\n>]*>[ \t]*)+)$/gim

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
const STANDALONE_CONST_LINE_RE =
  /^[ \t]*(?:export[ \t]+)?const[ \t]+[A-Za-z_$][A-Za-z0-9_$]*[ \t]*=.*$/gm

const MAX_CANDIDATE_BRANCHES = 32
const MAX_STATIC_ENV_BINDINGS = 128
const MAX_TAG_LOOKAHEAD_LINES = 64
const MAX_TAG_LOOKAHEAD_CHARS = 16_384
const MAX_TAG_GT_TRIALS = 64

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
  return IMAGE_SYNTAX_PREFILTER_RE.test(content)
}

function isImageTagName(name) {
  if (!name || typeof name !== "string") return false
  const lower = name.toLowerCase()
  return lower === "img" || name === "MdxBodyImage" || lower === "source"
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

  const queryOrHashIndex = normalized.search(/[?#]/)
  if (queryOrHashIndex === -1) {
    return normalized
  }

  return normalizeAssetUrl(normalized.slice(0, queryOrHashIndex))
}

function createEmptyEnv() {
  return {
    values: new Map(),
    objects: new Map(),
    shadowed: new Set(),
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
  const unique = [...new Set(values)]
  if (unique.length > MAX_CANDIDATE_BRANCHES) {
    return {
      values: unique.slice(0, MAX_CANDIDATE_BRANCHES),
      truncated: true,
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
    if (expr.name === "undefined") {
      return { values: [undefined], isExactSingle: true, isComplete: true }
    }
    const bound = env.values.get(expr.name)
    if (bound) {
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

function extractStringCandidates(valEval, isSrcSet) {
  const stringVals = valEval.values
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)

  if (!isSrcSet) {
    const unique = [...new Set(stringVals)]
    return {
      urls: unique,
      isExactSingleUrl:
        valEval.isExactSingle &&
        valEval.isComplete &&
        unique.length === 1 &&
        valEval.values.length === 1,
    }
  }

  const parsedUrls = [
    ...new Set(stringVals.flatMap((s) => parseSrcSetUrls(s)).filter(Boolean)),
  ]
  const canonicals = [
    ...new Set(parsedUrls.map((u) => canonicalizeAssetUrl(u))),
  ]
  return {
    urls: parsedUrls,
    isExactSingleUrl:
      valEval.isExactSingle &&
      valEval.isComplete &&
      canonicals.length === 1 &&
      parsedUrls.length > 0,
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

function collectStaticEnvFromProgram(program, env) {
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
          const propMap = new Map()
          for (const prop of declarator.init.properties) {
            if (prop.type !== "Property") continue
            const keyInfo = evaluatePropertyKey(prop, env)
            if (keyInfo.kind === "exact") {
              const valEval = evaluateEstreeValues(prop.value, env)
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

function collectStaticEnvFromTree(tree) {
  const env = createEmptyEnv()
  if (!Array.isArray(tree.children)) return env
  for (const child of tree.children) {
    if (child.type === "mdxjsEsm") {
      collectStaticEnvFromProgram(child.data?.estree, env)
    }
  }
  return env
}

function createInitialAttrState() {
  return {
    srcUrls: [],
    srcUncertain: false,
    srcSetUrls: [],
    srcSetUncertain: false,
  }
}

function applySrcValueToState(state, expr, env, isSrcSet) {
  const valEval = evaluateEstreeValues(expr, env)
  const extracted = extractStringCandidates(valEval, isSrcSet)
  if (!isSrcSet) {
    return {
      ...state,
      srcUrls: valEval.isComplete
        ? extracted.urls
        : [...new Set([...state.srcUrls, ...extracted.urls])],
      srcUncertain: !valEval.isComplete,
    }
  }
  return {
    ...state,
    srcSetUrls: valEval.isComplete
      ? extracted.urls
      : [...new Set([...state.srcSetUrls, ...extracted.urls])],
    srcSetUncertain: !valEval.isComplete,
  }
}

function mergeBranchStates(a, b) {
  return {
    srcUrls: [...new Set([...a.srcUrls, ...b.srcUrls])],
    srcUncertain: a.srcUncertain || b.srcUncertain,
    srcSetUrls: [...new Set([...a.srcSetUrls, ...b.srcSetUrls])],
    srcSetUncertain: a.srcSetUncertain || b.srcSetUncertain,
  }
}

function applySpreadExpressionToImgState(expr, state, env) {
  if (!expr || typeof expr !== "object") {
    return { ...state, srcUncertain: true }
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
          next = {
            ...next,
            srcUrls: [
              ...new Set([...next.srcUrls, ...extraSrc, ...extraSrcSet]),
            ],
            srcUncertain: true,
          }
          continue
        }
        const lowerKey = keyInfo.name.toLowerCase()
        if (lowerKey === "src") {
          next = applySrcValueToState(next, prop.value, env, false)
        } else if (lowerKey === "srcset") {
          next = applySrcValueToState(next, prop.value, env, true)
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

  return { ...state, srcUncertain: true }
}

function inspectJsxImgSrc(node, env) {
  if (
    (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") ||
    !isImageTagName(node.name) ||
    !Array.isArray(node.attributes)
  ) {
    return { urls: [], hasUncertainSrc: false }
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
            srcUncertain: false,
          }
        } else {
          state = {
            ...state,
            srcSetUrls: trimmed ? parseSrcSetUrls(trimmed) : [],
            srcSetUncertain: false,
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

  return {
    urls: [...new Set([...state.srcUrls, ...state.srcSetUrls])],
    hasUncertainSrc: state.srcUncertain || state.srcSetUncertain,
  }
}

function getJsxIdentifierName(nameNode) {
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

function inspectEstreeJsxImgElement(jsxEl, env) {
  const opening = jsxEl.openingElement
  const tagName = opening ? getJsxIdentifierName(opening.name) : null
  if (
    !opening ||
    opening.type !== "JSXOpeningElement" ||
    !isImageTagName(tagName)
  ) {
    return { urls: [], hasUncertainSrc: false }
  }

  let state = createInitialAttrState()

  for (const attr of opening.attributes ?? []) {
    if (attr.type === "JSXAttribute") {
      const attrName = getJsxIdentifierName(attr.name)
      if (!attrName) continue
      const lowerAttr = attrName.toLowerCase()
      if (lowerAttr !== "src" && lowerAttr !== "srcset") continue
      const isSrcSet = lowerAttr === "srcset"

      const val = attr.value
      if (val?.type === "Literal" && typeof val.value === "string") {
        const trimmed = val.value.trim()
        if (!isSrcSet) {
          state = {
            ...state,
            srcUrls: trimmed ? [trimmed] : [],
            srcUncertain: false,
          }
        } else {
          state = {
            ...state,
            srcSetUrls: trimmed ? parseSrcSetUrls(trimmed) : [],
            srcSetUncertain: false,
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

  return {
    urls: [...new Set([...state.srcUrls, ...state.srcSetUrls])],
    hasUncertainSrc: state.srcUncertain || state.srcSetUncertain,
  }
}

function collectEstreeNestedImgInfo(estree, env) {
  const urls = []
  let hasUncertainSrc = false
  if (!estree || typeof estree !== "object") {
    return { urls, hasUncertainSrc }
  }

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
      nextEnv = withShadowedBindings(currentEnv, shadowed)
    } else if (node.type === "BlockStatement" && Array.isArray(node.body)) {
      const shadowed = new Set()
      for (const stmt of node.body) {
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

    if (node.type === "JSXElement") {
      const info = inspectEstreeJsxImgElement(node, nextEnv)
      for (const u of info.urls) urls.push(u)
      if (info.hasUncertainSrc) hasUncertainSrc = true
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
  return { urls, hasUncertainSrc }
}

function collectAllNestedEstreeImgInfo(node, env) {
  const urls = []
  let hasUncertainSrc = false

  const merge = (estree) => {
    if (!estree) return
    const info = collectEstreeNestedImgInfo(estree, env)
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

// ---------------------------------------------------------------------------
// Real CommonMark + GFM + MDX fallback engine (mirror of src/lib/media/references.ts)
// ---------------------------------------------------------------------------

function neutralizeStandaloneWrapperTags(source) {
  return source.replace(
    STANDALONE_NON_IMG_TAG_LINE_RE,
    (_full, prefix, tagPart) => prefix + " ".repeat(tagPart.length)
  )
}

function findMarkdownCodeRanges(source) {
  const neutralized = neutralizeStandaloneWrapperTags(source)
  const tree = commonMarkFallbackParser.parse(neutralized)
  const ranges = []

  visit(tree, (node) => {
    const start = node.position?.start?.offset
    const end = node.position?.end?.offset
    if (start === undefined || end === undefined || start >= end) return

    if (node.type === "inlineCode") {
      ranges.push({ start, end })
      return
    }

    if (node.type === "code") {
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
        const tagTree = mdxImageParser.parse(attemptSource)
        const urls = []
        let hasUncertainSrc = false
        let foundImageElement = false

        visit(tagTree, (node) => {
          if (
            (node.type === "mdxJsxFlowElement" ||
              node.type === "mdxJsxTextElement") &&
            isImageTagName(node.name)
          ) {
            foundImageElement = true
            const jsxInfo = inspectJsxImgSrc(node, env)
            for (const u of jsxInfo.urls) urls.push(u)
            if (jsxInfo.hasUncertainSrc) hasUncertainSrc = true
          }
          const nested = collectAllNestedEstreeImgInfo(node, env)
          if (nested.urls.length > 0 || nested.hasUncertainSrc) {
            foundImageElement = true
          }
          for (const u of nested.urls) urls.push(u)
          if (nested.hasUncertainSrc) hasUncertainSrc = true
        })

        if (!foundImageElement && attemptSource.startsWith("{")) {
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
            end: map[gtPos] + 1,
            urls,
            hasUncertainSrc,
          }
        }
      } catch {
        // Keep searching for the true closing `>`.
      }
    }
  }

  return { ok: false }
}

function collectFallbackStaticEnv(source) {
  const env = createEmptyEnv()
  STANDALONE_CONST_LINE_RE.lastIndex = 0
  let match
  while ((match = STANDALONE_CONST_LINE_RE.exec(source)) !== null) {
    if (env.values.size + env.objects.size >= MAX_STATIC_ENV_BINDINGS) break
    try {
      const tree = mdxImageParser.parse(match[0])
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
      m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? ""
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

export function collectArticleMediaUrlReferences(content, cover) {
  const refsByUrl = new Map()
  let syntaxParseFailed = false
  let hasUncertainImgSrc = false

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
      const env = collectStaticEnvFromTree(tree)
      const definitions = new Map()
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
          const resolved = definitions.get(
            node.identifier.trim().toLowerCase()
          )
          if (resolved) addRef(resolved)
          return
        }
        if (
          node.type === "mdxJsxFlowElement" ||
          node.type === "mdxJsxTextElement"
        ) {
          const jsxInfo = inspectJsxImgSrc(node, env)
          if (jsxInfo.hasUncertainSrc) hasUncertainImgSrc = true
          for (const u of jsxInfo.urls) addRef(u)

          const nested = collectAllNestedEstreeImgInfo(node, env)
          if (nested.hasUncertainSrc) hasUncertainImgSrc = true
          for (const u of nested.urls) addRef(u)
          return
        }
        if (
          node.type === "mdxjsEsm" ||
          node.type === "mdxFlowExpression" ||
          node.type === "mdxTextExpression"
        ) {
          const nested = collectAllNestedEstreeImgInfo(node, env)
          if (nested.hasUncertainSrc) hasUncertainImgSrc = true
          for (const u of nested.urls) addRef(u)
          return
        }
        if (node.type === "html" && typeof node.value === "string") {
          for (const src of extractRawHtmlImgUrls(node.value)) {
            addRef(src)
          }
        }
      })
    } catch {
      syntaxParseFailed = true

      let working = content
      let codeRanges = findMarkdownCodeRanges(working)
      const preEnv = collectFallbackStaticEnv(
        applyMaskedRanges(working, codeRanges)
      )

      IMAGE_TAG_START_RE.lastIndex = 0
      let tagMatch
      while ((tagMatch = IMAGE_TAG_START_RE.exec(working)) !== null) {
        const start = tagMatch.index
        if (isOffsetInsideRanges(start, codeRanges)) {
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
          }
          const rawSlice = content.slice(start, parsedTag.end)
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
          const fallbackSlice = content.slice(
            start,
            Math.min(content.length, start + 2048)
          )
          const rawUrls = extractRawHtmlImgUrls(fallbackSlice)
          for (const u of rawUrls) addRef(u)
          if (rawUrls.length === 0 || fallbackSlice.includes("{")) {
            hasUncertainImgSrc = true
          }
        }
      }

      const nonCodeWorking = applyMaskedRanges(working, codeRanges)
      const neutralizedForTree = neutralizeStandaloneWrapperTags(nonCodeWorking)
      const tree = commonMarkFallbackParser.parse(neutralizedForTree)
      const definitions = new Map()
      visit(tree, "definition", (def) => {
        if (typeof def.identifier === "string" && typeof def.url === "string") {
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

export async function syncArticleMediaReferences(
  client,
  article,
  assetIdByNormalizedUrl
) {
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

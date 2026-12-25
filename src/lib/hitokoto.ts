const hitokotoCategories = ["a", "b", "c", "d", "e", "i"] as const

const fallbackQuotes = [
  "先整理命名、边界和证据，再决定是否继续深入。",
  "记录那些会重复出现的结构，路径才不会只依赖记忆。",
  "给后来抵达的人留下足够诚实的说明，而不是夸张的传奇。",
] as const

type HitokotoResponse = {
  hitokoto?: unknown
}

function createHitokotoUrl(slot: number) {
  const url = new URL("https://v1.hitokoto.cn/")

  for (const category of hitokotoCategories) {
    url.searchParams.append("c", category)
  }

  url.searchParams.set("encode", "json")
  url.searchParams.set("min_length", String(slot))
  url.searchParams.set("max_length", "80")

  return url.toString()
}

async function fetchHitokoto(slot: number) {
  try {
    const response = await fetch(createHitokotoUrl(slot), {
      signal: AbortSignal.timeout(4000),
    })

    if (!response.ok) {
      return null
    }

    const data = (await response.json()) as HitokotoResponse

    return typeof data.hitokoto === "string" && data.hitokoto.trim()
      ? data.hitokoto.trim()
      : null
  } catch {
    return null
  }
}

async function fetchHitokotoQuotes(
  count: number,
  previous: readonly string[] = fallbackQuotes
) {
  let fetchedCount = 0
  const resolved: string[] = []
  const seen = new Set<string>()

  for (let slot = 0; slot < count; slot += 1) {
    const fetched = await fetchHitokoto(slot)
    if (fetched) fetchedCount++
    const candidate =
      fetched && !seen.has(fetched)
        ? fetched
        : (previous.find((quote) => !seen.has(quote)) ??
          fallbackQuotes.find((quote) => !seen.has(quote)) ??
          fallbackQuotes[slot % fallbackQuotes.length])

    seen.add(candidate)
    resolved.push(candidate)

    if (slot < count - 1) {
      await new Promise((resolve) => setTimeout(resolve, 550))
    }
  }

  return { quotes: resolved, fetchedCount }
}

let quotes: readonly string[] = fallbackQuotes
let expires = 0
let refreshing = false

async function refreshQuotes() {
  refreshing = true
  try {
    const result = await fetchHitokotoQuotes(3, quotes)
    if (result.fetchedCount) quotes = result.quotes
    expires = Date.now() + (result.fetchedCount === 3 ? 3_600_000 : 60_000)
  } finally {
    refreshing = false
  }
}

export async function getHitokotoQuotes(count = 3) {
  if (count !== 3) return (await fetchHitokotoQuotes(count)).quotes
  if (!refreshing && expires <= Date.now()) void refreshQuotes()
  return [...quotes]
}

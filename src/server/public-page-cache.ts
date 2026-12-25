import { cacheOutcome } from "./performance"

type CacheOptions = {
  ttlMs?: number
  maxEntries?: number
  maxBytes?: number
  maxEntryBytes?: number
}

type CachedPage = {
  body: Uint8Array<ArrayBuffer>
  headers: Headers
  expiresAt: number
}

const publicPath =
  /^\/(?:about|articles(?:\/[^/]+)?|tags(?:\/[^/]+)?|categories(?:\/[^/]+)?)?\/?$/

function cacheKey(request: Request) {
  const url = new URL(request.url)
  if (request.method !== "GET" || !publicPath.test(url.pathname)) {
    cacheOutcome("route")
    return null
  }
  if (url.search) {
    cacheOutcome("query")
    return null
  }
  if (
    request.headers.has("authorization") ||
    request.headers.has("range") ||
    /\bno-(?:cache|store)\b/i.test(
      request.headers.get("cache-control") ?? ""
    ) ||
    /\bno-cache\b/i.test(request.headers.get("pragma") ?? "")
  ) {
    cacheOutcome("headers")
    return null
  }

  // Only engagement APIs read this visitor ID. All other cookies, including
  // chunked or future session cookies, conservatively bypass shared HTML.
  const cookies = (request.headers.get("cookie") ?? "").split(";")
  if (
    cookies.some((cookie) => {
      const name = cookie.split("=", 1)[0].trim()
      return name && name !== "level_insouciant_behavior_id"
    })
  ) {
    cacheOutcome("cookie")
    return null
  }

  return url.origin + url.pathname
}

/** Anonymous HTML only. Browser/CDN caching stays disabled so writes take effect immediately. */
export class PublicPageCache {
  private pages = new Map<string, CachedPage>()
  private pending = new Map<
    string,
    { done: Promise<void>; release: () => void }
  >()
  private bytes = 0
  private generation = 0
  private ttlMs: number
  private maxEntries: number
  private maxBytes: number
  private maxEntryBytes: number
  private archiveBytes: number

  constructor(options: CacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 60_000
    this.maxEntries = options.maxEntries ?? 64
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024
    this.archiveBytes = Math.min(
      options.maxEntryBytes ?? 4 * 1024 * 1024,
      this.maxBytes
    )
    this.maxEntryBytes = Math.min(
      options.maxEntryBytes ?? 2 * 1024 * 1024,
      this.maxBytes
    )
  }

  clear() {
    this.generation++
    for (const pending of this.pending.values()) pending.release()
    this.pages.clear()
    this.bytes = 0
  }

  private remove(key: string) {
    const page = this.pages.get(key)
    if (page) {
      this.bytes -= page.body.byteLength
      this.pages.delete(key)
    }
  }

  private store(key: string, body: Uint8Array<ArrayBuffer>, headers: Headers) {
    this.remove(key)
    while (
      this.pages.size >= this.maxEntries ||
      this.bytes + body.byteLength > this.maxBytes
    ) {
      this.remove(this.pages.keys().next().value!)
    }
    this.pages.set(key, { body, headers, expiresAt: Date.now() + this.ttlMs })
    this.bytes += body.byteLength
  }

  async respond(
    request: Request,
    render: () => Promise<Response>
  ): Promise<Response> {
    const key = cacheKey(request)
    if (!key) return render()

    const previous = this.pending.get(key)
    const generation = this.generation
    if (previous) await previous.done

    const cached = this.pages.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      this.pages.delete(key)
      this.pages.set(key, cached)
      const headers = new Headers(cached.headers)
      cacheOutcome(previous ? "coalesced" : "hit")
      headers.set("x-page-cache", "HIT")
      return new Response(cached.body, { headers })
    }
    this.remove(key)

    // Fall back independently after an uncacheable response or a slow reader.
    // An invalidation starts a new generation, which may elect its own leader.
    if (previous && generation !== this.generation)
      return this.respond(request, render)
    if (previous || this.pending.size >= this.maxEntries) {
      cacheOutcome("fallback")
      return render()
    }
    cacheOutcome("miss")
    const { promise: done, resolve } = Promise.withResolvers<void>()
    const release = () => {
      clearTimeout(timer)
      if (this.pending.get(key)?.done === done) this.pending.delete(key)
      resolve()
    }
    const timer = setTimeout(release, 500)
    this.pending.set(key, { done, release })
    try {
      return this.capture(key, generation, await render(), release)
    } catch (error) {
      release()
      throw error
    }
  }

  private capture(
    key: string,
    generation: number,
    response: Response,
    release: () => void
  ) {
    if (
      response.status !== 200 ||
      !response.body ||
      !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "") ||
      response.headers.has("set-cookie") ||
      response.headers.has("vary")
    ) {
      cacheOutcome("uncacheable")
      release()
      return response
    }

    const headers = new Headers(response.headers)
    headers.set("x-page-cache", "MISS")
    // The full archive renders every card. Keep the same total eviction budget.
    const path = new URL(key).pathname
    const limit =
      path === "/articles" || path === "/articles/"
        ? this.archiveBytes
        : this.maxEntryBytes
    let chunks: Uint8Array[] = []
    let bytes = 0
    const stream = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        bytes += chunk.byteLength
        if (bytes <= limit) chunks.push(chunk.slice())
        else if (chunks.length || bytes === chunk.byteLength) {
          cacheOutcome("oversized")
          chunks = []
          release()
        }
        controller.enqueue(chunk)
      },
      flush: () => {
        // Do not restore old HTML after a content write or retain large pages.
        if (generation !== this.generation || bytes > limit) return
        const complete = new Uint8Array(bytes)
        let offset = 0
        for (const chunk of chunks) {
          complete.set(chunk, offset)
          offset += chunk.byteLength
        }
        this.store(key, complete, headers)
        release()
      },
    })
    // pipeTo also settles on upstream errors and downstream cancellation.
    void response.body.pipeTo(stream.writable).then(release, release)
    return new Response(stream.readable, { headers })
  }
}

export const publicPageCache = new PublicPageCache()

export function invalidatePublicPages() {
  publicPageCache.clear()
}

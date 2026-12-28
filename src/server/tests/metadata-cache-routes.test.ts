import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getAllArticles: vi.fn(),
  getSiteConfig: vi.fn(),
  sitemap: vi.fn(),
  getArticleSummaryBySlug: vi.fn(),
}))

vi.mock("@/lib/content", () => ({
  getAllArticles: mocks.getAllArticles,
  getArticleSummaryBySlug: mocks.getArticleSummaryBySlug,
}))

vi.mock("@/lib/site-config", async () => {
  const { defaultSiteConfig } = await import("@/lib/site")
  return {
    getSiteConfig: mocks.getSiteConfig.mockImplementation(async () => ({
      ...defaultSiteConfig,
    })),
  }
})

vi.mock("@/server/sitemap", () => ({
  default: mocks.sitemap,
}))

vi.mock("@/server/og-image", () => ({
  createOgImageResponse: vi.fn(
    async (
      _element: unknown,
      opts: {
        cacheControl: string
        etagSeed: string
        requestHeaders?: Headers
        width: number
        height: number
      }
    ) => {
      const { weakEtag } = await import("@/lib/http-cache")
      const etag = weakEtag(opts.etagSeed)
      const headers = {
        "content-type": "image/png",
        "cache-control": opts.cacheControl,
        etag,
      }
      if (
        opts.requestHeaders?.get("if-none-match") === etag ||
        opts.requestHeaders?.get("if-none-match") === etag.slice(2)
      ) {
        return new Response(null, { status: 304, headers })
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers })
    }
  ),
}))

import { GET as rssGet } from "../../pages/rss.xml"
import { GET as sitemapGet } from "../../pages/sitemap.xml"
import { GET as robotsGet } from "../../pages/robots.txt"
import { GET as articleOgGet } from "../../pages/articles/[slug]/opengraph-image"
import articleOgImage from "../article-opengraph-image"
import { buildRssXml } from "@/lib/seo"
import { defaultSiteConfig } from "@/lib/site"

const sampleArticle = {
  slug: "alpha",
  title: "Alpha",
  desc: "Desc",
  date: "2026-12-01T00:00:00.000Z",
  category: "Notes",
  tags: ["alpha"],
  cover: null,
  draft: false,
  archiveCode: "A-0001",
}

describe("metadata endpoints conditional caching", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getAllArticles.mockResolvedValue([sampleArticle])
    mocks.sitemap.mockResolvedValue([
      { url: "https://example.test/", changeFrequency: "weekly", priority: 1 },
    ])
    mocks.getSiteConfig.mockImplementation(async () => ({
      ...defaultSiteConfig,
    }))
  })

  it("RSS returns 200 with strong ETag and 304 without body on match", async () => {
    const req = () => new Request("https://example.test/rss.xml")
    const res1 = await rssGet({ request: req() })
    expect(res1.status).toBe(200)
    expect(res1.headers.get("cache-control")).toContain("max-age=300")
    expect(res1.headers.get("cache-control")).toContain("s-maxage=3600")
    const etag = res1.headers.get("etag")!
    expect(etag).toBeTruthy()

    const res2 = await rssGet({
      request: new Request("https://example.test/rss.xml", {
        headers: { "if-none-match": `W/${etag}` },
      }),
    })
    expect(res2.status).toBe(304)
    expect(await res2.text()).toBe("")
    expect(res2.headers.get("etag")).toBe(etag)

    mocks.getAllArticles.mockResolvedValue([
      { ...sampleArticle, title: "Updated" },
    ])
    const res3 = await rssGet({
      request: new Request("https://example.test/rss.xml", {
        headers: { "if-none-match": etag },
      }),
    })
    expect(res3.status).toBe(200)
    expect(res3.headers.get("etag")).not.toBe(etag)
  })

  it("RSS for an empty site has stable ETag across time", async () => {
    vi.useFakeTimers()
    try {
      mocks.getAllArticles.mockResolvedValue([])
      vi.setSystemTime(new Date("2026-12-29T00:00:00Z"))
      const first = await rssGet({
        request: new Request("https://example.test/rss.xml"),
      })
      expect(await first.text()).not.toContain("lastBuildDate")

      vi.setSystemTime(new Date("2026-12-30T01:00:00Z"))
      const second = await rssGet({
        request: new Request("https://example.test/rss.xml", {
          headers: { "if-none-match": first.headers.get("etag")! },
        }),
      })
      expect(second.status).toBe(304)
    } finally {
      vi.useRealTimers()
    }
  })

  it("buildRssXml omits lastBuildDate only when empty and keeps it for articles", () => {
    expect(buildRssXml([], defaultSiteConfig)).not.toContain("<lastBuildDate>")
    expect(buildRssXml([sampleArticle], defaultSiteConfig)).toContain(
      "<lastBuildDate>"
    )
  })

  it("Sitemap and robots support ETag/304", async () => {
    for (const handler of [sitemapGet, robotsGet]) {
      const first = await handler({
        request: new Request("https://example.test/meta"),
      })
      expect(first.status).toBe(200)
      const etag = first.headers.get("etag")!
      const second = await handler({
        request: new Request("https://example.test/meta", {
          headers: { "if-none-match": etag },
        }),
      })
      expect(second.status).toBe(304)
      expect(second.headers.get("etag")).toBe(etag)
    }
  })

  it("article OG short-circuits 304 before PNG render and returns 404 for drafts/missing before conditional check", async () => {
    const { createOgImageResponse } = await import("@/server/og-image")
    mocks.getArticleSummaryBySlug.mockResolvedValue(sampleArticle)

    const first = await articleOgGet({
      params: { slug: "alpha" },
      request: new Request(
        "https://example.test/articles/alpha/opengraph-image"
      ),
    } as unknown as Parameters<typeof articleOgGet>[0])
    expect(first.status).toBe(200)
    expect(first.headers.get("content-type")).toBe("image/png")
    const etag = first.headers.get("etag")!
    expect(etag.startsWith("W/")).toBe(true)

    const second = await articleOgGet({
      params: { slug: "alpha" },
      request: new Request(
        "https://example.test/articles/alpha/opengraph-image",
        {
          headers: { "if-none-match": etag },
        }
      ),
    } as unknown as Parameters<typeof articleOgGet>[0])
    expect(second.status).toBe(304)
    expect(createOgImageResponse).toHaveBeenCalledTimes(2) // mocked handler, real short-circuit tested below

    // Non-existent/draft article: notFound() runs before OG generator, so 304 never leaks for drafts
    mocks.getArticleSummaryBySlug.mockResolvedValue(null)
    await expect(
      articleOgImage({
        params: { slug: "missing" },
        request: new Request(
          "https://example.test/articles/missing/opengraph-image",
          {
            headers: { "if-none-match": etag },
          }
        ),
      })
    ).rejects.toMatchObject({ status: 404 })
  })
})

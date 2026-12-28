import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  searchArticles: vi.fn(),
}))

vi.mock("@/lib/content", () => ({
  searchArticles: mocks.searchArticles,
}))

vi.mock("@/lib/site-config", async () => {
  const { defaultSiteConfig } = await import("@/lib/site")
  return {
    getSiteConfig: vi.fn(async () => ({
      ...defaultSiteConfig,
      name: "Test Site",
      url: "https://example.test",
    })),
  }
})

import { load, generateMetadata } from "../pages/search-index"
import { GET } from "../../pages/api/search"

describe("search SSR loader and API consistency", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("uses the same first trimmed q value for SSR and API", async () => {
    mocks.searchArticles.mockResolvedValue([
      { slug: "a", title: "A" },
    ])
    const params = new URLSearchParams("q=%20%E6%B0%B4%20&q=other")

    const loaded = await load({ searchParams: params })
    expect(loaded.q).toBe("水")
    expect(loaded.initialResults).toEqual([{ slug: "a", title: "A" }])
    expect(loaded.initialError).toBeNull()
    expect(mocks.searchArticles).toHaveBeenCalledWith("水")

    const response = await GET({
      request: new Request(`http://localhost/api/search?${params}`),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ results: [{ slug: "a", title: "A" }] })
    expect(mocks.searchArticles).toHaveBeenLastCalledWith("水")
    expect(mocks.searchArticles).toHaveBeenCalledTimes(2)
  })

  it("skips searchArticles for blank q in both SSR and API", async () => {
    const loaded = await load({
      searchParams: new URLSearchParams("q=+++"),
    })
    expect(loaded).toEqual({
      q: "",
      initialResults: null,
      initialError: null,
    })
    const response = await GET({
      request: new Request("http://localhost/api/search?q=+++"),
    })
    expect(await response.json()).toEqual({ results: [] })
    expect(mocks.searchArticles).not.toHaveBeenCalled()
  })

  it("captures SSR search failures as initialError without throwing", async () => {
    mocks.searchArticles.mockRejectedValue(new Error("db down"))
    const loaded = await load({
      searchParams: new URLSearchParams("q=alpha"),
    })
    expect(loaded.q).toBe("alpha")
    expect(loaded.initialResults).toBeNull()
    expect(loaded.initialError).toBe("SEARCH_FAILED")

    const response = await GET({
      request: new Request("http://localhost/api/search?q=alpha"),
    })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "SEARCH_FAILED" })
  })

  it("keeps search pages noindex, follow", async () => {
    const metadata = await generateMetadata()
    expect(metadata.robots).toEqual({ index: false, follow: true })
  })
})

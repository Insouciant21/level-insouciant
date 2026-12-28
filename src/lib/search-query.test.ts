import { describe, expect, it } from "vitest"

import { readSearchQuery } from "./search-query"

describe("readSearchQuery", () => {
  it("trims and reads the first q parameter consistently", () => {
    const params = new URLSearchParams("q=%20%20foo%20%20&q=bar")
    expect(readSearchQuery(params)).toBe("foo")
  })

  it("returns empty string for missing or whitespace-only q", () => {
    expect(readSearchQuery(new URLSearchParams())).toBe("")
    expect(readSearchQuery(new URLSearchParams("q=+++"))).toBe("")
  })

  it("preserves short CJK queries", () => {
    expect(readSearchQuery(new URLSearchParams("q=%E6%B0%B4"))).toBe("水")
  })
})

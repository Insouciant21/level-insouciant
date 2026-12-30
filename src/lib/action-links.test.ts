import { describe, expect, it } from "vitest"
import * as links from "./action-links"

describe("action-links", () => {
  it("exports string form URLs targeting /forms so native forms never trigger React RPC", () => {
    const entries = Object.entries(links)
    expect(entries).toHaveLength(22)
    for (const [exportName, value] of entries) {
      expect(typeof value).toBe("string")
      expect(value).toBe(`/forms?_action=${exportName}`)
    }
  })
})

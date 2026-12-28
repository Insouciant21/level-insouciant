import { describe, expect, it } from "vitest"

import config from "../../astro.config.mjs"

describe("astro.config.mjs", () => {
  it("pins canonical origin, disables unused sessions, normalizes trailing slashes", () => {
    expect(config.site).toBe("https://blog.moeblue.top")
    expect(config.trailingSlash).toBe("never")
    expect(config.session).toBe(false)
    expect(config.security?.actionBodySizeLimit).toBe(10 * 1024 * 1024)
    expect(config.security?.allowedDomains).toEqual(
      expect.arrayContaining([
        { protocol: "https", hostname: "blog.moeblue.top" },
        { hostname: "localhost" },
        { hostname: "127.0.0.1" },
      ])
    )
  })
})

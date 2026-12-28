import { createElement } from "react"
import { describe, expect, it } from "vitest"

import { createOgImageResponse } from "@/server/og-image"

const baseOptions = {
  width: 1200,
  height: 630,
  cacheControl:
    "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
  etagSeed: "test-seed-1",
}

describe("createOgImageResponse real rendering with weak ETag", () => {
  it("renders a valid PNG on first call and returns 304 without PNG render on matching If-None-Match", async () => {
    const element = createElement(
      "div",
      { style: { display: "flex", fontSize: 32 } },
      "Hello"
    )
    const first = await createOgImageResponse(element, baseOptions)
    expect(first.status).toBe(200)
    expect(first.headers.get("content-type")).toBe("image/png")
    const etag = first.headers.get("etag")!
    expect(etag.startsWith('W/"')).toBe(true)
    const bytes = new Uint8Array(await first.arrayBuffer())
    expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([137, 80, 78, 71])

    const second = await createOgImageResponse(element, {
      ...baseOptions,
      requestHeaders: new Headers({ "if-none-match": etag }),
    })
    expect(second.status).toBe(304)
    expect(second.headers.get("etag")).toBe(etag)
    expect(second.headers.get("cache-control")).toContain("s-maxage=3600")
    expect((await second.arrayBuffer()).byteLength).toBe(0)

    // Content change produces a new ETag and fresh PNG
    const changed = await createOgImageResponse(
      createElement(
        "div",
        { style: { display: "flex", fontSize: 32 } },
        "Changed"
      ),
      {
        ...baseOptions,
        etagSeed: "test-seed-2",
        requestHeaders: new Headers({ "if-none-match": etag }),
      }
    )
    expect(changed.status).toBe(200)
    expect(changed.headers.get("etag")).not.toBe(etag)
  }, 30_000)
})

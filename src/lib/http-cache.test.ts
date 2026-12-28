import { describe, expect, it } from "vitest"

import {
  conditionalResponse,
  isNotModified,
  strongEtag,
  weakEtag,
} from "./http-cache"

function headersFor(value?: string): Headers {
  return new Headers(value === undefined ? {} : { "if-none-match": value })
}

describe("http-cache validators", () => {
  it("produces deterministic strong ETags and changes when content changes", () => {
    expect(strongEtag("abc")).toBe(strongEtag("abc"))
    expect(strongEtag("abc")).not.toBe(strongEtag("abd"))
    expect(strongEtag("abc")).toMatch(/^"[0-9a-f]{64}"$/)
  })

  it("matches exact strong tag, weak tag, list with commas inside opaque tags, and wildcard", () => {
    const etag = strongEtag("payload")
    expect(isNotModified(headersFor(etag), etag)).toBe(true)
    expect(isNotModified(headersFor(`W/${etag}`), etag)).toBe(true)
    expect(isNotModified(headersFor(`"other", W/${etag}`), etag)).toBe(true)
    expect(isNotModified(headersFor("*"), etag)).toBe(true)
    expect(isNotModified(headersFor(undefined), etag)).toBe(false)
  })

  it("supports weak comparison against W/ opaque tags", () => {
    const etag = weakEtag("seed")
    expect(isNotModified(headersFor(etag), etag)).toBe(true)
    expect(isNotModified(headersFor(etag.slice(2)), etag)).toBe(true)
    expect(isNotModified(headersFor(`W/${etag.slice(2)}`), etag)).toBe(true)
  })

  it("only honors wildcard * when it is the sole field value (never inside a list)", () => {
    expect(isNotModified(headersFor(" * "), '"anything"')).toBe(true)
    expect(isNotModified(headersFor('"old", *'), '"current"')).toBe(false)
    expect(isNotModified(headersFor('*, "other"'), '"current"')).toBe(false)
  })

  it("handles opaque tags containing commas and ignores malformed entries", () => {
    expect(isNotModified(headersFor('"a,b", "c"'), '"a,b"')).toBe(true)
    expect(isNotModified(headersFor('"unterminated'), '"unterminated')).toBe(
      false
    )
    expect(isNotModified(headersFor('"bad tag"'), '"bad tag"')).toBe(false)
    expect(isNotModified(headersFor('garbage "ok"'), '"ok"')).toBe(false)
  })

  it("returns 304 with no body and matching headers on conditional hit", async () => {
    const etag = strongEtag("hello")
    const hit = conditionalResponse("hello", headersFor(etag), {
      contentType: "text/plain; charset=utf-8",
      cacheControl: "public, max-age=300",
      etag,
    })
    expect(hit.status).toBe(304)
    expect(await hit.text()).toBe("")
    expect(hit.headers.get("etag")).toBe(etag)
    expect(hit.headers.get("cache-control")).toBe("public, max-age=300")

    const miss = conditionalResponse("hello", headersFor('"stale"'), {
      contentType: "text/plain; charset=utf-8",
      cacheControl: "public, max-age=300",
      etag,
    })
    expect(miss.status).toBe(200)
    expect(await miss.text()).toBe("hello")
  })

  it("builds a weak ETag response via conditionalResponse when weak=true", () => {
    const bare = strongEtag("seed")
    const res = conditionalResponse("", headersFor(`W/${bare}`), {
      contentType: "image/png",
      cacheControl: "public",
      etag: bare,
      weak: true,
    })
    expect(res.status).toBe(304)
    expect(res.headers.get("etag")).toBe(`W/${bare}`)
  })
})

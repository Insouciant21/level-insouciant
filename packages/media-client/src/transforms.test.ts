import { describe, expect, it } from "vitest"

import {
  buildTransformedImageUrl,
  IMAGE_TRANSFORM_PRESETS,
} from "./transforms.js"

describe("transforms", () => {
  const sampleUrl = "https://pic.moeblue.top/media/2026/12/hero.png"

  it("returns original URL when disabled", () => {
    expect(
      buildTransformedImageUrl(sampleUrl, "display", {
        enabled: false,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe(sampleUrl)
  })

  it("builds canonical Cloudflare Image Transformations URLs for locked presets", () => {
    expect(
      buildTransformedImageUrl(sampleUrl, "thumb", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe(
      `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.thumb}/media/2026/12/hero.png`
    )

    expect(
      buildTransformedImageUrl(sampleUrl, "display", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top/",
      })
    ).toBe(
      `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.display}/media/2026/12/hero.png`
    )
  })

  it("skips external domains, HTTP local URLs, GIFs, SVGs, already-transformed URLs, and scheme-like paths", () => {
    expect(
      buildTransformedImageUrl("https://other.example.com/a.png", "display", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe("https://other.example.com/a.png")

    expect(
      buildTransformedImageUrl("http://127.0.0.1:8787/local-r2/a.png", "thumb", {
        enabled: true,
        publicBaseUrl: "http://127.0.0.1:8787/local-r2",
      })
    ).toBe("http://127.0.0.1:8787/local-r2/a.png")

    expect(
      buildTransformedImageUrl("https://pic.moeblue.top/media/anim.gif", "display", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe("https://pic.moeblue.top/media/anim.gif")

    expect(
      buildTransformedImageUrl("https://pic.moeblue.top/media/icon.svg", "thumb", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe("https://pic.moeblue.top/media/icon.svg")

    const already = `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.thumb}/media/a.png`
    expect(
      buildTransformedImageUrl(already, "display", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe(already)

    // Path beginning with another URL or protocol-relative prefix must not be rewritten
    const nestedHttps =
      "https://pic.moeblue.top/https://other.moeblue.top/secret.png"
    expect(
      buildTransformedImageUrl(nestedHttps, "display", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe(nestedHttps)

    const nestedHttp =
      "https://pic.moeblue.top/http://other.moeblue.top/secret.png"
    expect(
      buildTransformedImageUrl(nestedHttp, "thumb", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe(nestedHttp)

    const protoRel = "https://pic.moeblue.top//other.moeblue.top/secret.png"
    expect(
      buildTransformedImageUrl(protoRel, "display", {
        enabled: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toBe(protoRel)
  })
})

import { describe, expect, it } from "vitest"

import {
  buildCdnPurgeUrls,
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

  it("skips external domains, HTTP local URLs, GIFs, SVGs, and already-transformed URLs", () => {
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
  })

  it("builds CDN purge URLs including locked presets when enabled", () => {
    expect(buildCdnPurgeUrls(sampleUrl, { includeTransforms: false })).toEqual([
      sampleUrl,
    ])

    expect(
      buildCdnPurgeUrls(sampleUrl, {
        includeTransforms: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toEqual([
      sampleUrl,
      `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.thumb}/media/2026/12/hero.png`,
      `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.display}/media/2026/12/hero.png`,
    ])

    // Animated GIF only purges original URL
    expect(
      buildCdnPurgeUrls("https://pic.moeblue.top/media/anim.gif", {
        includeTransforms: true,
        publicBaseUrl: "https://pic.moeblue.top",
      })
    ).toEqual(["https://pic.moeblue.top/media/anim.gif"])
  })
})

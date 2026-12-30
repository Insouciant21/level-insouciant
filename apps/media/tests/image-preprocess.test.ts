import { describe, expect, it } from "vitest"

import {
  computeTargetDimensions,
  DEFAULT_PREPROCESS_SETTINGS,
  isAnimatedImageBytes,
  parsePreprocessSettingsJson,
  rewriteFilenameExtension,
  shouldPreprocessMime,
  summarizeBatchUnlinkSelection,
} from "../src/web/image-preprocess-utils"

describe("client-side upload image preprocessing helpers", () => {
  it("defaults to stripping EXIF ON and WebP conversion / resize OFF", () => {
    expect(DEFAULT_PREPROCESS_SETTINGS).toEqual({
      stripExif: true,
      convertToWebp: false,
      maxDimension: null,
      quality: 0.9,
    })
    expect(parsePreprocessSettingsJson(null)).toEqual(
      DEFAULT_PREPROCESS_SETTINGS
    )
    expect(parsePreprocessSettingsJson("{bad-json")).toEqual(
      DEFAULT_PREPROCESS_SETTINGS
    )
    expect(
      parsePreprocessSettingsJson(
        JSON.stringify({
          stripExif: false,
          convertToWebp: true,
          maxDimension: 1920,
          quality: 0.85,
        })
      )
    ).toEqual({
      stripExif: false,
      convertToWebp: true,
      maxDimension: 1920,
      quality: 0.85,
    })
    // Rejects arbitrary out-of-whitelist maxDimension values
    expect(
      parsePreprocessSettingsJson(JSON.stringify({ maxDimension: 123 })).maxDimension
    ).toBeNull()
  })

  it("downscales proportionally without upscaling", () => {
    expect(computeTargetDimensions(4000, 3000, 2000)).toEqual({
      width: 2000,
      height: 1500,
      resized: true,
    })
    expect(computeTargetDimensions(1200, 800, 1920)).toEqual({
      width: 1200,
      height: 800,
      resized: false,
    })
    expect(computeTargetDimensions(4000, 3000, null)).toEqual({
      width: 4000,
      height: 3000,
      resized: false,
    })
  })

  it("rewrites filename extension cleanly when converting format", () => {
    expect(rewriteFilenameExtension("IMG_001.JPG", "image/webp")).toBe(
      "IMG_001.webp"
    )
    expect(rewriteFilenameExtension("shot.png", "image/webp")).toBe("shot.webp")
    expect(rewriteFilenameExtension("noext", "image/webp")).toBe("noext.webp")
  })

  it("always skips GIFs and respects disabled settings", () => {
    expect(
      shouldPreprocessMime("image/gif", {
        stripExif: true,
        convertToWebp: true,
        maxDimension: 1440,
        quality: 0.9,
      })
    ).toBe(false)

    expect(
      shouldPreprocessMime("image/jpeg", DEFAULT_PREPROCESS_SETTINGS)
    ).toBe(true)

    expect(
      shouldPreprocessMime("image/jpeg", {
        stripExif: false,
        convertToWebp: false,
        maxDimension: null,
        quality: 0.9,
      })
    ).toBe(false)
  })

  it("detects animated WebP and APNG headers while allowing static WebP and PNG", () => {
    const enc = new TextEncoder()

    // Minimal static PNG: signature + IHDR (0 bytes) + IDAT (0 bytes)
    const staticPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 0, ...enc.encode("IHDR"), 0, 0, 0, 0,
      0, 0, 0, 0, ...enc.encode("IDAT"), 0, 0, 0, 0,
    ])
    expect(isAnimatedImageBytes(staticPng, "image/png")).toBe(false)

    // APNG: signature + IHDR + acTL before IDAT
    const apng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 0, ...enc.encode("IHDR"), 0, 0, 0, 0,
      0, 0, 0, 8, ...enc.encode("acTL"), 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, ...enc.encode("IDAT"), 0, 0, 0, 0,
    ])
    expect(isAnimatedImageBytes(apng, "image/png")).toBe(true)

    // Static WebP with VP8X flag bit 1 = 0
    const staticWebp = new Uint8Array([
      ...enc.encode("RIFF"), 30, 0, 0, 0, ...enc.encode("WEBP"),
      ...enc.encode("VP8X"), 10, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
    expect(isAnimatedImageBytes(staticWebp, "image/webp")).toBe(false)

    // Animated WebP with VP8X animation bit 0x02 set
    const animatedWebp = new Uint8Array([
      ...enc.encode("RIFF"), 30, 0, 0, 0, ...enc.encode("WEBP"),
      ...enc.encode("VP8X"), 10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
    expect(isAnimatedImageBytes(animatedWebp, "image/webp")).toBe(true)
  })

  it("accounts for multiple selected refs of the same object in batch-unlink summary", () => {
    // Selecting both remaining refs of objA (refCount=2) drops objA to 0 refs (GC!),
    // while selecting 1 of 3 refs of objB leaves objB shared (2 remaining).
    const summary = summarizeBatchUnlinkSelection([
      { id: "objA", refCount: 2 },
      { id: "objA", refCount: 2 },
      { id: "objB", refCount: 3 },
      { id: "objC", refCount: 1 },
    ])
    expect(summary).toEqual({
      selectedRefCount: 4,
      uniqueObjectCount: 3,
      sharedObjectCount: 1,
      zeroRefObjectCount: 2,
    })
  })
})

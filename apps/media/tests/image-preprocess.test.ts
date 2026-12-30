import { describe, expect, it } from "vitest"

import {
  computeTargetDimensions,
  DEFAULT_PREPROCESS_SETTINGS,
  parsePreprocessSettingsJson,
  rewriteFilenameExtension,
  shouldPreprocessMime,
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
})

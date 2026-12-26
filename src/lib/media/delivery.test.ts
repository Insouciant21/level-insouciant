import { afterEach, describe, expect, it } from "vitest"
import { IMAGE_TRANSFORM_PRESETS } from "@level-insouciant/media-client"

import {
  getBlogMediaDeliveryCacheKey,
  getBlogMediaTransformConfig,
  resolveBlogMediaUrl,
} from "@/lib/media/delivery"

const ENV_KEYS = [
  "MEDIA_TRANSFORM_ENABLED",
  "MEDIA_PUBLIC_BASE_URL",
  "R2_PUBLIC_BASE_URL",
  "OSS_PUBLIC_BASE_URL",
  "COS_PUBLIC_BASE_URL",
] as const

const originalEnv = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]])
)

afterEach(() => {
  for (const key of ENV_KEYS) {
    const prev = originalEnv.get(key)
    if (prev === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = prev
    }
  }
})

describe("blog media delivery", () => {
  it("stays disabled by default and when no public base URL is configured", () => {
    delete process.env.MEDIA_TRANSFORM_ENABLED
    delete process.env.MEDIA_PUBLIC_BASE_URL
    delete process.env.R2_PUBLIC_BASE_URL
    expect(getBlogMediaTransformConfig()).toEqual({
      enabled: false,
      publicBaseUrl: null,
    })
    expect(getBlogMediaDeliveryCacheKey()).toBe("tx:off")

    // Enabled without an explicit allowlisted base URL must stay off
    process.env.MEDIA_TRANSFORM_ENABLED = "true"
    expect(getBlogMediaTransformConfig()).toEqual({
      enabled: false,
      publicBaseUrl: null,
    })
    expect(
      resolveBlogMediaUrl("https://pic.moeblue.top/media/a.png", "display")
    ).toBe("https://pic.moeblue.top/media/a.png")
  })

  it("rewrites only allowlisted HTTPS static images and preserves GIFs and external URLs", () => {
    process.env.MEDIA_TRANSFORM_ENABLED = "true"
    process.env.MEDIA_PUBLIC_BASE_URL = "https://pic.moeblue.top/"

    expect(getBlogMediaDeliveryCacheKey()).toBe("tx:https://pic.moeblue.top")
    expect(
      resolveBlogMediaUrl("https://pic.moeblue.top/media/hero.png", "display")
    ).toBe(
      `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.display}/media/hero.png`
    )
    expect(
      resolveBlogMediaUrl("https://pic.moeblue.top/media/hero.png", "thumb")
    ).toBe(
      `https://pic.moeblue.top/cdn-cgi/image/${IMAGE_TRANSFORM_PRESETS.thumb}/media/hero.png`
    )
    expect(
      resolveBlogMediaUrl("https://pic.moeblue.top/media/anim.gif", "display")
    ).toBe("https://pic.moeblue.top/media/anim.gif")
    expect(
      resolveBlogMediaUrl("https://cdn.example.com/photo.jpg", "display")
    ).toBe("https://cdn.example.com/photo.jpg")
  })
})

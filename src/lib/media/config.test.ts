import { afterEach, describe, expect, it, vi } from "vitest"

import { getRemoteMediaServiceConfig } from "@/lib/media/config"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("remote media service configuration", () => {
  it("throws MEDIA_SERVICE_UNAVAILABLE when URL or token is missing", () => {
    vi.stubEnv("MEDIA_SERVICE_URL", "")
    vi.stubEnv("MEDIA_SERVICE_TOKEN", "")
    expect(() => getRemoteMediaServiceConfig()).toThrow(
      "MEDIA_SERVICE_UNAVAILABLE"
    )

    vi.stubEnv("MEDIA_SERVICE_URL", "https://media.example.com")
    expect(() => getRemoteMediaServiceConfig()).toThrow(
      "MEDIA_SERVICE_UNAVAILABLE"
    )
  })

  it("normalizes trailing slashes on MEDIA_SERVICE_URL", () => {
    vi.stubEnv("MEDIA_SERVICE_URL", " https://media.example.com/// ")
    vi.stubEnv("MEDIA_SERVICE_TOKEN", " im_token_123 ")

    expect(getRemoteMediaServiceConfig()).toEqual({
      baseUrl: "https://media.example.com",
      token: "im_token_123",
    })
  })
})

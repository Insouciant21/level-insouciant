import { describe, expect, it, vi } from "vitest"

import {
  buildPublicUrl,
  canStartUpload,
  createMediaServiceClient,
  createUploadScheduler,
  detectImageSignature,
  MAX_MEDIA_FILE_SIZE,
  MediaServiceError,
  normalizeSearchText,
  validateImageFileMetadata,
  validateImageSignature,
} from "./index.js"

describe("image validation", () => {
  it("validates supported metadata and rejects mismatched or oversized files", () => {
    expect(
      validateImageFileMetadata({
        filename: "photo.JPG",
        mimeType: "image/jpeg",
        sizeBytes: 1024,
      })
    ).toBe("image/jpeg")

    expect(() =>
      validateImageFileMetadata({
        filename: "huge.png",
        mimeType: "image/png",
        sizeBytes: MAX_MEDIA_FILE_SIZE + 1,
      })
    ).toThrow("MEDIA_FILE_TOO_LARGE")

    expect(() =>
      validateImageFileMetadata({
        filename: "spoof.jpg",
        mimeType: "image/png",
        sizeBytes: 128,
      })
    ).toThrow("INVALID_MEDIA_TYPE")

    expect(() =>
      validateImageFileMetadata({
        filename: "empty.png",
        mimeType: "image/png",
        sizeBytes: 0,
      })
    ).toThrow("INVALID_MEDIA_FILE")

    expect(() =>
      validateImageFileMetadata({
        filename: "proto.png",
        mimeType: "toString",
        sizeBytes: 128,
      })
    ).toThrow("INVALID_MEDIA_TYPE")
  })

  it("detects JPEG, PNG, GIF, and WebP magic bytes and rejects forged payloads", () => {
    expect(detectImageSignature(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg"
    )
    expect(
      detectImageSignature(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).toBe("image/png")
    expect(
      detectImageSignature(new TextEncoder().encode("GIF89a\x01\x00"))
    ).toBe("image/gif")
    expect(
      detectImageSignature(new TextEncoder().encode("RIFF\x24\x00\x00\x00WEBP"))
    ).toBe("image/webp")

    expect(detectImageSignature(new Uint8Array(64))).toBeNull()
    expect(
      detectImageSignature(new TextEncoder().encode("<svg></svg>"))
    ).toBeNull()

    expect(() =>
      validateImageSignature(new Uint8Array([0xff, 0xd8, 0xff]), "image/png")
    ).toThrow("INVALID_MEDIA_SIGNATURE")
  })

  it("builds encoded public URLs and normalized search text", () => {
    expect(
      buildPublicUrl("https://pic.moeblue.top/", "images/2026/08/a b.png")
    ).toBe("https://pic.moeblue.top/images/2026/08/a%20b.png")
    expect(
      buildPublicUrl("https://IMG.Test:443/", "images/CaseSensitive.PNG")
    ).toBe("https://img.test/images/CaseSensitive.PNG")
    expect(normalizeSearchText("  封面 图 ", "Cover.PNG")).toBe(
      "封面 图 cover.png"
    )
  })
})

describe("upload scheduler", () => {
  it("respects tiered concurrency limits", () => {
    const MB = 1024 * 1024
    expect(canStartUpload([], 20 * MB)).toBe(true)
    expect(canStartUpload([20 * MB], 1 * MB)).toBe(false)
    expect(canStartUpload([1 * MB, 1 * MB], 1 * MB)).toBe(true)
    expect(canStartUpload([1 * MB, 1 * MB, 1 * MB], 1 * MB)).toBe(false)
    expect(canStartUpload([6 * MB], 6 * MB)).toBe(true)
    expect(canStartUpload([6 * MB, 6 * MB], 1 * MB)).toBe(false)
  })

  it("drains large uploads serially", async () => {
    const MB = 1024 * 1024
    const scheduler = createUploadScheduler()
    let active = 0
    let maxActive = 0

    const makeTask = () =>
      scheduler.schedule(20 * MB, async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 10))
        active -= 1
        return "ok"
      })

    const results = await Promise.all([makeTask(), makeTask()])
    expect(results).toEqual(["ok", "ok"])
    expect(maxActive).toBe(1)
  })

  it("releases concurrency slot even when a scheduled task throws synchronously", async () => {
    const MB = 1024 * 1024
    const scheduler = createUploadScheduler()
    const failing = scheduler.schedule(20 * MB, () => {
      throw new Error("sync boom")
    })
    const following = scheduler.schedule(20 * MB, async () => "recovered")

    await expect(failing).rejects.toThrow("sync boom")
    await expect(following).resolves.toBe("recovered")
    expect(scheduler.activeCount).toBe(0)
  })
})

describe("media service client", () => {
  it("sends bearer token and maps API error codes", async () => {
    const mockFetch = vi.fn<typeof fetch>()
    mockFetch.mockResolvedValueOnce(
      Response.json({
        events: [],
        nextSeq: 5,
        hasMore: false,
      })
    )

    const client = createMediaServiceClient({
      baseUrl: "https://media.moeblue.top/",
      token: "im_test_token",
      fetch: mockFetch,
    })

    const changes = await client.listChanges(3, 50)
    expect(changes.nextSeq).toBe(5)
    expect(mockFetch).toHaveBeenCalledWith(
      "https://media.moeblue.top/api/v1/changes?after=3&limit=50",
      expect.objectContaining({
        headers: expect.any(Headers),
      })
    )
    const sentHeaders = mockFetch.mock.calls[0]?.[1]?.headers as Headers
    expect(sentHeaders.get("Authorization")).toBe("Bearer im_test_token")

    mockFetch.mockResolvedValueOnce(
      Response.json({ error: "MEDIA_ASSET_VERSION_CONFLICT" }, { status: 409 })
    )

    await expect(client.purgeAsset("a1", 2)).rejects.toMatchObject({
      name: "MediaServiceError",
      code: "MEDIA_ASSET_VERSION_CONFLICT",
      status: 409,
    } satisfies Partial<MediaServiceError>)

    mockFetch.mockResolvedValueOnce(new Response("<html>ok</html>", { status: 200 }))
    await expect(client.health()).rejects.toMatchObject({
      name: "MediaServiceError",
      code: "MEDIA_REQUEST_FAILED",
      status: 200,
    } satisfies Partial<MediaServiceError>)

    // Runtime validation of purgeAsset responses
    mockFetch.mockResolvedValueOnce(Response.json({}, { status: 200 }))
    await expect(client.purgeAsset("a1", 2)).rejects.toMatchObject({
      name: "MediaServiceError",
      code: "MEDIA_SERVICE_UNAVAILABLE",
      status: 502,
    } satisfies Partial<MediaServiceError>)

    mockFetch.mockResolvedValueOnce(
      Response.json({ assetId: "a1", status: "PURGING" }, { status: 202 })
    )
    await expect(client.purgeAsset("a1", 2)).rejects.toMatchObject({
      name: "MediaServiceError",
      code: "MEDIA_SERVICE_UNAVAILABLE",
      status: 502,
    } satisfies Partial<MediaServiceError>)

    mockFetch.mockResolvedValueOnce(
      Response.json({ assetId: "other-id", status: "DELETED" }, { status: 200 })
    )
    await expect(client.purgeAsset("a1", 2)).rejects.toMatchObject({
      name: "MediaServiceError",
      code: "MEDIA_SERVICE_UNAVAILABLE",
      status: 502,
    } satisfies Partial<MediaServiceError>)

    mockFetch.mockResolvedValueOnce(
      Response.json(
        { assetId: "a1", status: "DELETED", cachePurged: true },
        { status: 200 }
      )
    )
    await expect(client.purgeAsset("a1", 2)).resolves.toEqual({
      assetId: "a1",
      status: "DELETED",
      cachePurged: true,
    })

    // Runtime validation of unlinkAsset responses
    mockFetch.mockResolvedValueOnce(Response.json({}, { status: 200 }))
    await expect(client.unlinkAsset("a1", 2)).rejects.toMatchObject({
      name: "MediaServiceError",
      code: "MEDIA_SERVICE_UNAVAILABLE",
      status: 502,
    } satisfies Partial<MediaServiceError>)

    mockFetch.mockResolvedValueOnce(
      Response.json(
        { assetId: "a1", pool: "blog", status: "REMOVED", version: 3 },
        { status: 200 }
      )
    )
    await expect(client.unlinkAsset("a1", 2)).resolves.toEqual({
      assetId: "a1",
      pool: "blog",
      status: "REMOVED",
      version: 3,
    })
  })
})

import fs from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import createPlugin from "./index"

type PicGoContext = createPlugin.PicGoContext
type PicGoGuiApi = createPlugin.PicGoGuiApi
type PicGoOutputItem = createPlugin.PicGoOutputItem
type PicGoPluginConfigOption = createPlugin.PicGoPluginConfigOption
type PicGoRequestOptions = createPlugin.PicGoRequestOptions

// Minimal valid magic-byte fixtures (>= 12 bytes)
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
])
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
])
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00", "binary")
const WEBP_BYTES = Buffer.from("RIFF\x1a\x00\x00\x00WEBP", "binary")

function createMockContext(options: {
  config?: Record<string, unknown>
  pluginEnabled?: boolean
  output?: PicGoOutputItem[]
  request?: (opts: PicGoRequestOptions) => Promise<unknown>
}) {
  const registered = new Map<
    string,
    {
      name?: string
      handle: (ctx: PicGoContext) => Promise<PicGoContext>
      config: (ctx: PicGoContext) => PicGoPluginConfigOption[]
    }
  >()
  const listeners = new Map<
    string,
    Array<(...args: unknown[]) => void | Promise<void>>
  >()
  const notifications: Array<{ title: string; body: string }> = []
  const logs: string[] = []
  let pluginEnabled = options.pluginEnabled ?? true

  const ctx: PicGoContext = {
    output: options.output ?? [],
    getConfig: <T = unknown>(key?: string): T => {
      if (key === "picBed.moeblue-media") {
        return (options.config ?? undefined) as T
      }
      if (key === "picgoPlugins") {
        return { "picgo-plugin-moeblue-media": pluginEnabled } as T
      }
      return undefined as T
    },
    helper: {
      uploader: {
        register: (id, plugin) => {
          registered.set(id, plugin)
        },
        get: (id) => registered.get(id),
      },
    },
    log: {
      info: (msg) => logs.push(`info:${msg}`),
      warn: (msg) => logs.push(`warn:${msg}`),
      error: (msg) => logs.push(`error:${String(msg)}`),
    },
    emit: (event, payload) => {
      if (event === "notification" && payload && typeof payload === "object") {
        notifications.push(payload as { title: string; body: string })
      }
    },
    on: (event, listener) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    off: (event, listener) => {
      const list = listeners.get(event) ?? []
      listeners.set(
        event,
        list.filter((fn) => fn !== listener)
      )
    },
    request: options.request,
  }

  const plugin = createPlugin(ctx)
  plugin.register()

  return {
    ctx,
    plugin,
    registered,
    uploader: registered.get("moeblue-media")!,
    listeners,
    notifications,
    logs,
    setPluginEnabled: (val: boolean) => {
      pluginEnabled = val
    },
    emitRemove: async (files: unknown, guiApi?: PicGoGuiApi) => {
      for (const fn of listeners.get("remove") ?? []) {
        await fn(files, guiApi)
      }
      // Allow top-level fire-and-forget wrapper microtasks to flush
      await new Promise((resolve) => setTimeout(resolve, 10))
    },
  }
}

function makeStandardUploadMock(origin = "https://media.moeblue.top") {
  let seq = 0
  const calls: PicGoRequestOptions[] = []
  const request = async (opts: PicGoRequestOptions) => {
    calls.push(opts)
    if (opts.method === "POST") {
      seq += 1
      return {
        status: 201,
        data: JSON.stringify({
          data: {
            uploadId: `up_${seq}`,
            assetId: `asset_${seq}`,
            uploadUrl: `${origin}/api/v1/uploads/up_${seq}`,
            uploadToken: `up_secret_token_${String(seq).padStart(32, "0")}`,
          },
        }),
      }
    }
    return {
      status: 201,
      data: JSON.stringify({
        data: {
          id: `asset_${seq}`,
          publicUrl: `https://pic.moeblue.top/2026/12/asset_${seq}.png`,
        },
      }),
    }
  }
  return { calls, request }
}

describe("picgo-plugin-moeblue-media", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("package.json includes valid author, engines.node and picgo-gui-plugin keyword for PicGo Desktop", () => {
    const pkgPath = path.resolve(__dirname, "..", "package.json")
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      author?: string | { name?: string }
      keywords?: string[]
      engines?: { node?: string }
      dependencies?: Record<string, string>
    }

    const authorName =
      typeof pkg.author === "string" ? pkg.author : pkg.author?.name
    expect(authorName?.trim().length).toBeGreaterThan(0)
    expect(pkg.keywords).toContain("picgo")
    expect(pkg.keywords).toContain("picgo-plugin")
    expect(pkg.keywords).toContain("picgo-gui-plugin")
    expect(pkg.engines?.node).toBe(">=16.9.0")
    expect(pkg.dependencies).toBeUndefined()
  })

  it("registers uploader and exposes GUI config schema", () => {
    const { ctx, plugin, uploader } = createMockContext({
      config: {
        serviceUrl: "https://media.moeblue.top",
        token: "mbm_secret",
        syncTrashOnRemove: true,
      },
    })

    expect(plugin.uploader).toBe("moeblue-media")
    expect(uploader.name).toBe("Moeblue Media")

    const fields = uploader.config(ctx)
    expect(fields.map((f) => f.name)).toEqual([
      "serviceUrl",
      "token",
      "syncTrashOnRemove",
    ])
    expect(fields[1]?.type).toBe("password")
    expect(fields[2]?.type).toBe("confirm")
    expect(fields[2]?.default).toBe(true)
  })

  it("uploads image via two-step session with maxRedirects=0 and metadata write-back", async () => {
    const { calls, request } = makeStandardUploadMock()
    const { ctx, uploader } = createMockContext({
      config: {
        serviceUrl: "https://media.moeblue.top/",
        token: "mbm_test_token",
      },
      output: [{ fileName: "screenshot.png", buffer: PNG_BYTES }],
      request,
    })

    await uploader.handle(ctx)

    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe("https://media.moeblue.top/api/v1/uploads")
    expect(calls[0]?.maxRedirects).toBe(0)
    expect(calls[0]?.headers?.Authorization).toBe("Bearer mbm_test_token")
    expect(calls[0]?.headers?.["Idempotency-Key"]).toBeTruthy()
    expect(JSON.parse(String(calls[0]?.data))).toEqual({
      filename: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.byteLength,
    })

    expect(calls[1]?.method).toBe("PUT")
    expect(calls[1]?.maxRedirects).toBe(0)
    expect(calls[1]?.maxBodyLength).toBe(Infinity)
    expect(calls[1]?.maxContentLength).toBe(Infinity)
    expect(calls[1]?.headers?.["Content-Type"]).toBe("image/png")
    expect(calls[1]?.headers?.["Content-Length"]).toBe(
      String(PNG_BYTES.byteLength)
    )

    expect(ctx.output[0]).toMatchObject({
      imgUrl: "https://pic.moeblue.top/2026/12/asset_1.png",
      type: "moeblue-media",
      fileName: "screenshot.png",
      extname: ".png",
      moeblueAssetId: "asset_1",
      moeblueServiceOrigin: "https://media.moeblue.top",
    })
    expect(ctx.output[0]?.buffer).toBeUndefined()
    expect(ctx.output[0]?.base64Image).toBeUndefined()
  })

  it("normalizes mismatched extensions, preserves valid .jpeg/uppercase, handles dotfiles and >255 chars", async () => {
    const seenFilenames: string[] = []
    const seenMimes: string[] = []
    const longStem = "a".repeat(270)

    const { ctx, uploader } = createMockContext({
      config: { token: "mbm_tok" },
      output: [
        { fileName: "foo.jpg", buffer: PNG_BYTES },
        { fileName: "bar.png", buffer: JPEG_BYTES },
        { fileName: "photo.jpeg", buffer: JPEG_BYTES },
        { fileName: "UPPER.PNG", buffer: PNG_BYTES },
        { fileName: ".png", buffer: PNG_BYTES },
        { fileName: `${longStem}.webp`, buffer: WEBP_BYTES },
        { fileName: "nested/dir/anim", buffer: GIF_BYTES },
      ],
      request: async (opts) => {
        if (opts.method === "POST") {
          const body = JSON.parse(String(opts.data)) as {
            filename: string
            mimeType: string
          }
          seenFilenames.push(body.filename)
          seenMimes.push(body.mimeType)
          return {
            status: 201,
            data: JSON.stringify({
              data: {
                uploadUrl: "https://media.moeblue.top/api/v1/uploads/u1",
                uploadToken: "up_token_12345678901234567890123456789012",
              },
            }),
          }
        }
        return {
          status: 201,
          data: JSON.stringify({
            data: { id: "a1", publicUrl: "https://pic.moeblue.top/x" },
          }),
        }
      },
    })

    await uploader.handle(ctx)

    expect(seenMimes).toEqual([
      "image/png",
      "image/jpeg",
      "image/jpeg",
      "image/png",
      "image/png",
      "image/webp",
      "image/gif",
    ])
    expect(seenFilenames[0]).toBe("foo.png")
    expect(seenFilenames[1]).toBe("bar.jpg")
    expect(seenFilenames[2]).toBe("photo.jpeg")
    expect(seenFilenames[3]).toBe("UPPER.PNG")
    expect(seenFilenames[4]).toMatch(/^picgo-\d+\.png$/)
    expect(seenFilenames[5]?.length).toBe(255)
    expect(seenFilenames[5]?.endsWith(".webp")).toBe(true)
    expect(seenFilenames[6]).toBe("anim.gif")

    expect(ctx.output[0]?.fileName).toBe("foo.png")
    expect(ctx.output[0]?.extname).toBe(".png")
    expect(ctx.output[1]?.fileName).toBe("bar.jpg")
    expect(ctx.output[1]?.extname).toBe(".jpg")
  })

  it("handles leading-whitespace base64 Data URL and empty buffer fallback", async () => {
    const { request } = makeStandardUploadMock()
    const { ctx, uploader } = createMockContext({
      config: { token: "mbm_tok" },
      output: [
        {
          buffer: Buffer.alloc(0),
          base64Image: `  \n data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}  `,
        },
      ],
      request,
    })

    await uploader.handle(ctx)

    expect(ctx.output).toHaveLength(1)
    expect(ctx.output[0]?.fileName).toMatch(/^picgo-\d+\.jpg$/)
    expect(ctx.output[0]?.imgUrl).toBe(
      "https://pic.moeblue.top/2026/12/asset_1.png"
    )
  })

  it("isolates partial failure in multi-image batch and keeps succeeded items", async () => {
    const { ctx, uploader, notifications } = createMockContext({
      config: { token: "mbm_tok" },
      output: [
        { fileName: "first.png", buffer: PNG_BYTES },
        { fileName: "broken.svg", buffer: Buffer.from("<svg>bad</svg>123") },
        { fileName: "third.png", buffer: PNG_BYTES },
      ],
      request: makeStandardUploadMock().request,
    })

    await uploader.handle(ctx)

    expect(ctx.output).toHaveLength(2)
    expect(ctx.output.map((item) => item.fileName)).toEqual([
      "first.png",
      "third.png",
    ])
    expect(ctx.output[0]?.type).toBe("moeblue-media")
    expect(ctx.output[1]?.type).toBe("moeblue-media")
    expect(notifications[0]?.title).toBe("Moeblue Media 部分上传失败")
    expect(notifications[0]?.body).toContain("成功 2 张，失败 1 张")
  })

  it("enforces exact 50 MiB size boundary locally", async () => {
    const exact50MiB = Buffer.alloc(50 * 1024 * 1024)
    PNG_BYTES.copy(exact50MiB, 0)

    const { calls, request } = makeStandardUploadMock()
    const okRun = createMockContext({
      config: { token: "mbm_tok" },
      output: [{ fileName: "exact.png", buffer: exact50MiB }],
      request,
    })
    await okRun.uploader.handle(okRun.ctx)
    expect(calls).toHaveLength(2)

    const over50MiB = Buffer.alloc(50 * 1024 * 1024 + 1)
    PNG_BYTES.copy(over50MiB, 0)
    const reqSpy = vi.fn()
    const failRun = createMockContext({
      config: { token: "mbm_tok" },
      output: [{ fileName: "too-big.png", buffer: over50MiB }],
      request: reqSpy,
    })
    await expect(failRun.uploader.handle(failRun.ctx)).rejects.toThrow("50 MiB")
    expect(reqSpy).not.toHaveBeenCalled()
  })

  it("validates serviceUrl origin strictly (allows localhost http, rejects non-local http / path / query / hash)", async () => {
    const badUrls = [
      "http://media.moeblue.top",
      "https://media.moeblue.top/subpath",
      "https://media.moeblue.top?foo=1",
      "https://media.moeblue.top#hash",
      "https://user:pass@media.moeblue.top",
    ]

    for (const url of badUrls) {
      const { ctx, uploader } = createMockContext({
        config: { serviceUrl: url, token: "mbm_tok" },
        output: [{ fileName: "a.png", buffer: PNG_BYTES }],
        request: vi.fn(),
      })
      await expect(uploader.handle(ctx)).rejects.toThrow()
    }

    const { calls, request } = makeStandardUploadMock("http://127.0.0.1:8787")
    const local = createMockContext({
      config: { serviceUrl: "http://127.0.0.1:8787/", token: "mbm_tok" },
      output: [{ fileName: "local.png", buffer: PNG_BYTES }],
      request,
    })
    await local.uploader.handle(local.ctx)
    expect(calls[0]?.url).toBe("http://127.0.0.1:8787/api/v1/uploads")
  })

  it("rejects cross-origin uploadUrl and 3xx redirects", async () => {
    let putCalled = false
    const crossOrigin = createMockContext({
      config: { serviceUrl: "https://media.moeblue.top", token: "mbm_tok" },
      output: [{ fileName: "a.png", buffer: PNG_BYTES }],
      request: async (opts) => {
        if (opts.method === "PUT") putCalled = true
        return {
          status: 201,
          data: JSON.stringify({
            data: {
              uploadUrl: "https://evil.example.com/api/v1/uploads/u1",
              uploadToken: "up_token_12345678901234567890123456789012",
            },
          }),
        }
      },
    })
    await expect(crossOrigin.uploader.handle(crossOrigin.ctx)).rejects.toThrow(
      "来源校验失败"
    )
    expect(putCalled).toBe(false)

    const redirectRun = createMockContext({
      config: { serviceUrl: "https://media.moeblue.top", token: "mbm_tok" },
      output: [{ fileName: "a.png", buffer: PNG_BYTES }],
      request: async () => ({ status: 302, data: "" }),
    })
    await expect(redirectRun.uploader.handle(redirectRun.ctx)).rejects.toThrow(
      "重定向"
    )
  })

  it("translates axios error responses into friendly Chinese notifications", async () => {
    const { ctx, uploader, notifications } = createMockContext({
      config: { token: "mbm_bad" },
      output: [{ fileName: "a.png", buffer: PNG_BYTES }],
      request: async () => {
        const err = new Error("Request failed with status code 401") as Error & {
          response?: { status: number; data: string }
        }
        err.response = {
          status: 401,
          data: JSON.stringify({ error: "AUTH_REQUIRED" }),
        }
        throw err
      },
    })

    await expect(uploader.handle(ctx)).rejects.toThrow("API Token 无效")
    expect(notifications[0]?.title).toBe("Moeblue Media 上传失败")
  })

  it("falls back to global fetch with redirect=error when ctx.request is unavailable", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              uploadUrl: "https://media.moeblue.top/api/v1/uploads/u2",
              uploadToken: "up_token_12345678901234567890123456789012",
            },
          }),
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              id: "asset_2",
              publicUrl: "https://pic.moeblue.top/2026/12/via-fetch.png",
            },
          }),
          { status: 201 }
        )
      )
    vi.stubGlobal("fetch", fetchMock)

    const { ctx, uploader } = createMockContext({
      config: { token: "mbm_tok" },
      output: [{ fileName: "via-fetch.png", buffer: PNG_BYTES }],
    })

    await uploader.handle(ctx)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error")
    expect(ctx.output[0]?.imgUrl).toBe(
      "https://pic.moeblue.top/2026/12/via-fetch.png"
    )
  })

  it("deduplicates remove listeners across re-registrations and skips when disabled or unregistered", async () => {
    const reqSpy = vi.fn(async () => ({
      status: 200,
      data: JSON.stringify({ data: { id: "asset_1", status: "TRASHED" } }),
    }))
    const guiNotifications: Array<{ title: string; body: string }> = []
    const guiApi: PicGoGuiApi = {
      showNotification: (n) => guiNotifications.push(n),
    }

    const harness = createMockContext({
      config: {
        serviceUrl: "https://media.moeblue.top",
        token: "mbm_tok",
        syncTrashOnRemove: true,
      },
      request: reqSpy,
    })

    // Re-register plugin on same ctx — should replace previous listener instead of accumulating
    harness.plugin.register()
    expect(harness.listeners.get("remove")?.length).toBe(1)

    await harness.emitRemove(
      [
        {
          type: "moeblue-media",
          fileName: "a.png",
          moeblueAssetId: "asset_1",
          moeblueServiceOrigin: "https://media.moeblue.top",
        },
        {
          type: "moeblue-media",
          fileName: "a-dup.png",
          moeblueAssetId: "asset_1",
          moeblueServiceOrigin: "https://media.moeblue.top",
        },
      ],
      guiApi
    )
    expect(reqSpy).toHaveBeenCalledTimes(1)
    expect(guiNotifications[0]?.title).toBe("已同步移入图床回收站")

    // Disabling plugin prevents stale listener from calling remote API
    harness.setPluginEnabled(false)
    await harness.emitRemove(
      [
        {
          type: "moeblue-media",
          fileName: "b.png",
          moeblueAssetId: "asset_2",
          moeblueServiceOrigin: "https://media.moeblue.top",
        },
      ],
      guiApi
    )
    expect(reqSpy).toHaveBeenCalledTimes(1)

    // Re-enable and simulate cross-module reload: even if an older listener remained attached,
    // registering a fresh module instance removes the symbol-tracked listener and
    // checks uploader identity so only 1 remote trash request is ever fired.
    harness.setPluginEnabled(true)
    const staleSpy = vi.fn()
    const sym = Symbol.for("picgo-plugin-moeblue-media:remove-listener")
    const ctxSlot = harness.ctx as unknown as Record<symbol, unknown>
    const prevListener = ctxSlot[sym]
    expect(typeof prevListener).toBe("function")
    harness.registered.delete("moeblue-media")
    ctxSlot[sym] = staleSpy
    harness.ctx.on?.("remove", staleSpy)
    createPlugin(harness.ctx).register()

    expect(harness.listeners.get("remove")).not.toContain(staleSpy)
    await harness.emitRemove(
      [
        {
          type: "moeblue-media",
          fileName: "d.png",
          moeblueAssetId: "asset_1",
          moeblueServiceOrigin: "https://media.moeblue.top",
        },
      ],
      guiApi
    )
    expect(staleSpy).not.toHaveBeenCalled()
    expect(reqSpy).toHaveBeenCalledTimes(2)
  })

  it("skips foreign-origin assets without blocking same-ID assets from current service", async () => {
    const reqSpy = vi.fn(async () => ({
      status: 200,
      data: JSON.stringify({ data: { id: "shared_id", status: "TRASHED" } }),
    }))
    const guiNotifications: Array<{ title: string; body: string }> = []
    const harness = createMockContext({
      config: {
        serviceUrl: "https://media-b.moeblue.top",
        token: "mbm_tok_b",
        syncTrashOnRemove: true,
      },
      request: reqSpy,
    })

    // Foreign-origin record appears BEFORE the current-origin record with the same ID
    await harness.emitRemove(
      [
        {
          type: "moeblue-media",
          fileName: "from-a.png",
          moeblueAssetId: "shared_id",
          moeblueServiceOrigin: "https://media-a.moeblue.top",
        },
        {
          type: "moeblue-media",
          fileName: "from-b.png",
          moeblueAssetId: "shared_id",
          moeblueServiceOrigin: "https://media-b.moeblue.top",
        },
      ],
      { showNotification: (n) => guiNotifications.push(n) }
    )

    expect(reqSpy).toHaveBeenCalledTimes(1)
    expect(reqSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        url: "https://media-b.moeblue.top/api/v1/assets/shared_id/trash",
      })
    )
    expect(guiNotifications[0]?.title).toBe("已部分同步移入图床回收站")
  })

  it("verifies trash JSON id and TRASHED status (rejects HTML, wrong id, non-TRASHED)", async () => {
    const badResponses = [
      { status: 200, data: "<html>Login page</html>" },
      { status: 200, data: JSON.stringify({ data: { id: "wrong", status: "TRASHED" } }) },
      { status: 200, data: JSON.stringify({ data: { id: "asset_1", status: "ACTIVE" } }) },
      { status: 403, data: JSON.stringify({ error: "FORBIDDEN" }) },
    ]

    for (const fakeRes of badResponses) {
      const guiNotifications: Array<{ title: string; body: string }> = []
      const harness = createMockContext({
        config: {
          serviceUrl: "https://media.moeblue.top",
          token: "mbm_tok",
          syncTrashOnRemove: true,
        },
        request: async () => fakeRes,
      })

      await harness.emitRemove(
        [
          {
            type: "moeblue-media",
            fileName: "a.png",
            moeblueAssetId: "asset_1",
            moeblueServiceOrigin: "https://media.moeblue.top",
          },
        ],
        { showNotification: (n) => guiNotifications.push(n) }
      )

      expect(guiNotifications[0]?.title).toBe("图床回收站同步未完全成功")
    }
  })
})

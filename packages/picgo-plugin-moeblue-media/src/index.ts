import crypto from "node:crypto"

const PLUGIN_NAME = "picgo-plugin-moeblue-media"
const UPLOADER_ID = "moeblue-media"
const DEFAULT_SERVICE_URL = "https://media.moeblue.top"
const MAX_MEDIA_FILE_SIZE = 50 * 1024 * 1024
const MAX_FILENAME_LENGTH = 255
const REQUEST_TIMEOUT_MS = 120_000

type AcceptedImageMime =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "image/gif"

const MIME_DEFAULT_EXT: Record<AcceptedImageMime, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
}

const MIME_ALLOWED_EXTS: Record<AcceptedImageMime, readonly string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
}

const KNOWN_IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif)$/i

const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

const ERROR_MESSAGES: Record<string, string> = {
  AUTH_REQUIRED: "API Token 无效、已过期或未提供，请重新检查配置",
  FORBIDDEN:
    "当前 API Token 权限不足（上传需 assets:upload，删图同步需 assets:trash）",
  INVALID_MEDIA_FILE: "不支持的图片文件（仅支持 JPG / PNG / WebP / GIF）",
  MEDIA_FILE_TOO_LARGE: "图片超过单张 50 MiB 上限",
  INVALID_MEDIA_TYPE: "图片类型不受支持（仅支持 JPG / PNG / WebP / GIF）",
  INVALID_MEDIA_SIGNATURE: "图片文件头校验失败，请确认文件未损坏",
  INVALID_MEDIA_DISPLAY_NAME: "图片文件名无效",
  MEDIA_ASSET_NOT_FOUND: "图床中未找到该资产（可能已被删除）",
  MEDIA_UPLOAD_EXPIRED: "上传会话已过期，请重试",
  MEDIA_UPLOAD_CONFLICT: "上传会话冲突，请重试",
  MEDIA_UPLOAD_SIZE_MISMATCH: "上传体积与声明不一致，请重试",
  MEDIA_STORAGE_NOT_CONFIGURED: "图床对象存储未配置",
  MEDIA_SERVICE_UNAVAILABLE: "图床服务暂不可用，请稍后再试",
  MEDIA_REQUEST_FAILED: "图床请求失败，请稍后重试",
}

type MoebluePluginConfig = createPlugin.MoebluePluginConfig
type PicGoOutputItem = createPlugin.PicGoOutputItem
type PicGoPluginConfigOption = createPlugin.PicGoPluginConfigOption
type PicGoGuiApi = createPlugin.PicGoGuiApi
type PicGoContext = createPlugin.PicGoContext

interface HttpResponse {
  status: number
  text: string
}

interface UploadSessionResponse {
  data?: {
    uploadId?: string
    assetId?: string
    uploadUrl?: string
    uploadToken?: string
  }
  error?: string
}

interface UploadCompleteResponse {
  data?: {
    id?: string
    publicUrl?: string
    url?: string
  }
  url?: string
  error?: string
}

interface TrashAssetResponse {
  data?: {
    id?: string
    status?: string
  }
  error?: string
}

const REMOVE_LISTENER_SYMBOL = Symbol.for(
  "picgo-plugin-moeblue-media:remove-listener"
)

type ContextWithListenerSlot = PicGoContext & {
  [REMOVE_LISTENER_SYMBOL]?: (...args: unknown[]) => void
}

function detectImageMime(bytes: Uint8Array): AcceptedImageMime | null {
  if (bytes.byteLength < 12) return null

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png"
  }

  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif"
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }

  return null
}

function normalizeServiceOrigin(rawUrl: string | undefined): string {
  const candidate = (rawUrl ?? "").trim() || DEFAULT_SERVICE_URL
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error("图床服务地址格式无效，请填写完整的 https:// 域名地址")
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("图床服务地址仅支持 https://（或本地调试 http://）协议")
  }
  if (
    parsed.protocol === "http:" &&
    !LOCAL_HTTP_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new Error("非本地调试地址请使用 https:// 协议以保护 API Token")
  }
  if (parsed.username || parsed.password) {
    throw new Error("图床服务地址不能包含用户名或密码")
  }
  if (parsed.search || parsed.hash) {
    throw new Error("图床服务地址不能包含查询参数或锚点")
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error("图床服务地址请填写纯站点根域名（不含路径前缀）")
  }

  return parsed.origin
}

function formatErrorCode(code: string | undefined, status?: number): string {
  if (code && ERROR_MESSAGES[code]) {
    return ERROR_MESSAGES[code]
  }
  if (code) return code
  if (status) return `图床服务返回错误（HTTP ${status}）`
  return "图床请求失败，请检查网络连接"
}

function parseJsonSafe<T>(text: string): T | null {
  if (!text) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

function normalizeBodyText(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (Buffer.isBuffer(raw)) return raw.toString("utf8")
  if (raw == null) return ""
  try {
    return JSON.stringify(raw)
  } catch {
    return String(raw)
  }
}

async function sendHttpRequest(
  ctx: PicGoContext,
  options: {
    method: "POST" | "PUT"
    url: string
    headers: Record<string, string>
    body?: string | Buffer
  }
): Promise<HttpResponse> {
  if (typeof ctx.request === "function") {
    try {
      const res = (await ctx.request({
        method: options.method,
        url: options.url,
        headers: options.headers,
        data: options.body,
        resolveWithFullResponse: true,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        maxRedirects: 0,
        responseType: "text",
        transformResponse: [(data) => data],
        timeout: REQUEST_TIMEOUT_MS,
      })) as {
        status?: number
        statusCode?: number
        data?: unknown
        body?: unknown
      }

      const status = res?.status ?? res?.statusCode ?? 200
      if (status >= 300 && status < 400) {
        throw new Error(`服务端返回意外重定向（HTTP ${status}），已中止请求`)
      }
      const text = normalizeBodyText(
        res?.data !== undefined ? res.data : res?.body
      )
      return { status, text }
    } catch (err: unknown) {
      const errorObj = err as {
        response?: {
          status?: number
          statusCode?: number
          data?: unknown
          body?: unknown
        }
        statusCode?: number
        error?: unknown
        message?: string
      }
      const response = errorObj?.response
      const status =
        response?.status ?? response?.statusCode ?? errorObj?.statusCode
      if (typeof status === "number" && status > 0) {
        if (status >= 300 && status < 400) {
          throw new Error(`服务端返回意外重定向（HTTP ${status}），已中止请求`)
        }
        const text = normalizeBodyText(
          response?.data !== undefined
            ? response.data
            : response?.body !== undefined
              ? response.body
              : errorObj?.error
        )
        return { status, text }
      }
      throw new Error(
        errorObj?.message
          ? `网络请求失败：${errorObj.message}`
          : "网络请求失败，请检查代理与网络连接"
      )
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const body: BodyInit | undefined = Buffer.isBuffer(options.body)
      ? Uint8Array.from(options.body)
      : options.body
    const res = await fetch(options.url, {
      method: options.method,
      headers: options.headers,
      body,
      redirect: "error",
      signal: controller.signal,
    })
    const text = await res.text()
    return { status: res.status, text }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`网络请求失败：${msg}`)
  } finally {
    clearTimeout(timer)
  }
}

function extractImageBuffer(item: PicGoOutputItem): Buffer {
  if (Buffer.isBuffer(item.buffer) && item.buffer.byteLength > 0) {
    return item.buffer
  }
  if (item.buffer instanceof Uint8Array && item.buffer.byteLength > 0) {
    return Buffer.from(
      item.buffer.buffer,
      item.buffer.byteOffset,
      item.buffer.byteLength
    )
  }
  if (typeof item.base64Image === "string") {
    const trimmed = item.base64Image.trim()
    if (trimmed) {
      const cleaned = trimmed.replace(/^data:image\/[^;]+;base64,/i, "").trim()
      if (cleaned) {
        return Buffer.from(cleaned, "base64")
      }
    }
  }
  throw new Error("未读取到图片二进制内容")
}

function resolveFileNameAndExt(
  item: PicGoOutputItem,
  mimeType: AcceptedImageMime
): { fileName: string; extname: string } {
  const defaultExt = MIME_DEFAULT_EXT[mimeType]
  const allowedExts = MIME_ALLOWED_EXTS[mimeType]
  const rawName = (item.fileName ?? "").trim()
  const baseName = rawName ? (rawName.split(/[\\/]/).pop()?.trim() ?? "") : ""

  let stem = ""
  let extname = defaultExt

  if (baseName) {
    const match = KNOWN_IMAGE_EXT_RE.exec(baseName)
    if (match) {
      const rawExt = match[0]
      const rawStem = baseName.slice(0, -rawExt.length).trim()
      if (rawStem) {
        stem = rawStem
        if (allowedExts.includes(rawExt.toLowerCase())) {
          extname = rawExt
        }
      }
    } else {
      stem = baseName.replace(/\.+$/, "").trim()
    }
  }

  if (!stem) {
    stem = `picgo-${Date.now()}`
  }

  const maxStemLength = MAX_FILENAME_LENGTH - extname.length
  if (stem.length > maxStemLength) {
    stem = stem.slice(0, maxStemLength).trim() || `picgo-${Date.now()}`
  }

  return {
    fileName: `${stem}${extname}`,
    extname,
  }
}

function readPluginConfig(ctx: PicGoContext): MoebluePluginConfig {
  const raw = ctx.getConfig<MoebluePluginConfig | undefined>(
    `picBed.${UPLOADER_ID}`
  )
  return raw ?? {}
}

function isPluginActive(
  ctx: PicGoContext,
  expectedUploader?: unknown
): boolean {
  const pluginSwitches = ctx.getConfig<Record<string, boolean> | undefined>(
    "picgoPlugins"
  )
  if (pluginSwitches && pluginSwitches[PLUGIN_NAME] === false) {
    return false
  }
  if (typeof ctx.helper.uploader.get === "function") {
    const currentUploader = ctx.helper.uploader.get(UPLOADER_ID)
    if (!currentUploader) return false
    if (expectedUploader !== undefined) {
      return currentUploader === expectedUploader
    }
    return true
  }
  return true
}

function notify(
  ctx: PicGoContext,
  title: string,
  body: string,
  guiApi?: PicGoGuiApi
): void {
  if (guiApi && typeof guiApi.showNotification === "function") {
    guiApi.showNotification({ title, body })
    return
  }
  ctx.emit("notification", { title, body })
}

function buildConfigSchema(ctx: PicGoContext): PicGoPluginConfigOption[] {
  const current = readPluginConfig(ctx)
  return [
    {
      name: "serviceUrl",
      type: "input",
      alias: "图床服务地址",
      default: current.serviceUrl || DEFAULT_SERVICE_URL,
      message: DEFAULT_SERVICE_URL,
      required: true,
    },
    {
      name: "token",
      type: "password",
      alias: "API Token",
      default: current.token || "",
      message: "在 media.moeblue.top 签发的 Bearer Token",
      required: true,
    },
    {
      name: "syncTrashOnRemove",
      type: "confirm",
      alias: "相册删图同步移入回收站",
      default: Boolean(current.syncTrashOnRemove),
      message: "需 Token 包含 assets:trash 权限（仅软删，不影响博客外链）",
      required: false,
    },
  ]
}

async function uploadSingleItem(
  ctx: PicGoContext,
  item: PicGoOutputItem,
  serviceOrigin: string,
  token: string
): Promise<void> {
  const bytes = extractImageBuffer(item)
  if (bytes.byteLength === 0) {
    throw new Error("图片文件为空")
  }
  if (bytes.byteLength > MAX_MEDIA_FILE_SIZE) {
    throw new Error(ERROR_MESSAGES.MEDIA_FILE_TOO_LARGE)
  }

  const mimeType = detectImageMime(bytes)
  if (!mimeType) {
    throw new Error(ERROR_MESSAGES.INVALID_MEDIA_TYPE)
  }

  const { fileName, extname } = resolveFileNameAndExt(item, mimeType)

  // Step 1: Create short-lived upload session (supports up to 50 MiB, Worker streams to R2)
  const createSessionUrl = new URL("/api/v1/uploads", serviceOrigin).toString()
  const sessionRes = await sendHttpRequest(ctx, {
    method: "POST",
    url: createSessionUrl,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify({
      filename: fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
    }),
  })

  const sessionJson = parseJsonSafe<UploadSessionResponse>(sessionRes.text)
  if (sessionRes.status < 200 || sessionRes.status >= 300) {
    throw new Error(formatErrorCode(sessionJson?.error, sessionRes.status))
  }

  const uploadUrl = sessionJson?.data?.uploadUrl?.trim()
  const uploadToken = sessionJson?.data?.uploadToken?.trim()
  if (!uploadUrl || !uploadToken) {
    throw new Error("服务端未返回有效的直传会话地址或令牌")
  }

  // Security: never send uploadToken or image bytes to a different origin
  let parsedUploadUrl: URL
  try {
    parsedUploadUrl = new URL(uploadUrl)
  } catch {
    throw new Error("服务端返回的直传地址格式无效")
  }
  if (parsedUploadUrl.origin !== serviceOrigin) {
    throw new Error("直传地址来源校验失败，已中止上传")
  }

  // Step 2: Upload raw image bytes to Worker session endpoint (no redirects)
  const putRes = await sendHttpRequest(ctx, {
    method: "PUT",
    url: parsedUploadUrl.toString(),
    headers: {
      Authorization: `Bearer ${uploadToken}`,
      "Content-Type": mimeType,
      "Content-Length": String(bytes.byteLength),
    },
    body: bytes,
  })

  const putJson = parseJsonSafe<UploadCompleteResponse>(putRes.text)
  if (putRes.status < 200 || putRes.status >= 300) {
    throw new Error(formatErrorCode(putJson?.error, putRes.status))
  }

  const publicUrl =
    putJson?.data?.publicUrl?.trim() ||
    putJson?.data?.url?.trim() ||
    putJson?.url?.trim()
  if (!publicUrl) {
    throw new Error("上传成功但服务端未返回公开图片链接")
  }

  item.imgUrl = publicUrl
  item.type = UPLOADER_ID
  item.fileName = fileName
  item.extname = extname
  item.moeblueServiceOrigin = serviceOrigin
  if (putJson?.data?.id) {
    item.moeblueAssetId = putJson.data.id
  }
  delete item.base64Image
  delete item.buffer

  ctx.log.info(`[moeblue-media] uploaded ${fileName} -> ${publicUrl}`)
}

async function handleUpload(ctx: PicGoContext): Promise<PicGoContext> {
  const cfg = readPluginConfig(ctx)
  const token = (cfg.token ?? "").trim()
  if (!token) {
    const message = "请先在「图床设置 → Moeblue Media」中配置 API Token"
    notify(ctx, "Moeblue Media 配置缺失", message)
    throw new Error(message)
  }

  let serviceOrigin: string
  try {
    serviceOrigin = normalizeServiceOrigin(cfg.serviceUrl)
  } catch (err) {
    const message = err instanceof Error ? err.message : "图床服务地址无效"
    notify(ctx, "Moeblue Media 配置错误", message)
    throw err
  }

  const imgList = [...ctx.output]
  if (imgList.length === 0) {
    return ctx
  }

  const succeeded: PicGoOutputItem[] = []
  const failures: Array<{ name: string; message: string }> = []

  for (const item of imgList) {
    try {
      await uploadSingleItem(ctx, item, serviceOrigin, token)
      succeeded.push(item)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const label = (item.fileName ?? "").trim() || "未命名图片"
      ctx.log.error(`[moeblue-media] upload failed (${label}): ${message}`)
      failures.push({ name: label, message })
    }
  }

  // Keep only succeeded items in ctx.output so PicGo gallery persists completed assets cleanly
  ctx.output = succeeded

  if (failures.length > 0 && succeeded.length === 0) {
    const first = failures[0]!
    const summary =
      failures.length === 1
        ? first.message
        : `共 ${failures.length} 张上传失败（首项 ${first.name}：${first.message}）`
    notify(ctx, "Moeblue Media 上传失败", summary)
    throw new Error(summary)
  }

  if (failures.length > 0) {
    const first = failures[0]!
    notify(
      ctx,
      "Moeblue Media 部分上传失败",
      `成功 ${succeeded.length} 张，失败 ${failures.length} 张（${first.name}：${first.message}）`
    )
  }

  return ctx
}

async function handleRemove(
  ctx: PicGoContext,
  files: unknown,
  guiApi?: PicGoGuiApi,
  expectedUploader?: unknown
): Promise<void> {
  if (!isPluginActive(ctx, expectedUploader)) return

  const cfg = readPluginConfig(ctx)
  if (!cfg.syncTrashOnRemove) return

  const token = (cfg.token ?? "").trim()
  if (!token || !Array.isArray(files)) return

  let serviceOrigin: string
  try {
    serviceOrigin = normalizeServiceOrigin(cfg.serviceUrl)
  } catch {
    return
  }

  const seenAssetIds = new Set<string>()
  const targets: Array<{ assetId: string; fileName: string }> = []
  let skippedOriginMismatch = 0

  for (const raw of files as PicGoOutputItem[]) {
    if (
      raw?.type !== UPLOADER_ID ||
      typeof raw.moeblueAssetId !== "string" ||
      !raw.moeblueAssetId.trim()
    ) {
      continue
    }

    const assetId = raw.moeblueAssetId.trim()

    // Check origin BEFORE deduplicating current-service targets so a foreign-origin
    // item sharing the same assetId never shadows a valid current-service record.
    if (
      typeof raw.moeblueServiceOrigin === "string" &&
      raw.moeblueServiceOrigin.trim() &&
      raw.moeblueServiceOrigin.trim() !== serviceOrigin
    ) {
      skippedOriginMismatch += 1
      continue
    }

    if (seenAssetIds.has(assetId)) continue
    seenAssetIds.add(assetId)

    targets.push({
      assetId,
      fileName: (raw.fileName ?? "").trim() || assetId,
    })
  }

  if (targets.length === 0) {
    if (skippedOriginMismatch > 0) {
      notify(
        ctx,
        "已跳过图床回收站同步",
        `${skippedOriginMismatch} 张图片来自其他图床服务地址，未发送到当前配置的服务端`,
        guiApi
      )
    }
    return
  }

  let trashedCount = 0
  const failures: string[] = []

  for (const target of targets) {
    try {
      const trashUrl = new URL(
        `/api/v1/assets/${encodeURIComponent(target.assetId)}/trash`,
        serviceOrigin
      ).toString()
      const res = await sendHttpRequest(ctx, {
        method: "POST",
        url: trashUrl,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })

      const json = parseJsonSafe<TrashAssetResponse>(res.text)
      if (
        res.status >= 200 &&
        res.status < 300 &&
        json?.data?.id === target.assetId &&
        json?.data?.status === "TRASHED"
      ) {
        trashedCount += 1
      } else if (res.status >= 200 && res.status < 300) {
        failures.push(`${target.fileName}: 服务端返回异常响应，未确认移入回收站`)
      } else {
        const reason =
          res.status === 403
            ? "Token 缺少 assets:trash 权限"
            : formatErrorCode(json?.error, res.status)
        failures.push(`${target.fileName}: ${reason}`)
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      failures.push(`${target.fileName}: ${reason}`)
    }
  }

  if (failures.length === 0 && skippedOriginMismatch === 0 && trashedCount > 0) {
    notify(
      ctx,
      "已同步移入图床回收站",
      `已将 ${trashedCount} 张图片移入 Moeblue Media 回收站（外链仍可访问）`,
      guiApi
    )
    return
  }

  if (failures.length > 0) {
    ctx.log.error(`[moeblue-media] sync trash errors: ${failures.join("; ")}`)
    const prefix =
      trashedCount > 0
        ? `成功 ${trashedCount} 张，失败 ${failures.length} 张`
        : `失败 ${failures.length} 张`
    const skipHint =
      skippedOriginMismatch > 0
        ? `，另跳过 ${skippedOriginMismatch} 张跨服务图片`
        : ""
    notify(
      ctx,
      "图床回收站同步未完全成功",
      `${prefix}${skipHint}（${failures[0]}）`,
      guiApi
    )
    return
  }

  if (trashedCount > 0 && skippedOriginMismatch > 0) {
    notify(
      ctx,
      "已部分同步移入图床回收站",
      `已移入 ${trashedCount} 张，另有 ${skippedOriginMismatch} 张因所属服务地址不一致已跳过`,
      guiApi
    )
  }
}

function createPlugin(ctx: PicGoContext) {
  const register = () => {
    const uploaderPlugin = {
      name: "Moeblue Media",
      handle: handleUpload,
      config: buildConfigSchema,
    }
    ctx.helper.uploader.register(UPLOADER_ID, uploaderPlugin)

    if (typeof ctx.on === "function") {
      const slottedCtx = ctx as ContextWithListenerSlot
      const prev = slottedCtx[REMOVE_LISTENER_SYMBOL]
      if (prev) {
        if (typeof ctx.off === "function") {
          ctx.off("remove", prev)
        } else if (typeof ctx.removeListener === "function") {
          ctx.removeListener("remove", prev)
        }
      }

      const listener = (files: unknown, guiApi: unknown) => {
        void handleRemove(
          ctx,
          files,
          guiApi as PicGoGuiApi | undefined,
          uploaderPlugin
        ).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          ctx.log.error(`[moeblue-media] unexpected remove error: ${msg}`)
        })
      }
      slottedCtx[REMOVE_LISTENER_SYMBOL] = listener
      ctx.on("remove", listener)
    }
  }

  return {
    uploader: UPLOADER_ID,
    register,
  }
}

namespace createPlugin {
  export interface MoebluePluginConfig {
    serviceUrl?: string
    token?: string
    syncTrashOnRemove?: boolean
  }

  export interface PicGoOutputItem {
    buffer?: Buffer | Uint8Array
    base64Image?: string
    fileName?: string
    extname?: string
    imgUrl?: string
    type?: string
    id?: string
    moeblueAssetId?: string
    moeblueServiceOrigin?: string
    [key: string]: unknown
  }

  export interface PicGoPluginConfigOption {
    name: string
    type: "input" | "password" | "confirm"
    alias?: string
    default?: string | boolean
    message?: string
    required: boolean
  }

  export interface PicGoGuiApi {
    showNotification?: (options: { title: string; body: string }) => void
  }

  export interface PicGoRequestOptions {
    method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH"
    url: string
    headers?: Record<string, string>
    data?: string | Buffer
    resolveWithFullResponse?: boolean
    maxBodyLength?: number
    maxContentLength?: number
    maxRedirects?: number
    responseType?: "text"
    transformResponse?: Array<(data: unknown) => unknown>
    timeout?: number
  }

  export interface PicGoContext {
    output: PicGoOutputItem[]
    getConfig: <T = unknown>(name?: string) => T
    helper: {
      uploader: {
        register: (
          id: string,
          plugin: {
            name?: string
            handle: (ctx: PicGoContext) => Promise<PicGoContext>
            config: (ctx: PicGoContext) => PicGoPluginConfigOption[]
          }
        ) => void
        get?: (id: string) => unknown
      }
    }
    log: {
      info: (msg: string) => void
      warn?: (msg: string) => void
      error: (msg: string | Error) => void
    }
    emit: (event: string, payload?: unknown) => void
    on?: (
      event: string,
      listener: (...args: unknown[]) => void | Promise<void>
    ) => void
    off?: (
      event: string,
      listener: (...args: unknown[]) => void | Promise<void>
    ) => void
    removeListener?: (
      event: string,
      listener: (...args: unknown[]) => void | Promise<void>
    ) => void
    request?: (options: PicGoRequestOptions) => Promise<unknown>
  }
}

export = createPlugin

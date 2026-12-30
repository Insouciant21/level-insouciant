import { useEffect, useState } from "react"
import {
  buildTransformedImageUrl,
  type ImageTransformPreset,
  type MediaAssetDto,
} from "@level-insouciant/media-client"

export function getAssetSelectionKey(
  asset: Pick<MediaAssetDto, "id" | "pool">,
  isGlobalObjectView = false
): string {
  if (isGlobalObjectView) return asset.id
  return asset.pool ? `${asset.pool}:${asset.id}` : asset.id
}

export type DeliveryConfig = {
  publicBaseUrl: string
  imageTransformsEnabled: boolean
}

export function resolveMediaPreviewUrl(
  publicUrl: string,
  preset: ImageTransformPreset,
  delivery?: DeliveryConfig | null
): string {
  if (!delivery) return publicUrl
  return buildTransformedImageUrl(publicUrl, preset, {
    enabled: delivery.imageTransformsEnabled,
    publicBaseUrl: delivery.publicBaseUrl,
  })
}

export type ThemePreference = "light" | "system" | "dark"
export type ResolvedTheme = "light" | "dark"
export type PreviewBackdrop = "checker" | "white" | "neutral" | "dark"

const THEME_STORAGE_KEY = "moeblue-media-theme"

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined") return false
    return window.matchMedia(query).matches
  })

  useEffect(() => {
    const media = window.matchMedia(query)
    const sync = () => setMatches(media.matches)
    sync()
    media.addEventListener("change", sync)
    return () => media.removeEventListener("change", sync)
  }, [query])

  return matches
}

export function useStudioTheme() {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY)
      if (saved === "light" || saved === "dark" || saved === "system") {
        return saved
      }
    } catch {
      // Ignore storage failures
    }
    return "system"
  })

  const [resolved, setResolved] = useState<ResolvedTheme>(() => {
    if (
      typeof document !== "undefined" &&
      document.documentElement.dataset.theme === "dark"
    ) {
      return "dark"
    }
    if (typeof window !== "undefined") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
    }
    return "light"
  })

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const apply = () => {
      const next: ResolvedTheme =
        preference === "system" ? (media.matches ? "dark" : "light") : preference
      setResolved(next)
      document.documentElement.dataset.theme = next
      document.documentElement.dataset.themePref = preference
    }

    apply()
    try {
      localStorage.setItem(THEME_STORAGE_KEY, preference)
    } catch {
      // Ignore storage failures
    }

    media.addEventListener("change", apply)
    return () => media.removeEventListener("change", apply)
  }, [preference])

  return { preference, setPreference, resolved }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatShortMime(mime: string): string {
  const map: Record<string, string> = {
    "image/jpeg": "JPG",
    "image/png": "PNG",
    "image/webp": "WEBP",
    "image/gif": "GIF",
  }
  return map[mime] ?? mime.replace(/^image\//, "").toUpperCase()
}

export function formatRelativeDate(iso: string | null | undefined): string {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"

  const diffMs = Date.now() - date.getTime()
  const diffMin = Math.floor(diffMs / 60_000)
  if (diffMin >= 0 && diffMin < 1) return "刚刚"
  if (diffMin >= 1 && diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour >= 1 && diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay >= 1 && diffDay < 7) return `${diffDay} 天前`

  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
}

export function formatFullDateTime(iso: string | null | undefined): string {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
}

export function formatMediaError(err: unknown, fallback = "操作失败"): string {
  const code = err instanceof Error ? err.message : String(err ?? "")
  const table: Record<string, string> = {
    AUTH_REQUIRED: "登录状态已失效，请重新通过 Cloudflare Access 验证",
    FORBIDDEN: "无权限执行该操作或请求来源校验失败",
    INVALID_MEDIA_FILE: "文件格式不受支持（仅支持 JPG / PNG / WebP / GIF）",
    MEDIA_FILE_TOO_LARGE: "文件超出单张 50 MB 大小上限",
    INVALID_MEDIA_TYPE: "图片类型不受支持",
    INVALID_MEDIA_SIGNATURE: "文件二进制头与声明的图片类型不匹配",
    INVALID_MEDIA_DISPLAY_NAME: "图片显示名称无效或为空",
    MEDIA_ASSET_NOT_FOUND: "未找到该图片资产（可能已被删除）",
    MEDIA_ASSET_NOT_AVAILABLE: "当前状态下不可执行该操作",
    MEDIA_ASSET_VERSION_CONFLICT: "资产版本已变化，已自动同步最新状态后可重试",
    MEDIA_UPLOAD_EXPIRED: "上传会话已过期，请点击重试",
    MEDIA_UPLOAD_CONFLICT: "上传会话冲突，请重试",
    MEDIA_UPLOAD_SIZE_MISMATCH: "上传体积与声明不一致",
    MEDIA_PURGE_FORBIDDEN: "无权执行该池的引用移除操作",
    INVALID_MEDIA_POOL:
      "资产池标识不合法（需为 1~32 位小写字母、数字、下划线或连字符，且不能为保留字）",
    MEDIA_POOL_NOT_FOUND: "未找到指定的资产池",
    MEDIA_POOL_ALREADY_EXISTS: "该资产池标识已存在，请更换其他名称",
    MEDIA_POOL_IN_USE: "该资产池仍有有效图片、回收站条目或未吊销 Token，无法删除",
    MEDIA_POOL_PROTECTED: "内置 default 资产池不可删除或改为外部托管",
    MEDIA_POOL_EXTERNALLY_MANAGED:
      "该资产池由外部系统托管，图床管理台仅支持只读浏览与复制直链",
    INVALID_IMPORT_URL: "请输入合法的 http(s) 图片外链地址",
    IMPORT_URL_BLOCKED: "出于安全限制，仅允许转存公网域名图片（禁止内网/IP/本站地址）",
    IMPORT_HOTLINK_FORBIDDEN:
      "目标站点存在防盗链或拒绝访问（HTTP 401/403），请复制图片后直接粘贴上传",
    IMPORT_FETCH_FAILED: "拉取远端图片失败或超时，请检查链接是否可公网访问",
    MEDIA_STORAGE_NOT_CONFIGURED: "对象存储未配置",
    MEDIA_SERVICE_UNAVAILABLE: "媒体服务暂不可用，请稍后再试",
    MEDIA_REQUEST_FAILED: "请求失败，请稍后重试",
  }
  return table[code] ?? (code || fallback)
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

export function escapeMarkdownAlt(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replace(/[\r\n]+/g, " ")
}

export function buildMarkdownSnippet(displayName: string, url: string): string {
  const safeUrl = /[\s()<>]/.test(url)
    ? `<${url.replaceAll("<", "%3C").replaceAll(">", "%3E")}>`
    : url
  return `![${escapeMarkdownAlt(displayName)}](${safeUrl})`
}

export function buildHtmlSnippet(
  displayName: string,
  url: string,
  dimensions?: { width?: number | null; height?: number | null }
): string {
  const widthAttr =
    typeof dimensions?.width === "number" && dimensions.width > 0
      ? ` width="${dimensions.width}"`
      : ""
  const heightAttr =
    typeof dimensions?.height === "number" && dimensions.height > 0
      ? ` height="${dimensions.height}"`
      : ""
  return `<img src="${escapeHtmlAttr(url)}" alt="${escapeHtmlAttr(displayName)}"${widthAttr}${heightAttr} loading="lazy" />`
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  if (target.isContentEditable) return true
  return Boolean(
    target.closest(
      "[contenteditable='true'], [role='dialog']:not([aria-modal='false']), [role='alertdialog'], [role='menu'], [role='listbox']"
    )
  )
}

export function hasActiveModalOrMenu(): boolean {
  if (typeof document === "undefined") return false
  return Boolean(
    document.querySelector(
      "[role='dialog']:not([aria-modal='false']), [role='alertdialog'], [role='menu'], [data-base-ui-inert]"
    )
  )
}

export function backdropClassName(backdrop: PreviewBackdrop): string {
  switch (backdrop) {
    case "white":
      return "preview-backdrop-white"
    case "neutral":
      return "preview-backdrop-neutral"
    case "dark":
      return "preview-backdrop-dark"
    case "checker":
    default:
      return "preview-backdrop-checker"
  }
}

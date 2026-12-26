import { useEffect, useState } from "react"
import type { MediaAssetDto } from "@level-insouciant/media-client"

import {
  buildHtmlSnippet,
  buildMarkdownSnippet,
  escapeHtmlAttr,
  escapeMarkdownAlt,
} from "./utils"

export type CopyPresetKey = "url" | "markdown" | "html" | "custom"

export type CopyPresetState = {
  active: CopyPresetKey
  customTemplate: string
}

const STORAGE_KEY = "moeblue-media-copy-preset-v1"
export const DEFAULT_CUSTOM_TEMPLATE =
  '<img src="{url}" alt="{name}" width="{width}" height="{height}" />'

export const COPY_PRESET_OPTIONS: Array<{
  key: CopyPresetKey
  label: string
  shortLabel: string
  description: string
}> = [
  {
    key: "url",
    label: "直链 URL",
    shortLabel: "URL",
    description: "纯公开图片直链",
  },
  {
    key: "markdown",
    label: "Markdown",
    shortLabel: "MD",
    description: "![名称](直链)",
  },
  {
    key: "html",
    label: "HTML <img>",
    shortLabel: "HTML",
    description: "自动带真实宽高属性",
  },
  {
    key: "custom",
    label: "自定义模板",
    shortLabel: "模板",
    description: "支持 {url} {name} {width} {height} 等变量",
  },
]

function loadCopyPresetState(): CopyPresetState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CopyPresetState>
      const active: CopyPresetKey =
        parsed.active === "url" ||
        parsed.active === "markdown" ||
        parsed.active === "html" ||
        parsed.active === "custom"
          ? parsed.active
          : "url"
      const customTemplate =
        typeof parsed.customTemplate === "string" &&
        parsed.customTemplate.trim().length > 0
          ? parsed.customTemplate
          : DEFAULT_CUSTOM_TEMPLATE
      return { active, customTemplate }
    }
  } catch {
    // Ignore storage read failures
  }
  return {
    active: "url",
    customTemplate: DEFAULT_CUSTOM_TEMPLATE,
  }
}

export function useCopyPreset() {
  const [state, setState] = useState<CopyPresetState>(loadCopyPresetState)

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    } catch {
      // Ignore storage write failures
    }
  }, [state])

  return {
    preset: state,
    setActivePreset: (active: CopyPresetKey) =>
      setState((curr) => ({ ...curr, active })),
    setCustomTemplate: (customTemplate: string) =>
      setState((curr) => ({ ...curr, customTemplate })),
  }
}

export function getCopyPresetLabel(active: CopyPresetKey): string {
  return (
    COPY_PRESET_OPTIONS.find((opt) => opt.key === active)?.label ?? "图片 URL"
  )
}

export function getCopyPresetShortLabel(active: CopyPresetKey): string {
  return (
    COPY_PRESET_OPTIONS.find((opt) => opt.key === active)?.shortLabel ?? "URL"
  )
}

export function formatAssetByCopyPreset(
  asset: Pick<
    MediaAssetDto,
    "displayName" | "publicUrl" | "width" | "height" | "objectKey" | "mimeType"
  >,
  preset: CopyPresetState
): string {
  switch (preset.active) {
    case "markdown":
      return buildMarkdownSnippet(asset.displayName, asset.publicUrl)
    case "html":
      return buildHtmlSnippet(asset.displayName, asset.publicUrl, {
        width: asset.width,
        height: asset.height,
      })
    case "custom": {
      const safeMdUrl = /[\s()<>]/.test(asset.publicUrl)
        ? `<${asset.publicUrl.replaceAll("<", "%3C").replaceAll(">", "%3E")}>`
        : asset.publicUrl
      const template =
        preset.customTemplate.trim() || DEFAULT_CUSTOM_TEMPLATE
      const replacements: Record<string, string> = {
        url: asset.publicUrl,
        htmlUrl: escapeHtmlAttr(asset.publicUrl),
        mdUrl: safeMdUrl,
        name: escapeHtmlAttr(asset.displayName),
        rawName: asset.displayName,
        alt: escapeMarkdownAlt(asset.displayName),
        width: typeof asset.width === "number" ? String(asset.width) : "",
        height: typeof asset.height === "number" ? String(asset.height) : "",
        key: asset.objectKey,
        mime: asset.mimeType,
      }
      return template.replace(
        /\{(url|htmlUrl|mdUrl|name|rawName|alt|width|height|key|mime)\}/g,
        (_, key: string) => replacements[key] ?? ""
      )
    }
    case "url":
    default:
      return asset.publicUrl
  }
}

import { useEffect, useRef, useState } from "react"
import { Dialog } from "@base-ui/react/dialog"
import type { MediaAssetDto } from "@level-insouciant/media-client"
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Maximize,
  Minus,
  Plus,
  X,
} from "lucide-react"

import {
  backdropClassName,
  buildMarkdownSnippet,
  copyToClipboard,
  formatBytes,
  formatShortMime,
  type PreviewBackdrop,
} from "../utils"

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const

const BACKDROPS: Array<{
  key: PreviewBackdrop
  label: string
  swatch: string
}> = [
  { key: "checker", label: "棋盘格", swatch: "preview-backdrop-checker" },
  { key: "white", label: "白底", swatch: "bg-white" },
  { key: "neutral", label: "中灰", swatch: "bg-[#808080]" },
  { key: "dark", label: "深底", swatch: "bg-[#111114]" },
]

export function AssetLightbox({
  items,
  assetId,
  backdrop,
  onBackdropChange,
  onSelectAsset,
  onClose,
  onCopySuccess,
  onCopyError,
}: {
  items: MediaAssetDto[]
  assetId: string | null
  backdrop: PreviewBackdrop
  onBackdropChange: (next: PreviewBackdrop) => void
  onSelectAsset: (asset: MediaAssetDto) => void
  onClose: () => void
  onCopySuccess: (label: string) => void
  onCopyError: () => void
}) {
  const index = assetId ? items.findIndex((item) => item.id === assetId) : -1
  const asset = index >= 0 ? items[index] : null
  const open = Boolean(asset)

  const [zoomMode, setZoomMode] = useState<"fit" | "scale">("fit")
  const [scale, setScale] = useState(1)
  const [naturalDims, setNaturalDims] = useState<{
    w: number
    h: number
  } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const scrollStageRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const backdropRefs = useRef<Array<HTMLButtonElement | null>>([])

  useEffect(() => {
    setZoomMode("fit")
    setScale(1)
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalDims({ w: img.naturalWidth, h: img.naturalHeight })
    } else {
      setNaturalDims(null)
    }
  }, [assetId, asset?.publicUrl])

  // Center scrollbars cleanly after entering zoomed/1:1 mode on a large image
  useEffect(() => {
    if (zoomMode !== "scale") return
    const stage = scrollStageRef.current
    if (!stage) return
    window.requestAnimationFrame(() => {
      const maxX = Math.max(0, stage.scrollWidth - stage.clientWidth)
      const maxY = Math.max(0, stage.scrollHeight - stage.clientHeight)
      stage.scrollTo({ left: Math.round(maxX / 2), top: Math.round(maxY / 2) })
    })
  }, [zoomMode, scale, naturalDims])

  useEffect(() => {
    if (!open || !asset) return

    function handleKeyDown(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      ) {
        return
      }
      const target = e.target instanceof HTMLElement ? e.target : null
      if (target) {
        const tag = target.tagName
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
        if (
          (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
          target.closest("[role='radiogroup']")
        ) {
          return
        }
      }

      if (e.key === "ArrowLeft" && index > 0) {
        e.preventDefault()
        onSelectAsset(items[index - 1]!)
      } else if (e.key === "ArrowRight" && index < items.length - 1) {
        e.preventDefault()
        onSelectAsset(items[index + 1]!)
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault()
        setZoomMode("scale")
        setScale((curr) => {
          const next = ZOOM_STEPS.find((step) => step > curr)
          return next ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!
        })
      } else if (e.key === "-") {
        e.preventDefault()
        setZoomMode("scale")
        setScale((curr) => {
          const lower = [...ZOOM_STEPS].reverse().find((step) => step < curr)
          return lower ?? ZOOM_STEPS[0]!
        })
      } else if (e.key === "0") {
        e.preventDefault()
        setZoomMode("fit")
        setScale(1)
      } else if (e.key === "1") {
        e.preventDefault()
        setZoomMode("scale")
        setScale(1)
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [asset, index, items, onSelectAsset, open])

  async function handleCopy(key: string, text: string, label: string) {
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopiedKey(key)
      onCopySuccess(label)
      setTimeout(
        () => setCopiedKey((curr) => (curr === key ? null : curr)),
        1500
      )
    } else {
      onCopyError()
    }
  }

  function stepZoom(direction: 1 | -1) {
    setZoomMode("scale")
    setScale((curr) => {
      if (direction > 0) {
        return (
          ZOOM_STEPS.find((step) => step > curr) ??
          ZOOM_STEPS[ZOOM_STEPS.length - 1]!
        )
      }
      return [...ZOOM_STEPS].reverse().find((step) => step < curr) ?? ZOOM_STEPS[0]!
    })
  }

  function handleBackdropKeyDown(
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number
  ) {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault()
      const next = (idx + 1) % BACKDROPS.length
      onBackdropChange(BACKDROPS[next]!.key)
      backdropRefs.current[next]?.focus()
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault()
      const prev = (idx - 1 + BACKDROPS.length) % BACKDROPS.length
      onBackdropChange(BACKDROPS[prev]!.key)
      backdropRefs.current[prev]?.focus()
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[60] bg-black/80 backdrop-blur-md transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-[61] flex flex-col">
          <Dialog.Popup className="relative flex size-full flex-col outline-none">
            {asset ? (
              <>
                <Dialog.Title className="sr-only">
                  {asset.displayName} 灯箱预览
                </Dialog.Title>
                <Dialog.Description className="sr-only">
                  使用左右方向键切换图片，加减号缩放，ESC 退出灯箱
                </Dialog.Description>

                {/* Top floating optical glass HUD */}
                <header className="pointer-events-none fixed top-4 right-4 left-4 z-20 flex items-center justify-between gap-3">
                  <div className="studio-glass-strong pointer-events-auto flex min-w-0 items-center gap-3 rounded-xl border border-border-strong px-3.5 py-2">
                    <span className="font-mono text-xs text-muted tabular-nums">
                      {String(index + 1).padStart(2, "0")}/
                      {String(items.length).padStart(2, "0")}
                    </span>
                    <span className="h-3.5 w-px bg-border-strong" />
                    <p
                      className="max-w-[34vw] truncate text-[13px] font-medium text-fg sm:max-w-xs"
                      title={asset.displayName}
                    >
                      {asset.displayName}
                    </p>
                    <span className="hidden font-mono text-[11px] text-muted tabular-nums md:inline">
                      {formatShortMime(asset.mimeType)} ·{" "}
                      {formatBytes(asset.sizeBytes)}
                      {naturalDims ? ` · ${naturalDims.w}×${naturalDims.h}` : ""}
                    </span>
                  </div>

                  <div className="studio-glass-strong pointer-events-auto flex items-center gap-1 rounded-xl border border-border-strong p-1.5">
                    <button
                      type="button"
                      aria-label="复制图片 URL"
                      title="复制图片 URL"
                      onClick={() =>
                        void handleCopy("url", asset.publicUrl, "图片 URL")
                      }
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-fg transition hover:bg-surface-subtle focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      {copiedKey === "url" ? (
                        <Check className="size-3.5 text-success" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                      <span className="hidden sm:inline">URL</span>
                    </button>
                    <button
                      type="button"
                      aria-label="复制 Markdown"
                      title="复制 Markdown"
                      onClick={() =>
                        void handleCopy(
                          "md",
                          buildMarkdownSnippet(asset.displayName, asset.publicUrl),
                          "Markdown"
                        )
                      }
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-fg transition hover:bg-surface-subtle focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      {copiedKey === "md" ? (
                        <Check className="size-3.5 text-success" />
                      ) : (
                        <Code2 className="size-3.5" />
                      )}
                      <span className="hidden sm:inline">MD</span>
                    </button>
                    <a
                      href={asset.publicUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="新标签打开原图"
                      aria-label="新标签打开原图"
                      className="inline-flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <ExternalLink className="size-3.5" />
                    </a>
                    <span className="mx-0.5 h-4 w-px bg-border-strong" />
                    <Dialog.Close
                      aria-label="关闭灯箱"
                      className="inline-flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <X className="size-4" />
                    </Dialog.Close>
                  </div>
                </header>

                {/* Pure scrollable image stage — w-max min-w-full keeps symmetric padding for wide images and bottom clearance for mobile HUD */}
                <div
                  ref={scrollStageRef}
                  className={`relative flex-1 overflow-auto ${backdropClassName(backdrop)}`}
                  onClick={(e) => {
                    if (e.target === e.currentTarget) onClose()
                  }}
                >
                  <div
                    className="box-border flex min-h-full w-max min-w-full px-6 pt-20 pb-28 sm:px-20 sm:pb-24"
                    onClick={(e) => {
                      if (e.target === e.currentTarget) onClose()
                    }}
                  >
                    <img
                      ref={imgRef}
                      src={asset.publicUrl}
                      alt={asset.displayName}
                      onLoad={(e) => {
                        const img = e.currentTarget
                        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                          setNaturalDims({
                            w: img.naturalWidth,
                            h: img.naturalHeight,
                          })
                        }
                      }}
                      onDoubleClick={() => {
                        if (zoomMode === "fit") {
                          setZoomMode("scale")
                          setScale(1)
                        } else {
                          setZoomMode("fit")
                          setScale(1)
                        }
                      }}
                      style={
                        zoomMode === "scale" && naturalDims
                          ? {
                              width: `${Math.round(naturalDims.w * scale)}px`,
                              height: `${Math.round(naturalDims.h * scale)}px`,
                              maxWidth: "none",
                              maxHeight: "none",
                            }
                          : undefined
                      }
                      className={
                        zoomMode === "fit"
                          ? "m-auto max-h-[calc(100dvh-12rem)] max-w-[calc(100vw-3rem)] cursor-zoom-in object-contain select-none sm:max-h-[calc(100dvh-11rem)] sm:max-w-[calc(100vw-10rem)]"
                          : "m-auto shrink-0 cursor-zoom-out select-none"
                      }
                    />
                  </div>

                  {/* Floating prev/next navigation pills */}
                  {index > 0 ? (
                    <button
                      type="button"
                      onClick={() => onSelectAsset(items[index - 1]!)}
                      aria-label="上一张图片"
                      className="studio-glass-strong fixed top-1/2 left-4 z-20 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-border-strong text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <ChevronLeft className="size-5" />
                    </button>
                  ) : null}

                  {index < items.length - 1 ? (
                    <button
                      type="button"
                      onClick={() => onSelectAsset(items[index + 1]!)}
                      aria-label="下一张图片"
                      className="studio-glass-strong fixed top-1/2 right-4 z-20 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-border-strong text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <ChevronRight className="size-5" />
                    </button>
                  ) : null}
                </div>

                {/* Bottom floating optical glass control dock */}
                <footer className="pointer-events-none fixed right-4 bottom-4 left-4 z-20 flex justify-center">
                  <div className="studio-glass-strong pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-2xl border border-border-strong px-3 py-1.5 text-xs">
                    {/* Zoom controls */}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => stepZoom(-1)}
                        aria-label="缩小"
                        className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                      >
                        <Minus className="size-3.5" />
                      </button>
                      <span className="w-12 text-center font-mono text-[11px] text-fg tabular-nums">
                        {zoomMode === "fit"
                          ? "适应"
                          : `${Math.round(scale * 100)}%`}
                      </span>
                      <button
                        type="button"
                        onClick={() => stepZoom(1)}
                        aria-label="放大"
                        className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                      >
                        <Plus className="size-3.5" />
                      </button>
                    </div>

                    <span className="h-4 w-px bg-border-strong" />

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setZoomMode("fit")
                          setScale(1)
                        }}
                        className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                          zoomMode === "fit"
                            ? "bg-accent-soft text-accent"
                            : "text-muted hover:bg-surface-subtle hover:text-fg"
                        }`}
                      >
                        <Maximize className="size-3" />
                        适应
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setZoomMode("scale")
                          setScale(1)
                        }}
                        className={`inline-flex h-7 items-center rounded-lg px-2 font-mono text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                          zoomMode === "scale" && scale === 1
                            ? "bg-accent-soft text-accent"
                            : "text-muted hover:bg-surface-subtle hover:text-fg"
                        }`}
                      >
                        1:1
                      </button>
                    </div>

                    <span className="h-4 w-px bg-border-strong" />

                    {/* Independent backdrop switcher */}
                    <div
                      className="flex items-center gap-1.5"
                      role="radiogroup"
                      aria-label="灯箱透明底板"
                    >
                      {BACKDROPS.map((opt, idx) => {
                        const active = backdrop === opt.key
                        return (
                          <button
                            key={opt.key}
                            ref={(el) => {
                              backdropRefs.current[idx] = el
                            }}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            aria-label={`灯箱底板：${opt.label}`}
                            tabIndex={active ? 0 : -1}
                            title={`底板：${opt.label}`}
                            onClick={() => onBackdropChange(opt.key)}
                            onKeyDown={(e) => handleBackdropKeyDown(e, idx)}
                            className={`size-5 rounded-full border transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-surface focus-visible:outline-none ${opt.swatch} ${
                              active
                                ? "border-accent ring-2 ring-accent ring-offset-1 ring-offset-surface"
                                : "border-border-strong opacity-80 hover:opacity-100"
                            }`}
                          />
                        )
                      })}
                    </div>
                  </div>
                </footer>
              </>
            ) : null}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

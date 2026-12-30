import { useEffect, useRef } from "react"
import type { MediaAssetDto } from "@level-insouciant/media-client"
import { ChevronLeft, ChevronRight, Maximize2 } from "lucide-react"

import {
  getAssetSelectionKey,
  resolveMediaPreviewUrl,
  type DeliveryConfig,
} from "../utils"

export function FilmstripBar({
  items,
  selectedKey,
  isGlobalObjectView = false,
  delivery,
  onSelect,
  onOpenLightbox,
}: {
  items: MediaAssetDto[]
  selectedKey: string | null
  isGlobalObjectView?: boolean
  delivery?: DeliveryConfig
  onSelect: (asset: MediaAssetDto) => void
  onOpenLightbox: (asset: MediaAssetDto) => void
}) {
  const activeRef = useRef<HTMLButtonElement | null>(null)

  const selectedIndex = selectedKey
    ? items.findIndex(
        (item) => getAssetSelectionKey(item, isGlobalObjectView) === selectedKey
      )
    : -1
  const currentAsset =
    selectedIndex >= 0 ? items[selectedIndex] : (items[0] ?? null)

  useEffect(() => {
    activeRef.current?.scrollIntoView({
      behavior: "smooth",
      inline: "center",
      block: "nearest",
    })
  }, [selectedKey])

  if (items.length === 0) return null

  const canPrev = selectedIndex > 0
  const canNext = selectedIndex >= 0 && selectedIndex < items.length - 1

  return (
    <div
      aria-label="底部胶片条"
      className="studio-glass sticky bottom-3 z-20 mx-auto mt-5 flex w-full max-w-4xl items-center gap-2 rounded-2xl border border-border-strong px-2.5 py-2"
    >
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          disabled={!canPrev}
          onClick={() => {
            if (canPrev) onSelect(items[selectedIndex - 1]!)
          }}
          aria-label="上一张"
          className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-30"
        >
          <ChevronLeft className="size-4" />
        </button>
        <button
          type="button"
          disabled={!canNext}
          onClick={() => {
            if (canNext) onSelect(items[selectedIndex + 1]!)
          }}
          aria-label="下一张"
          className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-30"
        >
          <ChevronRight className="size-4" />
        </button>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-1 py-0.5">
        {items.map((asset) => {
          const itemKey = getAssetSelectionKey(asset, isGlobalObjectView)
          const isSelected = itemKey === selectedKey
          return (
            <button
              key={itemKey}
              ref={isSelected ? activeRef : undefined}
              type="button"
              onClick={() => onSelect(asset)}
              onDoubleClick={() => onOpenLightbox(asset)}
              aria-label={`定位图片 ${asset.displayName}`}
              title={asset.displayName}
              className={`relative h-10 w-13 shrink-0 overflow-hidden rounded-md bg-matte p-0.5 transition outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-surface ${
                isSelected
                  ? "ring-2 ring-accent ring-offset-1 ring-offset-surface"
                  : "opacity-75 ring-1 ring-border hover:opacity-100"
              }`}
            >
              <img
                src={resolveMediaPreviewUrl(asset.publicUrl, "thumb", delivery)}
                alt={asset.displayName}
                loading="lazy"
                className="size-full object-contain"
              />
            </button>
          )
        })}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-l border-border pl-2.5">
        <span className="font-mono text-[11px] text-muted tabular-nums">
          {selectedIndex >= 0
            ? `${String(selectedIndex + 1).padStart(2, "0")} / ${String(items.length).padStart(2, "0")}`
            : `— / ${String(items.length).padStart(2, "0")}`}
        </span>
        {currentAsset ? (
          <button
            type="button"
            onClick={() => onOpenLightbox(currentAsset)}
            title="打开灯箱检视"
            aria-label="打开灯箱检视"
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary-bg px-2.5 text-[11px] font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          >
            <Maximize2 className="size-3" />
            <span className="hidden sm:inline">灯箱</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}

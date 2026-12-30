import { useState } from "react"
import { Menu } from "@base-ui/react/menu"
import type { MediaAssetDto } from "@level-insouciant/media-client"
import {
  Check,
  Code2,
  Copy,
  Ellipsis,
  ExternalLink,
  Layers,
  Lock,
  Maximize2,
  PanelRight,
  Trash2,
} from "lucide-react"

import {
  formatAssetByCopyPreset,
  getCopyPresetLabel,
  getCopyPresetShortLabel,
  type CopyPresetState,
} from "../copy-presets"
import {
  buildHtmlSnippet,
  buildMarkdownSnippet,
  copyToClipboard,
  formatBytes,
  formatRelativeDate,
  formatShortMime,
  getAssetSelectionKey,
  resolveMediaPreviewUrl,
  type DeliveryConfig,
} from "../utils"

export type ViewMode = "grid" | "list"
export type GridDensity = "compact" | "comfortable" | "large"

function AssetActionMenu({
  asset,
  allowTrash = true,
  onInspect,
  onOpenLightbox,
  onCopy,
  onTrash,
}: {
  asset: MediaAssetDto
  allowTrash?: boolean
  onInspect: () => void
  onOpenLightbox: () => void
  onCopy: (text: string, label: string) => void
  onTrash?: () => void
}) {
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={`更多操作：${asset.displayName}`}
        onClick={(e) => e.stopPropagation()}
        className="inline-flex size-7 items-center justify-center rounded-md text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
      >
        <Ellipsis className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50">
          <Menu.Popup
            onClick={(e) => e.stopPropagation()}
            className="studio-popover min-w-44 rounded-xl border border-border-strong p-1 text-xs text-fg transition duration-100 outline-none data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0"
          >
            <Menu.Item
              onClick={onOpenLightbox}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-fg outline-none data-[highlighted]:bg-surface-subtle"
            >
              <Maximize2 className="size-3.5 text-muted" />
              灯箱放大检视
            </Menu.Item>
            <Menu.Item
              onClick={onInspect}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-fg outline-none data-[highlighted]:bg-surface-subtle"
            >
              <PanelRight className="size-3.5 text-muted" />
              检视信息与改名
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-border" />
            <Menu.Item
              onClick={() => onCopy(asset.publicUrl, "图片 URL")}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-fg outline-none data-[highlighted]:bg-surface-subtle"
            >
              <Copy className="size-3.5 text-muted" />
              复制直链 URL
            </Menu.Item>
            <Menu.Item
              onClick={() =>
                onCopy(
                  buildMarkdownSnippet(asset.displayName, asset.publicUrl),
                  "Markdown"
                )
              }
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-fg outline-none data-[highlighted]:bg-surface-subtle"
            >
              <Code2 className="size-3.5 text-muted" />
              复制 Markdown
            </Menu.Item>
            <Menu.Item
              onClick={() =>
                onCopy(
                  buildHtmlSnippet(asset.displayName, asset.publicUrl, {
                    width: asset.width,
                    height: asset.height,
                  }),
                  "HTML <img>"
                )
              }
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-fg outline-none data-[highlighted]:bg-surface-subtle"
            >
              <Code2 className="size-3.5 text-muted" />
              复制 HTML
            </Menu.Item>
            <Menu.LinkItem
              href={asset.publicUrl}
              target="_blank"
              rel="noreferrer"
              closeOnClick
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-fg outline-none data-[highlighted]:bg-surface-subtle"
            >
              <ExternalLink className="size-3.5 text-muted" />
              新标签打开原图
            </Menu.LinkItem>
            {allowTrash && onTrash ? (
              <>
                <Menu.Separator className="my-1 h-px bg-border" />
                <Menu.Item
                  onClick={onTrash}
                  className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-danger outline-none data-[highlighted]:bg-danger-soft"
                >
                  <Trash2 className="size-3.5" />
                  移入回收站
                </Menu.Item>
              </>
            ) : null}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

export function AssetCanvasSkeleton({
  viewMode,
  density,
}: {
  viewMode: ViewMode
  density: GridDensity
}) {
  if (viewMode === "list") {
    return (
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
        {Array.from({ length: 8 }).map((_, idx) => (
          <div key={idx} className="flex items-center gap-3 px-3.5 py-2.5">
            <div className="size-11 shrink-0 animate-pulse rounded-md bg-matte" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-3.5 w-44 animate-pulse rounded bg-matte" />
              <div className="h-2.5 w-28 animate-pulse rounded bg-surface-subtle" />
            </div>
          </div>
        ))}
      </div>
    )
  }

  const gridClass =
    density === "compact"
      ? "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
      : density === "large"
        ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
        : "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4"

  return (
    <div className={`grid gap-4 ${gridClass}`}>
      {Array.from({ length: 12 }).map((_, idx) => (
        <div key={idx} className="space-y-2">
          <div className="aspect-[4/3] animate-pulse rounded-lg bg-matte" />
          <div className="h-3.5 w-3/4 animate-pulse rounded bg-matte" />
          <div className="h-2.5 w-1/2 animate-pulse rounded bg-surface-subtle" />
        </div>
      ))}
    </div>
  )
}

function PoolRefBadge({ asset }: { asset: MediaAssetDto }) {
  const refCount = asset.refCount ?? asset.poolRefs?.length ?? 1
  if (refCount > 1) {
    return (
      <span
        title={`被 ${refCount} 个资产池引用`}
        className="inline-flex items-center gap-1 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white backdrop-blur-xs"
      >
        <Layers className="size-2.5" />
        {refCount} 池
      </span>
    )
  }
  const singleRef = asset.poolRefs?.[0]
  const poolLabel =
    asset.poolDisplayName ??
    asset.pool ??
    singleRef?.poolDisplayName ??
    singleRef?.pool
  const isExternal =
    asset.poolManagedBy === "external" ||
    singleRef?.poolManagedBy === "external"
  if (!poolLabel) return null
  return (
    <span
      title={`所属资产池：${poolLabel}${isExternal ? "（外部托管只读）" : ""}`}
      className="inline-flex max-w-24 items-center gap-1 truncate rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-xs"
    >
      {isExternal ? <Lock className="size-2.5 shrink-0 text-amber-300" /> : null}
      <span className="truncate">{poolLabel}</span>
    </span>
  )
}

export function AssetCanvas({
  items,
  selectedKey,
  checkedKeys,
  isGlobalObjectView = false,
  allowTrash = true,
  showPoolBadge = false,
  viewMode,
  density,
  delivery,
  copyPreset,
  onSelect,
  onToggleCheck,
  onOpenLightbox,
  onCopySuccess,
  onCopyError,
  onTrash,
}: {
  items: MediaAssetDto[]
  selectedKey: string | null
  checkedKeys?: ReadonlySet<string>
  isGlobalObjectView?: boolean
  allowTrash?: boolean
  showPoolBadge?: boolean
  viewMode: ViewMode
  density: GridDensity
  delivery?: DeliveryConfig
  copyPreset?: CopyPresetState
  onSelect: (asset: MediaAssetDto, options?: { openInspector?: boolean }) => void
  onToggleCheck?: (asset: MediaAssetDto, index: number, shiftKey: boolean) => void
  onOpenLightbox: (asset: MediaAssetDto) => void
  onCopySuccess: (label: string) => void
  onCopyError: () => void
  onTrash?: (asset: MediaAssetDto) => void
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const hasAnyChecked = (checkedKeys?.size ?? 0) > 0
  const defaultCopyLabel = copyPreset
    ? getCopyPresetLabel(copyPreset.active)
    : "图片 URL"
  const defaultCopyShort = copyPreset
    ? getCopyPresetShortLabel(copyPreset.active)
    : "URL"

  function getDefaultCopyPayload(asset: MediaAssetDto): string {
    return copyPreset
      ? formatAssetByCopyPreset(asset, copyPreset)
      : asset.publicUrl
  }

  async function handleCopy(assetId: string, text: string, label: string) {
    const ok = await copyToClipboard(text)
    if (ok) {
      const token = `${assetId}:${label}`
      setCopiedKey(token)
      onCopySuccess(label)
      setTimeout(() => {
        setCopiedKey((curr) => (curr === token ? null : curr))
      }, 1400)
    } else {
      onCopyError()
    }
  }

  if (viewMode === "list") {
    return (
      <div className="rounded-xl border border-border bg-surface">
        <div className="hidden grid-cols-[minmax(0,1fr)_4.5rem_5.5rem_6.5rem_7.5rem] items-center gap-3 border-b border-border bg-surface-subtle px-4 py-2 text-[11px] font-medium text-muted lg:grid">
          <span>资产名称</span>
          <span>格式</span>
          <span>体积</span>
          <span>上传时间</span>
          <span className="text-right">操作</span>
        </div>

        <div className="divide-y divide-border">
          {items.map((asset, index) => {
            const itemKey = getAssetSelectionKey(asset, isGlobalObjectView)
            const selected = itemKey === selectedKey
            const checked = checkedKeys?.has(itemKey) ?? false
            const copiedDefault = copiedKey === `${itemKey}:${defaultCopyLabel}`
            const refCount = asset.refCount ?? asset.poolRefs?.length ?? 1
            return (
              <div
                key={itemKey}
                onClick={() => onSelect(asset, { openInspector: true })}
                onDoubleClick={() => onOpenLightbox(asset)}
                className={`group grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3.5 py-2.5 transition lg:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem_6.5rem_7.5rem] lg:px-4 ${
                  checked || selected
                    ? "bg-accent-soft"
                    : "hover:bg-surface-subtle/80"
                }`}
              >
                <div className="flex min-w-0 items-center gap-3">
                  {onToggleCheck ? (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={`选择 ${asset.displayName}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleCheck(asset, index, e.shiftKey)
                      }}
                      className={`inline-flex size-4.5 shrink-0 items-center justify-center rounded border transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                        checked
                          ? "border-accent bg-accent text-white"
                          : "border-border-strong bg-surface hover:border-accent"
                      }`}
                    >
                      {checked ? <Check className="size-3" /> : null}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpenLightbox(asset)
                    }}
                    aria-label={`灯箱放大 ${asset.displayName}`}
                    className={`relative size-11 shrink-0 overflow-hidden rounded-md border bg-matte focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                      selected ? "border-accent ring-1 ring-accent" : "border-border"
                    }`}
                  >
                    <img
                      src={resolveMediaPreviewUrl(
                        asset.publicUrl,
                        "thumb",
                        delivery
                      )}
                      alt={asset.displayName}
                      loading={index < 8 ? "eager" : "lazy"}
                      decoding="async"
                      className="size-full object-contain p-0.5"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onSelect(asset, { openInspector: true })
                    }}
                    className="min-w-0 flex-1 text-left focus-visible:underline focus-visible:outline-none"
                  >
                    <div className="flex items-center gap-1.5">
                      <p
                        className="truncate text-[13px] font-medium text-fg"
                        title={asset.displayName}
                      >
                        {asset.displayName}
                      </p>
                      {showPoolBadge || refCount > 1 ? (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] text-muted ring-1 ring-border">
                          {refCount > 1
                            ? `${refCount} 池`
                            : (asset.poolDisplayName ??
                              asset.pool ??
                              asset.poolRefs?.[0]?.poolDisplayName ??
                              asset.poolRefs?.[0]?.pool ??
                              "")}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                      <span className="lg:hidden">
                        {formatShortMime(asset.mimeType)} ·{" "}
                        {formatBytes(asset.sizeBytes)} ·{" "}
                      </span>
                      {asset.objectKey}
                    </p>
                  </button>
                </div>

                <span className="hidden font-mono text-xs text-muted lg:inline">
                  {formatShortMime(asset.mimeType)}
                </span>
                <span className="hidden font-mono text-xs text-muted tabular-nums lg:inline">
                  {formatBytes(asset.sizeBytes)}
                </span>
                <span className="hidden text-xs text-muted tabular-nums lg:inline">
                  {formatRelativeDate(asset.createdAt)}
                </span>

                <div
                  className="flex items-center justify-end gap-1"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopy(
                        itemKey,
                        getDefaultCopyPayload(asset),
                        defaultCopyLabel
                      )
                    }
                    title={`复制 ${defaultCopyLabel}`}
                    aria-label={`复制 ${asset.displayName} ${defaultCopyLabel}`}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-border-strong bg-surface px-2 text-[11px] font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                  >
                    {copiedDefault ? (
                      <Check className="size-3 text-success" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    {defaultCopyShort}
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenLightbox(asset)}
                    title="灯箱检视"
                    aria-label={`灯箱检视 ${asset.displayName}`}
                    className="hidden size-7 items-center justify-center rounded-md text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none sm:inline-flex"
                  >
                    <Maximize2 className="size-3.5" />
                  </button>
                  <AssetActionMenu
                    asset={asset}
                    allowTrash={allowTrash && Boolean(onTrash)}
                    onInspect={() => onSelect(asset, { openInspector: true })}
                    onOpenLightbox={() => onOpenLightbox(asset)}
                    onCopy={(text, label) =>
                      void handleCopy(itemKey, text, label)
                    }
                    onTrash={onTrash ? () => onTrash(asset) : undefined}
                  />
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const gridClass =
    density === "compact"
      ? "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3.5"
      : density === "large"
        ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5"
        : "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4"

  return (
    <div className={`grid ${gridClass}`}>
      {items.map((asset, index) => {
        const itemKey = getAssetSelectionKey(asset, isGlobalObjectView)
        const selected = itemKey === selectedKey
        const checked = checkedKeys?.has(itemKey) ?? false
        const copiedDefault = copiedKey === `${itemKey}:${defaultCopyLabel}`
        const refCount = asset.refCount ?? asset.poolRefs?.length ?? 1

        return (
          <article key={itemKey} className="group flex flex-col">
            {/* Non-interactive frame wrapper containing sibling preview, checkbox & lightbox buttons */}
            <div className="relative aspect-[4/3] w-full">
              <button
                type="button"
                aria-pressed={selected}
                aria-label={`选择并检视 ${asset.displayName}`}
                onClick={(e) => {
                  if (onToggleCheck && (e.shiftKey || hasAnyChecked)) {
                    onToggleCheck(asset, index, e.shiftKey)
                    return
                  }
                  onSelect(asset, { openInspector: true })
                }}
                onDoubleClick={() => onOpenLightbox(asset)}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && e.key === " ") {
                    e.preventDefault()
                    onSelect(asset)
                    onOpenLightbox(asset)
                  }
                }}
                className={`block size-full cursor-pointer overflow-hidden rounded-lg bg-matte p-2 transition outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas ${
                  checked || selected
                    ? "ring-2 ring-accent ring-offset-2 ring-offset-canvas"
                    : "ring-1 ring-border hover:ring-border-strong"
                }`}
              >
                <img
                  src={resolveMediaPreviewUrl(
                    asset.publicUrl,
                    "thumb",
                    delivery
                  )}
                  alt={asset.displayName}
                  loading={index < 8 ? "eager" : "lazy"}
                  decoding="async"
                  className="size-full object-contain select-none"
                />
              </button>

              {onToggleCheck ? (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={`多选 ${asset.displayName}`}
                  title="多选（按住 Shift 可连选）"
                  onClick={(e) => {
                    e.stopPropagation()
                    onToggleCheck(asset, index, e.shiftKey)
                  }}
                  className={`absolute top-2 left-2 z-10 inline-flex size-6 items-center justify-center rounded-md border transition focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                    checked
                      ? "border-accent bg-accent text-white opacity-100"
                      : hasAnyChecked
                        ? "studio-glass border-border-strong text-transparent opacity-100 hover:border-accent"
                        : "studio-glass border-border-strong text-transparent opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:border-accent"
                  }`}
                >
                  <Check className="size-3.5" />
                </button>
              ) : null}

              {/* Sibling floating lightbox button — no nested interactive elements */}
              <button
                type="button"
                onClick={() => {
                  onSelect(asset)
                  onOpenLightbox(asset)
                }}
                aria-label={`灯箱放大 ${asset.displayName}`}
                title="灯箱放大检视 (空格)"
                className="studio-glass absolute top-2 right-2 z-10 inline-flex size-7 items-center justify-center rounded-md border border-border-strong text-fg opacity-0 transition group-focus-within:opacity-100 group-hover:opacity-100 hover:border-accent hover:text-accent focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <Maximize2 className="size-3.5" />
              </button>

              {/* Format plate tag */}
              <span className="pointer-events-none absolute bottom-2 left-2 rounded bg-black/60 px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-wider text-white backdrop-blur-xs">
                {formatShortMime(asset.mimeType)}
              </span>

              {/* Pool / shared ref-count badge */}
              {showPoolBadge || refCount > 1 ? (
                <span className="pointer-events-none absolute right-2 bottom-2">
                  <PoolRefBadge asset={asset} />
                </span>
              ) : null}
            </div>

            <div className="mt-2 flex items-start justify-between gap-1.5 px-0.5">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => onSelect(asset, { openInspector: true })}
                  className={`block max-w-full truncate text-left text-[13px] leading-snug font-medium transition focus-visible:underline focus-visible:outline-none ${
                    selected ? "text-accent" : "text-fg hover:text-accent"
                  }`}
                  title={asset.displayName}
                >
                  {asset.displayName}
                </button>
                <p className="mt-0.5 truncate font-mono text-[11px] text-subtle tabular-nums">
                  {asset.width && asset.height
                    ? `${asset.width}×${asset.height} · `
                    : ""}
                  {formatBytes(asset.sizeBytes)} ·{" "}
                  {formatRelativeDate(asset.createdAt)}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={() =>
                    void handleCopy(
                      itemKey,
                      getDefaultCopyPayload(asset),
                      defaultCopyLabel
                    )
                  }
                  aria-label={`复制 ${asset.displayName} ${defaultCopyLabel}`}
                  title={`复制 ${defaultCopyLabel}`}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  {copiedDefault ? (
                    <Check className="size-3.5 text-success" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </button>
                <AssetActionMenu
                  asset={asset}
                  allowTrash={allowTrash && Boolean(onTrash)}
                  onInspect={() => onSelect(asset, { openInspector: true })}
                  onOpenLightbox={() => onOpenLightbox(asset)}
                  onCopy={(text, label) =>
                    void handleCopy(itemKey, text, label)
                  }
                  onTrash={onTrash ? () => onTrash(asset) : undefined}
                />
              </div>
            </div>
          </article>
        )
      })}
    </div>
  )
}

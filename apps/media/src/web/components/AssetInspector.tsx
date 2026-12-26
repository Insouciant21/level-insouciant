import { useEffect, useRef, useState, type FormEvent } from "react"
import { Drawer } from "@base-ui/react/drawer"
import type { MediaAssetDto, PurgePolicy } from "@level-insouciant/media-client"
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  LoaderCircle,
  Maximize2,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react"

import {
  formatAssetByCopyPreset,
  type CopyPresetState,
} from "../copy-presets"
import {
  backdropClassName,
  buildHtmlSnippet,
  buildMarkdownSnippet,
  copyToClipboard,
  formatBytes,
  formatFullDateTime,
  formatShortMime,
  resolveMediaPreviewUrl,
  useMediaQuery,
  type DeliveryConfig,
  type PreviewBackdrop,
} from "../utils"

const BACKDROP_OPTIONS: Array<{
  key: PreviewBackdrop
  label: string
  swatchClass: string
}> = [
  { key: "checker", label: "棋盘格", swatchClass: "preview-backdrop-checker" },
  { key: "white", label: "白底", swatchClass: "bg-white" },
  { key: "neutral", label: "中灰", swatchClass: "bg-[#808080]" },
  { key: "dark", label: "深底", swatchClass: "bg-[#111114]" },
]

export type AssetInspectorBodyProps = {
  asset: MediaAssetDto | null
  mode: "library" | "trash"
  purgePolicy: PurgePolicy
  delivery?: DeliveryConfig
  copyPreset?: CopyPresetState
  backdrop: PreviewBackdrop
  onBackdropChange: (next: PreviewBackdrop) => void
  onOpenLightbox: (asset: MediaAssetDto) => void
  onRename: (asset: MediaAssetDto, nextName: string) => Promise<boolean>
  onTrash: (asset: MediaAssetDto) => Promise<void>
  onRestore: (asset: MediaAssetDto) => Promise<void>
  onRequestPurge: (asset: MediaAssetDto) => void
  onCopySuccess: (label: string) => void
  onCopyError: () => void
  onClose?: () => void
}

function AssetInspectorDetail({
  asset,
  mode,
  purgePolicy,
  delivery,
  copyPreset,
  backdrop,
  onBackdropChange,
  onOpenLightbox,
  onRename,
  onTrash,
  onRestore,
  onRequestPurge,
  onCopySuccess,
  onCopyError,
  onClose,
}: Omit<AssetInspectorBodyProps, "asset"> & { asset: MediaAssetDto }) {
  const [editing, setEditing] = useState(false)
  const [draftName, setDraftName] = useState(asset.displayName)
  const [savingName, setSavingName] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [naturalDims, setNaturalDims] = useState<{
    w: number
    h: number
  } | null>(null)

  const imgRef = useRef<HTMLImageElement | null>(null)
  const renameBtnRef = useRef<HTMLButtonElement | null>(null)
  const backdropRefs = useRef<Array<HTMLButtonElement | null>>([])
  const renameReqIdRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Sync draftName when server displayName changes while not editing
  useEffect(() => {
    if (!editing) {
      setDraftName(asset.displayName)
    }
  }, [asset.displayName, editing])

  const previewUrl = resolveMediaPreviewUrl(asset.publicUrl, "thumb", delivery)
  const previewIsOriginal = previewUrl === asset.publicUrl
  const serverDims =
    typeof asset.width === "number" &&
    asset.width > 0 &&
    typeof asset.height === "number" &&
    asset.height > 0
      ? { w: asset.width, h: asset.height }
      : null

  // Decouple image dimensions from displayName so renaming does NOT erase resolution.
  // Only trust DOM naturalWidth/naturalHeight when rendering the lossless original URL.
  useEffect(() => {
    if (serverDims || !previewIsOriginal) {
      setNaturalDims(null)
      return
    }
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalDims({ w: img.naturalWidth, h: img.naturalHeight })
    } else {
      setNaturalDims(null)
    }
  }, [asset.id, asset.publicUrl, previewIsOriginal, serverDims?.w, serverDims?.h])

  const displayDims = serverDims ?? (previewIsOriginal ? naturalDims : null)

  const isPurgeFailed = asset.status === "PURGE_FAILED"

  async function handleCopy(key: string, text: string, label: string) {
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopiedKey(key)
      onCopySuccess(label)
      setTimeout(() => {
        if (mountedRef.current) {
          setCopiedKey((curr) => (curr === key ? null : curr))
        }
      }, 1500)
    } else {
      onCopyError()
    }
  }

  function exitRenameAndFocus() {
    setEditing(false)
    setDraftName(asset.displayName)
    window.requestAnimationFrame(() => renameBtnRef.current?.focus())
  }

  async function handleSaveRename(event: FormEvent) {
    event.preventDefault()
    const trimmed = draftName.trim()
    if (!trimmed || trimmed === asset.displayName) {
      exitRenameAndFocus()
      return
    }
    const reqId = ++renameReqIdRef.current
    setSavingName(true)
    try {
      const ok = await onRename(asset, trimmed)
      if (!mountedRef.current || reqId !== renameReqIdRef.current) return
      if (ok) {
        setEditing(false)
        window.requestAnimationFrame(() => renameBtnRef.current?.focus())
      }
    } finally {
      if (mountedRef.current && reqId === renameReqIdRef.current) {
        setSavingName(false)
      }
    }
  }

  async function runAction(fn: () => Promise<void>) {
    setActionBusy(true)
    try {
      await fn()
    } finally {
      if (mountedRef.current) setActionBusy(false)
    }
  }

  function handleBackdropKeyDown(
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number
  ) {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault()
      const next = (idx + 1) % BACKDROP_OPTIONS.length
      onBackdropChange(BACKDROP_OPTIONS[next]!.key)
      backdropRefs.current[next]?.focus()
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault()
      const prev = (idx - 1 + BACKDROP_OPTIONS.length) % BACKDROP_OPTIONS.length
      onBackdropChange(BACKDROP_OPTIONS[prev]!.key)
      backdropRefs.current[prev]?.focus()
    }
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <span className="text-xs font-semibold tracking-wide text-muted uppercase">
          Inspector
        </span>
        <div className="flex items-center gap-1">
          {!isPurgeFailed ? (
            <button
              type="button"
              onClick={() => onOpenLightbox(asset)}
              title="灯箱检视"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border-strong bg-surface px-2 text-[11px] font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              <Maximize2 className="size-3" />
              放大
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭检视面板"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              <X className="size-4" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-4">
        {/* Preview stage with 4 independent transparency backdrops */}
        <div>
          <div
            className={`relative aspect-[4/3] w-full overflow-hidden rounded-xl border border-border-strong p-2.5 ${backdropClassName(backdrop)}`}
          >
            <img
              ref={imgRef}
              src={previewUrl}
              alt={asset.displayName}
              onLoad={(e) => {
                if (serverDims || !previewIsOriginal) return
                const img = e.currentTarget
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalDims({ w: img.naturalWidth, h: img.naturalHeight })
                }
              }}
              className="size-full object-contain"
            />
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="text-[11px] text-subtle">预览底板</span>
            <div
              className="flex items-center gap-1.5"
              role="radiogroup"
              aria-label="预览底板"
            >
              {BACKDROP_OPTIONS.map((opt, idx) => {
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
                    aria-label={`底板：${opt.label}`}
                    tabIndex={active ? 0 : -1}
                    title={opt.label}
                    onClick={() => onBackdropChange(opt.key)}
                    onKeyDown={(e) => handleBackdropKeyDown(e, idx)}
                    className={`size-5 rounded-full border transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-surface focus-visible:outline-none ${opt.swatchClass} ${
                      active
                        ? "border-accent ring-2 ring-accent ring-offset-1 ring-offset-surface"
                        : "border-border-strong opacity-80 hover:opacity-100"
                    }`}
                  />
                )
              })}
            </div>
          </div>
        </div>

        {/* Display name + inline editor */}
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-subtle">显示名称</span>
            {!isPurgeFailed && !editing ? (
              <button
                ref={renameBtnRef}
                type="button"
                onClick={() => {
                  setDraftName(asset.displayName)
                  setEditing(true)
                }}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <Pencil className="size-3" />
                重命名
              </button>
            ) : null}
          </div>

          {editing ? (
            <form
              onSubmit={(e) => void handleSaveRename(e)}
              className="mt-1.5 space-y-2"
            >
              <input
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault()
                    e.stopPropagation()
                    exitRenameAndFocus()
                  }
                }}
                autoFocus
                disabled={savingName}
                aria-label="编辑图片显示名称"
                className="w-full rounded-lg border border-accent bg-surface-subtle px-2.5 py-1.5 text-[13px] text-fg outline-none focus:ring-2 focus:ring-accent/30"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={savingName}
                  onClick={exitRenameAndFocus}
                  className="rounded-md border border-border-strong px-2.5 py-1 text-xs text-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingName || !draftName.trim()}
                  className="inline-flex items-center gap-1 rounded-md bg-primary-bg px-2.5 py-1 text-xs font-medium text-primary-fg hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                >
                  {savingName ? (
                    <LoaderCircle className="size-3 animate-spin" />
                  ) : null}
                  保存
                </button>
              </div>
            </form>
          ) : (
            <p className="mt-1 text-sm leading-snug font-semibold break-words text-fg">
              {asset.displayName}
            </p>
          )}
        </div>

        {isPurgeFailed ? (
          <div className="rounded-xl border border-danger/30 bg-danger-soft p-3 text-xs leading-relaxed text-danger">
            该资产处于「永久删除待重试」状态：R2 原图可能已移除，不支持恢复或重命名。
          </div>
        ) : null}

        {/* Quick share links */}
        {!isPurgeFailed ? (
          <div className="space-y-2">
            <span className="text-[11px] font-medium text-subtle">快捷引用</span>
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                onClick={() =>
                  void handleCopy("url", asset.publicUrl, "图片 URL")
                }
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface-subtle text-xs font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                {copiedKey === "url" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Copy className="size-3.5" />
                )}
                URL
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleCopy(
                    "md",
                    buildMarkdownSnippet(asset.displayName, asset.publicUrl),
                    "Markdown"
                  )
                }
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface-subtle text-xs font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                {copiedKey === "md" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Code2 className="size-3.5" />
                )}
                MD
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleCopy(
                    "html",
                    buildHtmlSnippet(asset.displayName, asset.publicUrl, {
                      width: displayDims?.w ?? asset.width,
                      height: displayDims?.h ?? asset.height,
                    }),
                    "HTML <img>"
                  )
                }
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface-subtle text-xs font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                {copiedKey === "html" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Code2 className="size-3.5" />
                )}
                HTML
              </button>
            </div>

            {copyPreset?.active === "custom" ? (
              <button
                type="button"
                onClick={() =>
                  void handleCopy(
                    "custom",
                    formatAssetByCopyPreset(
                      {
                        ...asset,
                        width: displayDims?.w ?? asset.width,
                        height: displayDims?.h ?? asset.height,
                      },
                      copyPreset
                    ),
                    "自定义模板"
                  )
                }
                className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft text-xs font-medium text-accent transition hover:border-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                {copiedKey === "custom" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Copy className="size-3.5" />
                )}
                按自定义模板复制
              </button>
            ) : null}

            <div className="flex items-center gap-1.5">
              <input
                readOnly
                value={asset.publicUrl}
                onFocus={(e) => e.currentTarget.select()}
                aria-label="公开直链地址"
                className="min-w-0 flex-1 rounded-lg border border-border bg-surface-subtle px-2.5 py-1.5 font-mono text-[11px] text-muted outline-none focus:border-accent focus:text-fg"
              />
              <a
                href={asset.publicUrl}
                target="_blank"
                rel="noreferrer"
                title="新标签页打开原图"
                aria-label="新标签页打开原图"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle text-muted transition hover:border-border-strong hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <ExternalLink className="size-3.5" />
              </a>
            </div>
          </div>
        ) : null}

        {/* Technical specs */}
        <div>
          <span className="text-[11px] font-medium text-subtle">技术参数</span>
          <dl className="mt-2 divide-y divide-border rounded-xl border border-border bg-surface-subtle/60 text-xs">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <dt className="text-muted">格式 / 体积</dt>
              <dd className="font-mono text-fg tabular-nums">
                {formatShortMime(asset.mimeType)} · {formatBytes(asset.sizeBytes)}
              </dd>
            </div>
            {displayDims ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <dt className="text-muted">原始分辨率</dt>
                <dd className="font-mono text-fg tabular-nums">
                  {displayDims.w} × {displayDims.h} px
                </dd>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <dt className="text-muted">状态 / 版本</dt>
              <dd className="font-mono text-fg tabular-nums">
                {asset.status} · v{asset.version}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <dt className="shrink-0 text-muted">原始文件名</dt>
              <dd
                className="truncate font-mono text-fg"
                title={asset.originalFilename}
              >
                {asset.originalFilename}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <dt className="shrink-0 text-muted">Object Key</dt>
              <dd className="truncate font-mono text-fg" title={asset.objectKey}>
                {asset.objectKey}
              </dd>
            </div>
            {asset.createdBy ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <dt className="shrink-0 text-muted">上传来源</dt>
                <dd className="truncate font-mono text-fg" title={asset.createdBy}>
                  {asset.createdBy}
                </dd>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <dt className="text-muted">上传时间</dt>
              <dd className="font-mono text-fg tabular-nums">
                {formatFullDateTime(asset.createdAt)}
              </dd>
            </div>
            {asset.trashedAt ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <dt className="text-muted">移入回收站</dt>
                <dd className="font-mono text-fg tabular-nums">
                  {formatFullDateTime(asset.trashedAt)}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      </div>

      {/* Footer lifecycle actions */}
      <div className="border-t border-border bg-surface-subtle/50 p-3.5">
        {mode === "library" ? (
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void runAction(() => onTrash(asset))}
            className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-danger/35 bg-danger-soft text-xs font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
          >
            {actionBusy ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            移入回收站
          </button>
        ) : (
          <div className="grid gap-2">
            {!isPurgeFailed ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void runAction(() => onRestore(asset))}
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-primary-bg text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
              >
                {actionBusy ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="size-3.5" />
                )}
                从回收站恢复
              </button>
            ) : null}
            {purgePolicy === "standalone" ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => onRequestPurge(asset)}
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft text-xs font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
              >
                <Trash2 className="size-3.5" />
                {isPurgeFailed ? "重试彻底删除" : "彻底删除 R2 原图"}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}

export function AssetInspectorBody(props: AssetInspectorBodyProps) {
  const { asset, onClose } = props
  if (!asset) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <span className="text-xs font-semibold tracking-wide text-muted uppercase">
            Inspector
          </span>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭检视面板"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              <X className="size-4" />
            </button>
          ) : null}
        </div>
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
          <div className="flex size-11 items-center justify-center rounded-xl border border-dashed border-border-strong bg-surface-subtle text-subtle">
            <Maximize2 className="size-4.5" />
          </div>
          <p className="mt-3.5 text-[13px] font-medium text-fg">未选择图片</p>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            单击光台中的任意图片即可在此检视技术参数、行内重命名或复制多格式链接。
          </p>
        </div>
      </div>
    )
  }

  // Key by asset.id so async rename state of asset A can never bleed into asset B
  return <AssetInspectorDetail key={asset.id} {...props} asset={asset} />
}

export function MobileInspectorDrawer(
  props: AssetInspectorBodyProps & {
    open: boolean
    onOpenChange: (open: boolean) => void
  }
) {
  const { open, onOpenChange, ...bodyProps } = props
  const isSmUp = useMediaQuery("(min-width: 40rem)")

  return (
    <Drawer.Root
      open={open}
      onOpenChange={onOpenChange}
      swipeDirection={isSmUp ? "right" : "down"}
    >
      <Drawer.Portal>
        <Drawer.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Drawer.Viewport className="fixed inset-0 z-50 flex items-end justify-center sm:items-stretch sm:justify-end">
          <Drawer.Popup className="studio-dialog flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-border-strong sm:h-full sm:max-h-none sm:w-96 sm:rounded-none sm:border-t-0 sm:border-l">
            <Drawer.Title className="sr-only">图片检视面板</Drawer.Title>
            <Drawer.Description className="sr-only">
              查看图片元数据、切换预览底板、复制链接或重命名
            </Drawer.Description>
            <AssetInspectorBody
              {...bodyProps}
              onClose={() => onOpenChange(false)}
            />
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  )
}

import { useEffect, useState, type FormEvent } from "react"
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
  backdropClassName,
  buildHtmlSnippet,
  buildMarkdownSnippet,
  copyToClipboard,
  formatBytes,
  formatFullDateTime,
  formatShortMime,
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

export function AssetInspectorBody({
  asset,
  mode,
  purgePolicy,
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
}: AssetInspectorBodyProps) {
  const [editing, setEditing] = useState(false)
  const [draftName, setDraftName] = useState("")
  const [savingName, setSavingName] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [naturalDims, setNaturalDims] = useState<{
    w: number
    h: number
  } | null>(null)

  useEffect(() => {
    setEditing(false)
    setDraftName(asset?.displayName ?? "")
    setNaturalDims(null)
  }, [asset?.id, asset?.displayName])

  if (!asset) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center">
        <div className="flex size-11 items-center justify-center rounded-xl border border-dashed border-border-strong bg-surface-subtle text-subtle">
          <Maximize2 className="size-4.5" />
        </div>
        <p className="mt-3.5 text-[13px] font-medium text-fg">未选择图片</p>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          单击光台中的任意图片即可在此检视技术参数、行内重命名或复制多格式链接。
        </p>
      </div>
    )
  }

  const isPurgeFailed = asset.status === "PURGE_FAILED"

  async function handleCopy(key: string, text: string, label: string) {
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopiedKey(key)
      onCopySuccess(label)
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1500)
    } else {
      onCopyError()
    }
  }

  async function handleSaveRename(event: FormEvent) {
    event.preventDefault()
    if (!asset) return
    const trimmed = draftName.trim()
    if (!trimmed || trimmed === asset.displayName) {
      setEditing(false)
      setDraftName(asset.displayName)
      return
    }
    setSavingName(true)
    try {
      const ok = await onRename(asset, trimmed)
      if (ok) setEditing(false)
    } finally {
      setSavingName(false)
    }
  }

  async function runAction(fn: () => Promise<void>) {
    setActionBusy(true)
    try {
      await fn()
    } finally {
      setActionBusy(false)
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
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border-strong bg-surface px-2 text-[11px] font-medium text-fg transition hover:border-accent hover:text-accent"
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
              className="inline-flex size-7 items-center justify-center rounded-md text-muted transition hover:bg-surface-subtle hover:text-fg"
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
              src={asset.publicUrl}
              alt={asset.displayName}
              onLoad={(e) => {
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
            <div className="flex items-center gap-1.5" role="radiogroup" aria-label="预览底板">
              {BACKDROP_OPTIONS.map((opt) => {
                const active = backdrop === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    title={opt.label}
                    onClick={() => onBackdropChange(opt.key)}
                    className={`size-5 rounded-full border transition ${opt.swatchClass} ${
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
                type="button"
                onClick={() => {
                  setDraftName(asset.displayName)
                  setEditing(true)
                }}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent-soft"
              >
                <Pencil className="size-3" />
                重命名
              </button>
            ) : null}
          </div>

          {editing ? (
            <form onSubmit={(e) => void handleSaveRename(e)} className="mt-1.5 space-y-2">
              <input
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setEditing(false)
                    setDraftName(asset.displayName)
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
                  onClick={() => {
                    setEditing(false)
                    setDraftName(asset.displayName)
                  }}
                  className="rounded-md border border-border-strong px-2.5 py-1 text-xs text-muted hover:text-fg"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingName || !draftName.trim()}
                  className="inline-flex items-center gap-1 rounded-md bg-primary-bg px-2.5 py-1 text-xs font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-50"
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

        {/* Status warning for PURGE_FAILED */}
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
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface-subtle text-xs font-medium text-fg transition hover:border-accent hover:text-accent"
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
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface-subtle text-xs font-medium text-fg transition hover:border-accent hover:text-accent"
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
                    buildHtmlSnippet(asset.displayName, asset.publicUrl),
                    "HTML <img>"
                  )
                }
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface-subtle text-xs font-medium text-fg transition hover:border-accent hover:text-accent"
              >
                {copiedKey === "html" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <Code2 className="size-3.5" />
                )}
                HTML
              </button>
            </div>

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
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle text-muted transition hover:border-border-strong hover:text-fg"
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
            {naturalDims ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <dt className="text-muted">原始分辨率</dt>
                <dd className="font-mono text-fg tabular-nums">
                  {naturalDims.w} × {naturalDims.h} px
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
            className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-danger/35 bg-danger-soft text-xs font-medium text-danger transition hover:bg-danger hover:text-white disabled:opacity-50"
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
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-primary-bg text-xs font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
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
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft text-xs font-medium text-danger transition hover:bg-danger hover:text-white disabled:opacity-50"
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

export function MobileInspectorDrawer(
  props: AssetInspectorBodyProps & {
    open: boolean
    onOpenChange: (open: boolean) => void
  }
) {
  const { open, onOpenChange, ...bodyProps } = props

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 xl:hidden" />
        <Drawer.Viewport className="fixed inset-0 z-50 flex items-end justify-center sm:items-stretch sm:justify-end xl:hidden">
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

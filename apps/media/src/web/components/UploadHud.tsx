import { useState } from "react"
import type { MediaAssetDto } from "@level-insouciant/media-client"
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ImagePlus,
  LoaderCircle,
  Lock,
  RotateCcw,
  Upload,
  X,
} from "lucide-react"

import { copyToClipboard, formatBytes } from "../utils"

export type UploadQueueItem = {
  id: string
  pool: string
  file: File
  previewUrl: string
  status: "pending" | "uploading" | "success" | "error"
  error?: string
  asset?: MediaAssetDto
  deduplicated?: boolean
  assetRemoved?: "trashed" | "unlinked"
}

export function GlobalDropOverlay({
  visible,
  targetPoolLabel,
}: {
  visible: boolean
  targetPoolLabel?: string
}) {
  if (!visible) return null

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-0 z-[65] flex items-center justify-center bg-canvas/75 p-6 backdrop-blur-md transition-opacity"
    >
      <div className="studio-glass-strong flex max-w-md flex-col items-center rounded-2xl border-2 border-dashed border-accent px-10 py-10 text-center">
        <div className="flex size-14 items-center justify-center rounded-2xl bg-accent-soft text-accent">
          <Upload className="size-6" />
        </div>
        <p className="mt-4 text-base font-semibold tracking-tight text-fg">
          {targetPoolLabel
            ? `松开即可直传至「${targetPoolLabel}」池`
            : "松开即可直传至 R2 光台"}
        </p>
        <p className="mt-1.5 text-xs text-muted">
          支持 JPG / PNG / WebP / GIF · 单张上限 50 MB · 多图自动并发队列
        </p>
      </div>
    </div>
  )
}

export function EmptyLightTableDropzone({
  onPickFiles,
  targetPoolLabel,
  readOnlyMessage,
}: {
  onPickFiles?: () => void
  targetPoolLabel?: string
  readOnlyMessage?: string
}) {
  return (
    <div className="flex min-h-[56vh] items-center justify-center p-6">
      <div className="relative flex w-full max-w-lg flex-col items-center rounded-2xl border border-dashed border-border-strong bg-surface/65 px-8 py-14 text-center">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-3 left-3 size-4 border-t-2 border-l-2 border-accent/60"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-3 right-3 size-4 border-t-2 border-r-2 border-accent/60"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-3 left-3 size-4 border-b-2 border-l-2 border-accent/60"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-3 bottom-3 size-4 border-r-2 border-b-2 border-accent/60"
        />

        <div
          className={`flex size-12 items-center justify-center rounded-2xl bg-surface-subtle ring-1 ring-border ${
            readOnlyMessage ? "text-warning" : "text-accent"
          }`}
        >
          {readOnlyMessage ? (
            <Lock className="size-5.5" />
          ) : (
            <ImagePlus className="size-5.5" />
          )}
        </div>

        <h2 className="mt-5 text-[17px] font-semibold tracking-tight text-fg">
          {targetPoolLabel ? `「${targetPoolLabel}」暂无图片` : "光台暂无图片"}
        </h2>

        {readOnlyMessage ? (
          <p className="mt-2 max-w-sm text-[13px] leading-relaxed text-muted">
            {readOnlyMessage}
          </p>
        ) : (
          <>
            <p className="mt-2 max-w-sm text-[13px] leading-relaxed text-muted">
              将图片直接拖拽至窗口任意位置、按{" "}
              <kbd className="rounded border border-border-strong bg-surface-subtle px-1.5 py-0.5 text-[11px] text-fg">
                Ctrl / ⌘ + V
              </kbd>{" "}
              粘贴，或点击下方按钮选择文件流式直传 R2。
            </p>

            {onPickFiles ? (
              <button
                type="button"
                onClick={onPickFiles}
                className="mt-6 inline-flex h-10 items-center gap-2 rounded-lg bg-primary-bg px-5 text-[13px] font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <Upload className="size-4" />
                {targetPoolLabel
                  ? `上传至「${targetPoolLabel}」`
                  : "选择图片上传"}
              </button>
            ) : null}

            <p className="mt-4 font-mono text-[11px] text-subtle">
              JPG · PNG · WebP · GIF · MAX 50 MB / FILE
            </p>
          </>
        )}
      </div>
    </div>
  )
}

export function UploadQueueHud({
  items,
  inspectorOffset = false,
  onRetry,
  onDismissItem,
  onClearFinished,
  onSelectAsset,
  onCopied,
  onCopyError,
}: {
  items: UploadQueueItem[]
  inspectorOffset?: boolean
  onRetry: (item: UploadQueueItem) => void
  onDismissItem: (id: string) => void
  onClearFinished: () => void
  onSelectAsset?: (asset: MediaAssetDto) => void
  onCopied: (label: string) => void
  onCopyError: () => void
}) {
  const [collapsed, setCollapsed] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  if (items.length === 0) return null

  const completed = items.filter((item) => item.status === "success").length
  const failed = items.filter((item) => item.status === "error").length
  const active = items.filter(
    (item) => item.status === "uploading" || item.status === "pending"
  ).length

  const summary =
    active > 0
      ? `正在上传 · 已完成 ${completed}/${items.length}`
      : failed > 0
        ? `上传结束 · ${completed} 成功 / ${failed} 失败`
        : `全部完成 · ${completed} 张图片`

  async function handleCopy(item: UploadQueueItem) {
    if (!item.asset) return
    const ok = await copyToClipboard(item.asset.publicUrl)
    if (ok) {
      setCopiedId(item.id)
      onCopied("图片 URL")
      setTimeout(
        () => setCopiedId((curr) => (curr === item.id ? null : curr)),
        1600
      )
    } else {
      onCopyError()
    }
  }

  return (
    <aside
      aria-label="上传队列"
      className={`studio-glass-strong fixed right-4 bottom-4 z-40 w-[min(calc(100vw-2rem),23rem)] overflow-hidden rounded-2xl border border-border-strong text-fg transition-[right] duration-200 ${
        inspectorOffset ? "xl:right-[21rem]" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        >
          {active > 0 ? (
            <LoaderCircle className="size-4 shrink-0 animate-spin text-accent" />
          ) : failed > 0 ? (
            <AlertCircle className="size-4 shrink-0 text-danger" />
          ) : (
            <Check className="size-4 shrink-0 text-success" />
          )}
          <span className="truncate text-xs font-medium text-fg tabular-nums">
            {summary}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {completed > 0 && active === 0 ? (
            <button
              type="button"
              onClick={onClearFinished}
              className="rounded-md px-2 py-1 text-[11px] font-medium text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              清空已完成
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            aria-label={collapsed ? "展开上传队列" : "收起上传队列"}
            className="rounded-md p-1 text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          >
            {collapsed ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </button>
        </div>
      </div>

      {!collapsed ? (
        <div className="max-h-72 divide-y divide-border overflow-y-auto border-t border-border">
          {items.map((item) => {
            const canDismiss =
              item.status === "success" || item.status === "error"
            return (
              <div
                key={item.id}
                className="flex items-center gap-2.5 px-3 py-2 text-xs"
              >
                <div className="size-9 shrink-0 overflow-hidden rounded-md border border-border bg-matte">
                  <img
                    src={item.previewUrl}
                    alt=""
                    className="size-full object-cover"
                  />
                </div>

                <div className="min-w-0 flex-1">
                  {item.asset &&
                  !item.assetRemoved &&
                  item.asset.status === "ACTIVE" &&
                  onSelectAsset ? (
                    <button
                      type="button"
                      onClick={() => onSelectAsset(item.asset!)}
                      className="block max-w-full truncate text-left font-medium text-fg hover:text-accent focus-visible:underline focus-visible:outline-none"
                      title={item.asset.displayName}
                    >
                      {item.asset.displayName}
                    </button>
                  ) : (
                    <p
                      className="truncate font-medium text-fg"
                      title={item.asset?.displayName ?? item.file.name}
                    >
                      {item.asset?.displayName ?? item.file.name}
                    </p>
                  )}
                  <p className="mt-0.5 truncate text-[11px] text-muted tabular-nums">
                    {item.pool} · {formatBytes(item.file.size)} ·{" "}
                    {item.status === "pending"
                      ? "排队等待"
                      : item.status === "uploading"
                        ? "直传 R2 中…"
                        : item.status === "success"
                          ? item.assetRemoved === "unlinked"
                            ? "已移除池引用"
                            : item.assetRemoved === "trashed"
                              ? "已移入回收站"
                              : item.deduplicated
                                ? "已秒传复用"
                                : "已完成"
                          : item.error || "上传失败"}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {item.status === "uploading" || item.status === "pending" ? (
                    <LoaderCircle className="size-3.5 animate-spin text-accent" />
                  ) : null}

                  {item.status === "success" &&
                  item.asset &&
                  item.assetRemoved !== "unlinked" ? (
                    <button
                      type="button"
                      onClick={() => void handleCopy(item)}
                      title="复制图片 URL"
                      aria-label={`复制 ${item.asset.displayName} 图片 URL`}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface px-2 py-1 text-[11px] font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      {copiedId === item.id ? (
                        <Check className="size-3 text-success" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                      URL
                    </button>
                  ) : null}

                  {item.status === "error" ? (
                    <button
                      type="button"
                      onClick={() => onRetry(item)}
                      title="重试上传"
                      className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-warning-soft px-2 py-1 text-[11px] font-medium text-warning transition hover:opacity-85 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <RotateCcw className="size-3" />
                      重试
                    </button>
                  ) : null}

                  {canDismiss ? (
                    <button
                      type="button"
                      onClick={() => onDismissItem(item.id)}
                      title="移除此记录"
                      aria-label="移除上传记录"
                      className="rounded-md p-1 text-subtle transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <X className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </aside>
  )
}

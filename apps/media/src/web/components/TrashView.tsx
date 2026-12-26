import type { MediaAssetDto, PurgePolicy } from "@level-insouciant/media-client"
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Info,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
} from "lucide-react"

import {
  formatBytes,
  formatRelativeDate,
  formatShortMime,
  resolveMediaPreviewUrl,
  type DeliveryConfig,
} from "../utils"

export function TrashView({
  items,
  selectedId,
  checkedIds,
  purgePolicy,
  delivery,
  activeQuery = "",
  onClearQuery,
  onSelect,
  onToggleCheck,
  onRestore,
  onRequestPurge,
}: {
  items: MediaAssetDto[]
  selectedId: string | null
  checkedIds?: ReadonlySet<string>
  purgePolicy: PurgePolicy
  delivery?: DeliveryConfig
  activeQuery?: string
  onClearQuery?: () => void
  onSelect: (asset: MediaAssetDto, options?: { openInspector?: boolean }) => void
  onToggleCheck?: (asset: MediaAssetDto, index: number, shiftKey: boolean) => void
  onRestore: (asset: MediaAssetDto) => void
  onRequestPurge: (asset: MediaAssetDto) => void
}) {
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-xl border border-border-strong bg-surface p-3.5 text-xs leading-relaxed text-muted">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-warning-soft text-warning">
          {purgePolicy === "protected" ? (
            <ShieldCheck className="size-4" />
          ) : (
            <Info className="size-4" />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium text-fg">
            {purgePolicy === "protected"
              ? "受博客保护模式（Protected Purge）"
              : "独立清理模式（Standalone Purge）"}
          </p>
          <p>
            已移入回收站（TRASHED）的图片仍保留在 R2 中、原有公开链接不受影响且可随时恢复；标记为「永久删除待重试」的资产可能已失去原图，不支持恢复或改名。
            {purgePolicy === "protected"
              ? " 若需彻底删除 R2 原图并同步清理博客文章引用，请前往博客后台媒体库执行。"
              : " 当前模式下可直接执行不可逆的彻底删除或重试清理。"}
          </p>
        </div>
      </div>

      {items.length === 0 ? (
        activeQuery ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-strong bg-surface/60 px-6 py-16 text-center">
            <Search className="size-6 text-subtle" />
            <p className="mt-3 text-sm font-medium text-fg">
              回收站中未找到匹配「{activeQuery}」的图片
            </p>
            {onClearQuery ? (
              <button
                type="button"
                onClick={onClearQuery}
                className="mt-3 rounded-lg border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                清除搜索条件
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-strong bg-surface/60 px-6 py-16 text-center">
            <div className="flex size-11 items-center justify-center rounded-xl bg-surface-subtle text-subtle">
              <Trash2 className="size-5" />
            </div>
            <p className="mt-3 text-sm font-medium text-fg">回收站为空</p>
            <p className="mt-1 text-xs text-muted">
              移入回收站的图片会在此保留，方便随时恢复或按策略彻底清理。
            </p>
          </div>
        )
      ) : (
        <div className="rounded-xl border border-border bg-surface">
          <div className="hidden grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] items-center gap-4 border-b border-border bg-surface-subtle px-4 py-2 text-[11px] font-medium text-muted lg:grid">
            <span>资产名称</span>
            <span className="w-28">状态</span>
            <span className="w-20">体积</span>
            <span className="w-24">移入时间</span>
            <span className="w-36 text-right">操作</span>
          </div>

          <div className="divide-y divide-border">
            {items.map((asset, index) => {
              const isPurgeFailed = asset.status === "PURGE_FAILED"
              const selected = asset.id === selectedId
              const checked = !isPurgeFailed && (checkedIds?.has(asset.id) ?? false)

              return (
                <div
                  key={asset.id}
                  className={`grid grid-cols-1 gap-3 px-4 py-3 transition lg:grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] lg:items-center lg:gap-4 ${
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
                        disabled={isPurgeFailed}
                        aria-checked={checked}
                        aria-label={`选择回收站图片 ${asset.displayName}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (!isPurgeFailed) {
                            onToggleCheck(asset, index, e.shiftKey)
                          }
                        }}
                        className={`inline-flex size-4.5 shrink-0 items-center justify-center rounded border transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-35 ${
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
                      onClick={() => onSelect(asset, { openInspector: true })}
                      aria-label={`检视回收站图片 ${asset.displayName}`}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                    <div
                      className={`size-11 shrink-0 overflow-hidden rounded-md border bg-matte p-0.5 ${
                        selected ? "border-accent" : "border-border"
                      }`}
                    >
                      {isPurgeFailed ? (
                        <div className="flex size-full items-center justify-center text-danger">
                          <AlertTriangle className="size-4" />
                        </div>
                      ) : (
                        <img
                          src={resolveMediaPreviewUrl(
                            asset.publicUrl,
                            "thumb",
                            delivery
                          )}
                          alt={asset.displayName}
                          loading="lazy"
                          className="size-full object-contain"
                        />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p
                        className="truncate text-[13px] font-medium text-fg"
                        title={asset.displayName}
                      >
                        {asset.displayName}
                      </p>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                        {formatShortMime(asset.mimeType)} · v{asset.version} ·{" "}
                        {asset.objectKey}
                      </p>
                    </div>
                    </button>
                  </div>

                  <div className="lg:w-28">
                    {isPurgeFailed ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-danger-soft px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-danger">
                        <AlertTriangle className="size-3" />
                        永久删除待重试
                      </span>
                    ) : (
                      <span className="inline-flex items-center rounded-full bg-warning-soft px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-warning">
                        已移入回收站
                      </span>
                    )}
                  </div>

                  <span className="hidden w-20 font-mono text-xs text-muted tabular-nums lg:inline">
                    {formatBytes(asset.sizeBytes)}
                  </span>

                  <span className="hidden w-24 text-xs text-muted tabular-nums lg:inline">
                    {formatRelativeDate(asset.trashedAt ?? asset.updatedAt)}
                  </span>

                  <div className="flex flex-wrap items-center gap-1.5 lg:w-36 lg:justify-end">
                    {!isPurgeFailed ? (
                      <>
                        <a
                          href={asset.publicUrl}
                          target="_blank"
                          rel="noreferrer"
                          title="原图外链仍可访问"
                          aria-label={`查看原图 ${asset.displayName}`}
                          className="inline-flex size-7 items-center justify-center rounded-md border border-border-strong bg-surface text-muted transition hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                          <ExternalLink className="size-3.5" />
                        </a>
                        <button
                          type="button"
                          onClick={() => onRestore(asset)}
                          className="inline-flex h-7 items-center gap-1 rounded-md bg-primary-bg px-2.5 text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                          <RotateCcw className="size-3" />
                          恢复
                        </button>
                      </>
                    ) : null}

                    {purgePolicy === "standalone" ? (
                      <button
                        type="button"
                        onClick={() => onRequestPurge(asset)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-danger/40 bg-danger-soft px-2.5 text-xs font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                      >
                        <Trash2 className="size-3" />
                        {isPurgeFailed ? "重试清理" : "彻底删除"}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

import { Dialog } from "@base-ui/react/dialog"
import type {
  MediaAssetDto,
  MediaStorageStats,
} from "@level-insouciant/media-client"
import { ArrowUpRight, HardDrive, RefreshCw, Trash2, X } from "lucide-react"

import {
  formatBytes,
  formatShortMime,
  resolveMediaPreviewUrl,
  type DeliveryConfig,
} from "../utils"

const FORMAT_BAR_COLORS: Record<string, string> = {
  "image/png": "bg-sky-500",
  "image/jpeg": "bg-amber-500",
  "image/webp": "bg-emerald-500",
  "image/gif": "bg-violet-500",
}

export function StorageOverviewDialog({
  open,
  onOpenChange,
  stats,
  loading,
  error,
  delivery,
  onRefresh,
  onOpenTrash,
  onSelectAsset,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  stats: MediaStorageStats | null
  loading: boolean
  error?: string | null
  delivery?: DeliveryConfig
  onRefresh: () => void
  onOpenTrash: () => void
  onSelectAsset: (asset: MediaAssetDto) => void
}) {
  const totalUsedBytes = stats ? stats.activeBytes + stats.trashedBytes : 0
  const quotaBytes = stats?.quotaBytes || 10 * 1024 * 1024 * 1024
  const usedPercent = Math.min(100, (totalUsedBytes / quotaBytes) * 100)

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <Dialog.Popup className="studio-dialog flex max-h-[86dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border-strong text-fg shadow-xl outline-none">
            <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
                  <HardDrive className="size-4" />
                </span>
                <div>
                  <Dialog.Title className="text-sm font-semibold text-fg">
                    R2 存储概览
                  </Dialog.Title>
                  <Dialog.Description className="text-xs text-muted">
                    对照 Cloudflare R2 免费 10 GB 存储额度与最大原图排行
                  </Dialog.Description>
                </div>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={loading}
                  aria-label="刷新存储统计"
                  className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                >
                  <RefreshCw
                    className={`size-3.5 ${loading ? "animate-spin" : ""}`}
                  />
                </button>
                <Dialog.Close
                  aria-label="关闭存储概览"
                  className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  <X className="size-4" />
                </Dialog.Close>
              </div>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-5">
              {!stats ? (
                loading ? (
                  <p className="py-12 text-center text-xs text-muted">
                    正在统计存储空间…
                  </p>
                ) : (
                  <div className="flex flex-col items-center justify-center py-12 text-center">
                    <p className="text-xs text-danger">
                      {error || "获取存储统计失败，请稍后重试"}
                    </p>
                    <button
                      type="button"
                      onClick={onRefresh}
                      className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-xs font-medium text-fg hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                      <RefreshCw className="size-3.5" />
                      重试加载
                    </button>
                  </div>
                )
              ) : (
                <>
                  {/* Summary cards */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="rounded-xl border border-border bg-surface-subtle/60 p-3.5">
                      <p className="text-[11px] text-subtle">有效图片</p>
                      <p className="mt-1 font-mono text-lg font-semibold text-fg tabular-nums">
                        {stats.activeCount} 张
                      </p>
                      <p className="mt-0.5 font-mono text-xs text-muted tabular-nums">
                        {formatBytes(stats.activeBytes)}
                      </p>
                    </div>

                    <div className="rounded-xl border border-border bg-surface-subtle/60 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11px] text-subtle">回收站待释放</p>
                        {stats.trashedCount > 0 ? (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenChange(false)
                              onOpenTrash()
                            }}
                            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-accent hover:underline"
                          >
                            <Trash2 className="size-3" />
                            查看
                          </button>
                        ) : null}
                      </div>
                      <p className="mt-1 font-mono text-lg font-semibold text-fg tabular-nums">
                        {stats.trashedCount} 张
                      </p>
                      <p className="mt-0.5 font-mono text-xs text-muted tabular-nums">
                        {formatBytes(stats.trashedBytes)}
                      </p>
                    </div>

                    <div className="rounded-xl border border-border bg-surface-subtle/60 p-3.5">
                      <p className="text-[11px] text-subtle">总占用 / 10 GB</p>
                      <p className="mt-1 font-mono text-lg font-semibold text-fg tabular-nums">
                        {usedPercent < 0.1 && totalUsedBytes > 0
                          ? "< 0.1%"
                          : `${usedPercent.toFixed(1)}%`}
                      </p>
                      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border">
                        <div
                          className="h-full rounded-full bg-accent transition-all"
                          style={{
                            width: `${Math.max(
                              totalUsedBytes > 0 ? 2 : 0,
                              usedPercent
                            )}%`,
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Per-format breakdown */}
                  <div>
                    <h3 className="text-xs font-semibold text-fg">
                      格式分布（有效图片）
                    </h3>
                    {stats.byFormat.length === 0 ? (
                      <p className="mt-2 text-xs text-muted">暂无有效图片</p>
                    ) : (
                      <div className="mt-2.5 space-y-2.5">
                        <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                          {stats.byFormat.map((entry) => {
                            const pct =
                              stats.activeBytes > 0
                                ? (entry.sizeBytes / stats.activeBytes) * 100
                                : 0
                            return (
                              <div
                                key={entry.mimeType}
                                style={{ width: `${Math.max(pct, 1)}%` }}
                                title={`${formatShortMime(entry.mimeType)}: ${formatBytes(entry.sizeBytes)}`}
                                className={
                                  FORMAT_BAR_COLORS[entry.mimeType] ??
                                  "bg-accent"
                                }
                              />
                            )
                          })}
                        </div>

                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                          {stats.byFormat.map((entry) => (
                            <div
                              key={entry.mimeType}
                              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-subtle/50 px-2.5 py-2 text-xs"
                            >
                              <span className="flex items-center gap-1.5 font-mono font-medium text-fg">
                                <span
                                  className={`size-2 rounded-full ${
                                    FORMAT_BAR_COLORS[entry.mimeType] ??
                                    "bg-accent"
                                  }`}
                                />
                                {formatShortMime(entry.mimeType)}
                              </span>
                              <span className="font-mono text-[11px] text-muted tabular-nums">
                                {entry.count} · {formatBytes(entry.sizeBytes)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Largest Top 10 */}
                  <div>
                    <h3 className="text-xs font-semibold text-fg">
                      体积最大 Top 10 原图
                    </h3>
                    {stats.largestAssets.length === 0 ? (
                      <p className="mt-2 text-xs text-muted">暂无记录</p>
                    ) : (
                      <div className="mt-2 divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
                        {stats.largestAssets.map((asset, idx) => (
                          <button
                            key={asset.id}
                            type="button"
                            onClick={() => {
                              onOpenChange(false)
                              onSelectAsset(asset)
                            }}
                            className="flex w-full items-center gap-3 px-3 py-2 text-left transition hover:bg-surface-subtle focus-visible:bg-surface-subtle focus-visible:outline-none"
                          >
                            <span className="w-5 shrink-0 font-mono text-[11px] text-subtle tabular-nums">
                              #{idx + 1}
                            </span>
                            <div className="size-9 shrink-0 overflow-hidden rounded-md border border-border bg-matte p-0.5">
                              <img
                                src={resolveMediaPreviewUrl(
                                  asset.publicUrl,
                                  "thumb",
                                  delivery
                                )}
                                alt=""
                                loading="lazy"
                                className="size-full object-contain"
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-medium text-fg">
                                {asset.displayName}
                              </p>
                              <p className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                                {formatShortMime(asset.mimeType)}
                                {asset.width && asset.height
                                  ? ` · ${asset.width}×${asset.height}`
                                  : ""}
                              </p>
                            </div>
                            <span className="shrink-0 font-mono text-xs font-medium text-fg tabular-nums">
                              {formatBytes(asset.sizeBytes)}
                            </span>
                            <ArrowUpRight className="size-3.5 shrink-0 text-subtle" />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

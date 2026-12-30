import type { MediaAssetDto, MediaPoolDto } from "@level-insouciant/media-client"
import {
  Check,
  ExternalLink,
  Info,
  Layers,
  Lock,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react"

import {
  formatBytes,
  formatRelativeDate,
  formatShortMime,
  getAssetSelectionKey,
  resolveMediaPreviewUrl,
  type DeliveryConfig,
} from "../utils"

export function TrashView({
  items,
  selectedKey,
  checkedKeys,
  gcEnabled,
  activePoolObj,
  delivery,
  activeQuery = "",
  onClearQuery,
  onSelect,
  onToggleCheck,
  onRestore,
  onRequestUnlink,
  onRequestEmptyPoolTrash,
  emptyingPoolTrash = false,
}: {
  items: MediaAssetDto[]
  selectedKey: string | null
  checkedKeys?: ReadonlySet<string>
  gcEnabled: boolean
  activePoolObj: MediaPoolDto | null
  delivery?: DeliveryConfig
  activeQuery?: string
  onClearQuery?: () => void
  onSelect: (asset: MediaAssetDto, options?: { openInspector?: boolean }) => void
  onToggleCheck?: (asset: MediaAssetDto, index: number, shiftKey: boolean) => void
  onRestore: (asset: MediaAssetDto) => void
  onRequestUnlink: (asset: MediaAssetDto) => void
  onRequestEmptyPoolTrash?: () => void
  emptyingPoolTrash?: boolean
}) {
  const isExternalPoolView = activePoolObj?.managedBy === "external"
  const canEmptyPoolTrash =
    Boolean(activePoolObj) &&
    !isExternalPoolView &&
    !activeQuery &&
    items.length > 0 &&
    Boolean(onRequestEmptyPoolTrash)

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-xl border border-border-strong bg-surface p-3.5 text-xs leading-relaxed text-muted">
        <span
          className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ${
            isExternalPoolView
              ? "bg-warning-soft text-warning"
              : "bg-accent-soft text-accent"
          }`}
        >
          {isExternalPoolView ? (
            <Lock className="size-4" />
          ) : (
            <Info className="size-4" />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium text-fg">
              {isExternalPoolView
                ? `外部托管池「${activePoolObj.displayName}」（只读回收站）`
                : "按池引用计数与服务端后台 GC"}
            </p>
            {canEmptyPoolTrash ? (
              <button
                type="button"
                disabled={emptyingPoolTrash}
                onClick={onRequestEmptyPoolTrash}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-danger/40 bg-danger-soft px-2.5 text-[11px] font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
              >
                <Trash2 className="size-3" />
                清空「{activePoolObj!.displayName}」回收站
              </button>
            ) : null}
          </div>
          <p>
            移入回收站仅变更当前资产池的引用状态，R2 原图与直链保持可用且可随时恢复。
            {isExternalPoolView
              ? " 该池由外部系统通过专属 Token 托管，请在对应系统内执行恢复或移除引用。"
              : gcEnabled
                ? " 在管理台可写池点击「移除引用」仅释放当前池的引用；当某张原图的全部资产池引用归零后，图床服务端后台 GC 将在宽限期后自动清理 R2 原图与 CDN 缓存。"
                : " 当前服务端后台 GC 处于关闭状态（GC_ENABLED=false）：移除最后一条引用后对象会等待开启 GC 后再执行物理回收。"}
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
              {activePoolObj
                ? `资产池「${activePoolObj.displayName}」当前没有已移入回收站的图片。`
                : "各资产池当前均没有已移入回收站的图片。"}
            </p>
          </div>
        )
      ) : (
        <div className="rounded-xl border border-border bg-surface">
          <div className="hidden grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] items-center gap-4 border-b border-border bg-surface-subtle px-4 py-2 text-[11px] font-medium text-muted lg:grid">
            <span>资产名称</span>
            <span className="w-32">所属池 / 引用</span>
            <span className="w-20">体积</span>
            <span className="w-24">移入时间</span>
            <span className="w-40 text-right">操作</span>
          </div>

          <div className="divide-y divide-border">
            {items.map((asset, index) => {
              const itemKey = getAssetSelectionKey(asset)
              const isExternal = asset.poolManagedBy === "external"
              const selected = itemKey === selectedKey
              const checked =
                !isExternal && (checkedKeys?.has(itemKey) ?? false)
              const refCount = asset.refCount ?? 1
              const poolLabel = asset.poolDisplayName ?? asset.pool ?? "default"

              return (
                <div
                  key={itemKey}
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
                        disabled={isExternal}
                        aria-checked={checked}
                        aria-label={`选择回收站图片 ${asset.displayName}`}
                        title={
                          isExternal
                            ? "外部托管池不支持管理台批量操作"
                            : "多选（按住 Shift 可连选）"
                        }
                        onClick={(e) => {
                          e.stopPropagation()
                          if (!isExternal) {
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

                  <div className="flex flex-wrap items-center gap-1.5 lg:w-32">
                    <span
                      className={`inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        isExternal
                          ? "bg-warning-soft text-warning"
                          : "bg-surface-subtle text-fg ring-1 ring-border"
                      }`}
                    >
                      {isExternal ? (
                        <Lock className="size-2.5 shrink-0" />
                      ) : null}
                      <span className="truncate">{poolLabel}</span>
                    </span>
                    {refCount > 1 ? (
                      <span
                        title={`该原图同时被 ${refCount} 个池引用`}
                        className="inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent"
                      >
                        <Layers className="size-2.5" />
                        {refCount}
                      </span>
                    ) : null}
                  </div>

                  <span className="hidden w-20 font-mono text-xs text-muted tabular-nums lg:inline">
                    {formatBytes(asset.sizeBytes)}
                  </span>

                  <span className="hidden w-24 text-xs text-muted tabular-nums lg:inline">
                    {formatRelativeDate(asset.trashedAt ?? asset.updatedAt)}
                  </span>

                  <div className="flex flex-wrap items-center gap-1.5 lg:w-40 lg:justify-end">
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

                    {isExternal ? (
                      <span className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-surface-subtle px-2 text-[11px] text-muted">
                        <Lock className="size-3" />
                        只读
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => onRestore(asset)}
                          className="inline-flex h-7 items-center gap-1 rounded-md bg-primary-bg px-2.5 text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                          <RotateCcw className="size-3" />
                          恢复
                        </button>
                        <button
                          type="button"
                          onClick={() => onRequestUnlink(asset)}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-danger/40 bg-danger-soft px-2.5 text-xs font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                          <Trash2 className="size-3" />
                          移除引用
                        </button>
                      </>
                    )}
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

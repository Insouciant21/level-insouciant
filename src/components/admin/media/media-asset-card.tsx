import { memo, useState } from "react"
import { Copy, FilePenLine, LoaderCircle, RotateCcw, Trash2 } from "lucide-react"

import {
  deleteMediaAsset,
  purgeMediaAsset,
  renameMediaAsset,
  restoreMediaAsset,
  retryMediaAssetDeletion,
} from "@/components/admin/media/media-api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { MediaAssetSummary } from "@/lib/media/assets"
import type { MediaBackendMode } from "@/lib/media/config"

type MediaAssetCardProps = {
  asset: MediaAssetSummary
  backend?: MediaBackendMode
  priority?: boolean
  onOpen: (asset: MediaAssetSummary) => void
  onChanged: (updatedAsset?: MediaAssetSummary) => void
  onDeleted: (assetId: string, options?: { cachePurged?: boolean | null }) => void
  onOperationError?: (message: string | null) => void
}

const MediaAssetCard = memo(function MediaAssetCard({
  asset,
  backend = "local",
  priority = false,
  onOpen,
  onChanged,
  onDeleted,
  onOperationError,
}: MediaAssetCardProps) {
  const [isRenaming, setIsRenaming] = useState(false)
  const [displayName, setDisplayName] = useState(asset.displayName)
  const [isBusy, setIsBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleRename() {
    if (!displayName.trim()) {
      setError("名称不能为空")
      return
    }

    setIsBusy(true)
    setError(null)

    try {
      const updated = await renameMediaAsset(asset.id, displayName)
      setIsRenaming(false)
      onChanged(updated)
    } catch (renameError) {
      setError(renameError instanceof Error ? renameError.message : "改名失败")
    } finally {
      setIsBusy(false)
    }
  }

  async function handleRestore() {
    setIsBusy(true)
    setError(null)
    try {
      const restored = await restoreMediaAsset(asset.id)
      onChanged(restored)
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : "恢复失败")
    } finally {
      setIsBusy(false)
    }
  }

  async function handleDelete(mode: "default" | "retry" | "purge" = "default") {
    const isRemote = backend === "remote"
    if (
      mode === "default" &&
      !window.confirm(
        isRemote
          ? "确定将该图片移入图床回收站吗？原图链接和文章引用仍会保留，可随时恢复。"
          : asset.linkedArticleCount > 0
            ? `该图片已关联 ${asset.linkedArticleCount} 篇文章，删除后会从文章正文和封面中移除引用。确定继续吗？`
            : "该图片尚未关联文章，确定从对象存储和媒体库中删除吗？"
      )
    ) {
      return
    }

    if (
      mode === "purge" &&
      !window.confirm(
        asset.linkedArticleCount > 0
          ? `确认彻底删除「${asset.displayName}」？该操作不可逆：将永久删除 R2 原图，确认删除后再清理 ${asset.linkedArticleCount} 篇关联文章的正文和封面引用（若已配置 Zone 凭据，将尝试清除 CDN 缓存）。`
          : `确认彻底删除「${asset.displayName}」？该操作不可逆，将永久删除 R2 原图（若已配置 Zone 凭据，将尝试清除 CDN 缓存）。`
      )
    ) {
      return
    }

    setIsBusy(true)
    setError(null)
    onOperationError?.(null)

    try {
      const result =
        mode === "retry"
          ? await retryMediaAssetDeletion(asset.id)
          : mode === "purge"
            ? await purgeMediaAsset(asset.id)
            : await deleteMediaAsset(asset.id)

      if (result.status === "DELETE_FAILED") {
        const message =
          result.affectedArticleCount > 0
            ? `远端彻底删除失败（已清理 ${result.affectedArticleCount} 篇关联文章引用），请排查后点击重试。`
            : "远端彻底删除失败，请排查后点击重试。"
        setError(message)
        onOperationError?.(message)
        onChanged()
      } else if (result.pendingReferenceCleanup) {
        const cacheHint =
          result.cachePurged === false
            ? "（CDN 缓存清除未成功，原图链接可能在边缘节点短期缓存）"
            : ""
        const message = `远端原图已删除，已清理 ${result.affectedArticleCount} 篇关联文章引用，仍有剩余引用待清理，请点击重试清理引用${cacheHint}。`
        setError(message)
        onOperationError?.(message)
        onChanged()
      } else if (result.status === "TRASHED") {
        onChanged()
      } else {
        onDeleted(asset.id, { cachePurged: result.cachePurged })
      }
    } catch (deleteError) {
      const message =
        deleteError instanceof Error ? deleteError.message : "删除失败"
      setError(message)
      onOperationError?.(message)
      if (mode === "purge" || mode === "retry") {
        onChanged()
      }
    } finally {
      setIsBusy(false)
    }
  }

  async function copyPublicUrl() {
    try {
      await navigator.clipboard.writeText(asset.publicUrl)
      setError("公开 URL 已复制")
    } catch {
      setError("复制失败，请手动复制详情中的 URL")
    }
  }

  return (
    <article className="admin-surface-muted overflow-hidden">
      <button
        type="button"
        className="group block w-full text-left"
        onClick={() => onOpen(asset)}
        aria-label={`查看媒体详情 ${asset.displayName}`}
      >
        <div className="aspect-[16/10] overflow-hidden bg-black/20">
          <img
            src={asset.thumbnailUrl ?? asset.publicUrl}
            alt={asset.displayName}
            loading={priority ? "eager" : "lazy"}
            decoding="async"
            className="size-full object-cover transition duration-300 group-hover:scale-[1.03]"
          />
        </div>
      </button>

      <div className="p-4">
        {isRenaming ? (
          <div className="flex gap-2">
            <Input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isBusy) {
                  event.preventDefault()
                  void handleRename()
                } else if (event.key === "Escape") {
                  setIsRenaming(false)
                  setDisplayName(asset.displayName)
                }
              }}
              aria-label={`媒体名称 ${asset.displayName}`}
              autoFocus
              className="admin-input h-9"
            />
            <Button
              type="button"
              size="sm"
              onClick={handleRename}
              disabled={isBusy}
            >
              保存
            </Button>
          </div>
        ) : (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-[#edf3e9]">
                {asset.displayName}
              </h2>
              <p className="mt-1 text-xs text-[#748073]">
                {asset.mimeType} · {formatSize(asset.sizeBytes)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {asset.status === "TRASHED" ? (
                <span className="admin-status-pill admin-status-muted">
                  回收站
                </span>
              ) : asset.status === "DELETE_FAILED" ? (
                <span className="admin-status-pill admin-status-muted">
                  删除待重试
                </span>
              ) : asset.status === "DELETED" && asset.linkedArticleCount > 0 ? (
                <span className="admin-status-pill admin-status-muted">
                  待清理引用
                </span>
              ) : null}
              <span className="admin-status-pill admin-status-live">
                {asset.provider.toUpperCase()}
              </span>
            </div>
          </div>
        )}

        <p className="mt-3 text-xs text-[#9aa79a]">
          {asset.linkedArticleCount > 0
            ? `已关联 ${asset.linkedArticleCount} 篇文章`
            : "未关联文章"}
        </p>

        {asset.status === "DELETE_FAILED" && backend === "remote" ? (
          <p className="mt-2 text-xs text-[var(--admin-warning)]">
            远端彻底删除未完成，关联文章引用暂未改动；如已修复权限或网络问题，请点击下方重试彻底删除。
          </p>
        ) : asset.status === "DELETED" &&
          asset.linkedArticleCount > 0 &&
          backend === "remote" ? (
          <p className="mt-2 text-xs text-[var(--admin-warning)]">
            远端原图已删除，但仍有 {asset.linkedArticleCount} 篇关联文章引用待清理；修复文章或冲突后请点击下方重试清理。
          </p>
        ) : null}

        {error ? (
          <p className="mt-2 text-xs text-[var(--admin-warning)]">{error}</p>
        ) : null}

        <div className="mt-4 flex flex-wrap gap-2">
          {!(
            backend === "remote" &&
            (asset.status === "DELETE_FAILED" ||
              (asset.status === "DELETED" && asset.linkedArticleCount > 0))
          ) ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  setIsRenaming((current) => {
                    if (!current) {
                      setDisplayName(asset.displayName)
                      setError(null)
                    }
                    return !current
                  })
                }
                disabled={isBusy}
              >
                <FilePenLine className="size-3.5" aria-hidden="true" />
                {isRenaming ? "取消" : "改名"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={copyPublicUrl}
              >
                <Copy className="size-3.5" aria-hidden="true" />
                复制 URL
              </Button>
            </>
          ) : null}
          {asset.status === "TRASHED" ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleRestore()}
                disabled={isBusy}
              >
                {isBusy ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                )}
                恢复
              </Button>
              {backend === "remote" ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => void handleDelete("purge")}
                  disabled={isBusy}
                >
                  {isBusy ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  )}
                  彻底删除
                </Button>
              ) : null}
            </>
          ) : asset.status === "DELETE_FAILED" ||
            (asset.status === "DELETED" && asset.linkedArticleCount > 0) ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleDelete("retry")}
              disabled={isBusy}
            >
              {isBusy ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : null}
              {asset.status === "DELETED"
                ? "重试清理引用"
                : backend === "remote"
                  ? "重试彻底删除"
                  : "重试删除"}
            </Button>
          ) : (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => void handleDelete("default")}
              disabled={isBusy || asset.status === "DELETING"}
            >
              {isBusy ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <Trash2 className="size-3.5" aria-hidden="true" />
              )}
              {backend === "remote" ? "移入回收站" : "删除"}
            </Button>
          )}
        </div>
      </div>
    </article>
  )
})

function formatSize(sizeBytes: number) {
  if (sizeBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`
  }

  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

export { MediaAssetCard }

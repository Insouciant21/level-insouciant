import { CheckSquare, Copy, LoaderCircle, RotateCcw, Trash2, X } from "lucide-react"

export function BatchActionBar({
  mode,
  selectedCount,
  selectablePageCount,
  copyPresetLabel,
  busy,
  allowBatchTrash = true,
  inspectorOffset = false,
  onSelectAllPage,
  onClearSelection,
  onBatchCopy,
  onBatchTrash,
  onBatchRestore,
  onBatchUnlink,
}: {
  mode: "library" | "trash"
  selectedCount: number
  selectablePageCount: number
  copyPresetLabel: string
  busy: boolean
  allowBatchTrash?: boolean
  inspectorOffset?: boolean
  onSelectAllPage: () => void
  onClearSelection: () => void
  onBatchCopy: () => void
  onBatchTrash: () => void
  onBatchRestore: () => void
  onBatchUnlink?: () => void
}) {
  if (selectedCount === 0) return null

  return (
    <div
      role="region"
      aria-label="批量操作栏"
      className={`pointer-events-none fixed right-4 bottom-5 left-4 z-30 flex justify-center transition-all ${
        inspectorOffset ? "xl:right-[21rem]" : ""
      }`}
    >
      <div className="studio-glass-strong pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-2xl border border-border-strong px-3.5 py-2 text-xs shadow-xl">
        <span className="font-medium text-fg tabular-nums">
          已选 <span className="font-mono text-accent">{selectedCount}</span> 张
        </span>

        {selectedCount < selectablePageCount ? (
          <button
            type="button"
            disabled={busy}
            onClick={onSelectAllPage}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
          >
            <CheckSquare className="size-3.5" />
            全选本页
          </button>
        ) : null}

        <span className="h-4 w-px bg-border-strong" />

        {mode === "library" ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onBatchCopy}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-primary-bg px-2.5 text-[11px] font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
            >
              <Copy className="size-3.5" />
              批量复制 ({copyPresetLabel})
            </button>
            {allowBatchTrash ? (
              <button
                type="button"
                disabled={busy}
                onClick={onBatchTrash}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-2.5 text-[11px] font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
              >
                {busy ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="size-3.5" />
                )}
                移入回收站
              </button>
            ) : null}
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onBatchRestore}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-primary-bg px-2.5 text-[11px] font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
            >
              {busy ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <RotateCcw className="size-3.5" />
              )}
              批量恢复
            </button>
            {onBatchUnlink ? (
              <button
                type="button"
                disabled={busy}
                onClick={onBatchUnlink}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-2.5 text-[11px] font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
              >
                {busy ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="size-3.5" />
                )}
                批量移除引用
              </button>
            ) : null}
          </>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={onClearSelection}
          aria-label="取消多选"
          title="取消多选 (Esc)"
          className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  )
}

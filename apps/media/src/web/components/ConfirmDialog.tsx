import { AlertDialog } from "@base-ui/react/alert-dialog"
import { AlertTriangle, LoaderCircle } from "lucide-react"

export type ConfirmDialogProps = {
  open: boolean
  title: string
  description: string
  detail?: string
  confirmLabel: string
  cancelLabel?: string
  tone?: "danger" | "default"
  busy?: boolean
  onConfirm: () => void | Promise<void>
  onOpenChange: (open: boolean) => void
}

export function ConfirmDialog({
  open,
  title,
  description,
  detail,
  confirmLabel,
  cancelLabel = "取消",
  tone = "danger",
  busy = false,
  onConfirm,
  onOpenChange,
}: ConfirmDialogProps) {
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <AlertDialog.Viewport className="fixed inset-0 z-[71] flex items-center justify-center p-4">
          <AlertDialog.Popup className="studio-dialog max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-border-strong p-5 text-fg transition-all duration-150 outline-none data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl ${
                  tone === "danger"
                    ? "bg-danger-soft text-danger"
                    : "bg-accent-soft text-accent"
                }`}
              >
                <AlertTriangle className="size-4.5" />
              </div>
              <div className="min-w-0 flex-1">
                <AlertDialog.Title className="text-[15px] font-semibold tracking-tight text-fg">
                  {title}
                </AlertDialog.Title>
                <AlertDialog.Description className="mt-1.5 text-[13px] leading-relaxed text-muted">
                  {description}
                </AlertDialog.Description>
                {detail ? (
                  <p className="mt-2.5 rounded-lg border border-border bg-surface-subtle px-3 py-2 font-mono text-xs break-all text-fg">
                    {detail}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <AlertDialog.Close
                disabled={busy}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-border-strong bg-surface px-3.5 text-[13px] font-medium text-fg transition hover:bg-surface-subtle focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              >
                {cancelLabel}
              </AlertDialog.Close>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onConfirm()}
                className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-lg px-4 text-[13px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
                  tone === "danger"
                    ? "bg-danger text-danger-fg hover:opacity-90"
                    : "bg-primary-bg text-primary-fg hover:bg-primary-hover"
                }`}
              >
                {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
                {confirmLabel}
              </button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Viewport>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}

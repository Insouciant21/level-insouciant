import { Toast } from "@base-ui/react/toast"
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react"

export type StudioToastTone = "info" | "success" | "error"

export type StudioToastData = {
  tone?: StudioToastTone
  actionLabel?: string
  onAction?: () => void
}

export const studioToastManager = Toast.createToastManager()

export function pushStudioToast(options: {
  title: string
  description?: string
  tone?: StudioToastTone
  timeout?: number
  actionLabel?: string
  onAction?: () => void
}) {
  return studioToastManager.add<StudioToastData>({
    title: options.title,
    description: options.description,
    timeout: options.timeout ?? (options.onAction ? 5200 : 2800),
    data: {
      tone: options.tone ?? "info",
      actionLabel: options.actionLabel,
      onAction: options.onAction,
    },
  })
}

function StudioToastList() {
  const { toasts, close } = Toast.useToastManager<StudioToastData>()

  return (
    <Toast.Portal>
      <Toast.Viewport className="pointer-events-none fixed top-4 right-4 z-[80] flex max-h-[70dvh] w-[min(calc(100vw-2rem),22rem)] flex-col gap-2 overflow-y-auto outline-none">
        {toasts.map((toast) => {
          const tone = toast.data?.tone ?? "info"
          return (
            <Toast.Root
              key={toast.id}
              toast={toast}
              className="studio-glass-strong pointer-events-auto flex items-start gap-2.5 rounded-xl border border-border-strong px-3.5 py-3 text-fg transition-all duration-200 data-[ending-style]:-translate-y-1 data-[ending-style]:opacity-0 data-[limited]:hidden data-[starting-style]:-translate-y-1 data-[starting-style]:opacity-0"
            >
              <span className="mt-0.5 shrink-0">
                {tone === "success" ? (
                  <CheckCircle2 className="size-4 text-success" />
                ) : tone === "error" ? (
                  <AlertCircle className="size-4 text-danger" />
                ) : (
                  <Info className="size-4 text-accent" />
                )}
              </span>

              <Toast.Content className="min-w-0 flex-1">
                {toast.title ? (
                  <Toast.Title className="text-[13px] leading-snug font-medium break-words text-fg">
                    {toast.title}
                  </Toast.Title>
                ) : null}
                {toast.description ? (
                  <Toast.Description className="mt-0.5 text-xs leading-relaxed break-words text-muted">
                    {toast.description}
                  </Toast.Description>
                ) : null}
                {toast.data?.actionLabel && toast.data?.onAction ? (
                  <button
                    type="button"
                    onClick={() => {
                      toast.data?.onAction?.()
                      close(toast.id)
                    }}
                    className="mt-2 inline-flex items-center rounded-md bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent transition hover:bg-accent hover:text-accent-fg"
                  >
                    {toast.data.actionLabel}
                  </button>
                ) : null}
              </Toast.Content>

              <Toast.Close
                aria-label="关闭通知"
                className="shrink-0 rounded-md p-1 text-subtle transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <X className="size-3.5" />
              </Toast.Close>
            </Toast.Root>
          )
        })}
      </Toast.Viewport>
    </Toast.Portal>
  )
}

export function StudioToastProvider({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <Toast.Provider toastManager={studioToastManager} limit={4}>
      {children}
      <StudioToastList />
    </Toast.Provider>
  )
}

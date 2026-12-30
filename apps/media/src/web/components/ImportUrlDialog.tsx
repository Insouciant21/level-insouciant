import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Dialog } from "@base-ui/react/dialog"
import type { MediaAssetDto, MediaPoolDto } from "@level-insouciant/media-client"
import { Link2, LoaderCircle, X } from "lucide-react"

import { importAdminImageUrl } from "../api"
import { formatMediaError } from "../utils"

export function ImportUrlDialog({
  open,
  pools,
  defaultPool,
  onOpenChange,
  onImported,
}: {
  open: boolean
  pools: MediaPoolDto[]
  defaultPool: string
  onOpenChange: (open: boolean) => void
  onImported: (result: { asset: MediaAssetDto; deduplicated: boolean }) => void
}) {
  const writablePools = useMemo(
    () => pools.filter((p) => p.managedBy === "admin"),
    [pools]
  )
  const [targetPool, setTargetPool] = useState(defaultPool)
  const [url, setUrl] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reqIdRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqIdRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (open) {
      const validDefault = writablePools.some((p) => p.name === defaultPool)
        ? defaultPool
        : (writablePools[0]?.name ?? "default")
      setTargetPool(validDefault)
    } else {
      reqIdRef.current += 1
      setUrl("")
      setDisplayName("")
      setError(null)
      setSubmitting(false)
    }
  }, [defaultPool, open, writablePools])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const trimmedUrl = url.trim()
    if (!trimmedUrl || submitting) return
    const reqId = ++reqIdRef.current
    setSubmitting(true)
    setError(null)
    try {
      const result = await importAdminImageUrl({
        pool: targetPool,
        url: trimmedUrl,
        displayName: displayName.trim() || undefined,
      })
      if (!mountedRef.current || reqId !== reqIdRef.current) return
      onOpenChange(false)
      onImported(result)
    } catch (err) {
      if (!mountedRef.current || reqId !== reqIdRef.current) return
      setError(formatMediaError(err, "转存失败"))
    } finally {
      if (mountedRef.current && reqId === reqIdRef.current) {
        setSubmitting(false)
      }
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <Dialog.Popup className="studio-dialog w-full max-w-md rounded-2xl border border-border-strong p-5 text-fg shadow-xl outline-none">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
                  <Link2 className="size-4" />
                </span>
                <div>
                  <Dialog.Title className="text-sm font-semibold text-fg">
                    外链 URL 一键转存至 R2
                  </Dialog.Title>
                  <Dialog.Description className="mt-0.5 text-xs text-muted">
                    自动校验图片格式与 SHA-256 去重，最大支持 20 MB
                  </Dialog.Description>
                </div>
              </div>
              <Dialog.Close
                aria-label="关闭外链转存弹窗"
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <X className="size-4" />
              </Dialog.Close>
            </div>

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="mt-4 space-y-3.5"
            >
              <div>
                <label
                  htmlFor="import-pool-select"
                  className="block text-xs font-medium text-fg"
                >
                  目标资产池
                </label>
                <select
                  id="import-pool-select"
                  disabled={submitting}
                  value={targetPool}
                  onChange={(e) => setTargetPool(e.target.value)}
                  className="mt-1.5 h-9 w-full rounded-lg border border-border-strong bg-surface-subtle px-3 text-xs text-fg outline-none focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-60"
                >
                  {writablePools.map((pool) => (
                    <option key={pool.name} value={pool.name}>
                      {pool.displayName} ({pool.name})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="import-url-input"
                  className="block text-xs font-medium text-fg"
                >
                  图片 URL <span className="text-danger">*</span>
                </label>
                <input
                  id="import-url-input"
                  type="url"
                  required
                  autoFocus
                  disabled={submitting}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com/path/to/image.png"
                  className="mt-1.5 h-9 w-full rounded-lg border border-border-strong bg-surface-subtle px-3 font-mono text-xs text-fg outline-none placeholder:text-subtle focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-60"
                />
              </div>

              <div>
                <label
                  htmlFor="import-name-input"
                  className="block text-xs font-medium text-fg"
                >
                  自定义显示名称{" "}
                  <span className="font-normal text-subtle">（可选）</span>
                </label>
                <input
                  id="import-name-input"
                  type="text"
                  maxLength={200}
                  disabled={submitting}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="留空则从 URL 自动提取文件名"
                  className="mt-1.5 h-9 w-full rounded-lg border border-border-strong bg-surface-subtle px-3 text-xs text-fg outline-none placeholder:text-subtle focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-60"
                />
              </div>

              {error ? (
                <div
                  role="alert"
                  className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-xs leading-relaxed text-danger"
                >
                  {error}
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => onOpenChange(false)}
                  className="h-8 rounded-lg border border-border-strong px-3 text-xs font-medium text-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting || !url.trim()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary-bg px-3.5 text-xs font-medium text-primary-fg hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                >
                  {submitting ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : null}
                  {submitting ? "转存中…" : "开始转存"}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

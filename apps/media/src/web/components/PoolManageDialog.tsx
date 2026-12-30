import { useEffect, useState, type FormEvent } from "react"
import { Dialog } from "@base-ui/react/dialog"
import {
  isValidPoolName,
  type MediaPoolDto,
  type MediaPoolManagedBy,
} from "@level-insouciant/media-client"
import { Layers, LoaderCircle, Lock, Trash2, X } from "lucide-react"

import { createPool, deletePool, updatePool } from "../api"
import { formatMediaError } from "../utils"

export function PoolManageDialog({
  open,
  mode,
  pool,
  activeTokenCount = 0,
  onOpenChange,
  onSaved,
  onDeleted,
}: {
  open: boolean
  mode: "create" | "edit"
  pool: MediaPoolDto | null
  activeTokenCount?: number
  onOpenChange: (open: boolean) => void
  onSaved: (saved: MediaPoolDto, isNew: boolean) => void
  onDeleted: (poolName: string) => void
}) {
  const [name, setName] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [managedBy, setManagedBy] = useState<MediaPoolManagedBy>("admin")
  const [submitting, setSubmitting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isDefaultPool = mode === "edit" && pool?.name === "default"
  const totalRefCount =
    mode === "edit" && pool
      ? (pool.activeCount ?? 0) + (pool.trashedCount ?? 0)
      : 0
  const cannotDeleteReason =
    totalRefCount > 0 && activeTokenCount > 0
      ? `当前仍有 ${totalRefCount} 条引用与 ${activeTokenCount} 个未吊销 Token，需先清空并吊销关联 Token。`
      : totalRefCount > 0
        ? `当前仍有 ${totalRefCount} 条引用（含回收站），需先清空后再删除。`
        : activeTokenCount > 0
          ? `当前仍有 ${activeTokenCount} 个未吊销 Token 绑定此池，需先吊销后再删除。`
          : null

  useEffect(() => {
    if (!open) {
      setError(null)
      setConfirmDelete(false)
      setSubmitting(false)
      setDeleting(false)
      return
    }
    if (mode === "edit" && pool) {
      setName(pool.name)
      setDisplayName(pool.displayName)
      setManagedBy(pool.managedBy)
    } else {
      setName("")
      setDisplayName("")
      setManagedBy("admin")
    }
    setError(null)
    setConfirmDelete(false)
  }, [mode, open, pool])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (submitting || deleting) return
    setError(null)

    const trimmedDisplay = displayName.trim()
    if (!trimmedDisplay) {
      setError("请填写资产池显示名称")
      return
    }

    if (mode === "create") {
      const normalizedName = name.trim().toLowerCase()
      if (
        !normalizedName ||
        normalizedName === "all" ||
        !isValidPoolName(normalizedName)
      ) {
        setError(
          "池标识需为 1~32 位小写字母、数字、下划线或连字符，且不能为保留字 all"
        )
        return
      }

      setSubmitting(true)
      try {
        const created = await createPool({
          name: normalizedName,
          displayName: trimmedDisplay,
          managedBy,
        })
        onOpenChange(false)
        onSaved(created, true)
      } catch (err) {
        setError(formatMediaError(err, "创建资产池失败"))
      } finally {
        setSubmitting(false)
      }
      return
    }

    if (!pool) return
    setSubmitting(true)
    try {
      const updated = await updatePool(pool.name, {
        displayName: trimmedDisplay,
        ...(isDefaultPool ? {} : { managedBy }),
      })
      onOpenChange(false)
      onSaved(updated, false)
    } catch (err) {
      setError(formatMediaError(err, "更新资产池失败"))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleDelete() {
    if (!pool || isDefaultPool || submitting || deleting) return
    setDeleting(true)
    setError(null)
    try {
      await deletePool(pool.name)
      onOpenChange(false)
      onDeleted(pool.name)
    } catch (err) {
      setError(formatMediaError(err, "删除资产池失败"))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!submitting && !deleting) onOpenChange(next)
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <Dialog.Popup className="studio-dialog w-full max-w-md rounded-2xl border border-border-strong p-5 text-fg shadow-xl outline-none">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
                  <Layers className="size-4" />
                </span>
                <div>
                  <Dialog.Title className="text-sm font-semibold text-fg">
                    {mode === "create"
                      ? "新建资产池"
                      : `管理资产池「${pool?.displayName ?? ""}」`}
                  </Dialog.Title>
                  <Dialog.Description className="mt-0.5 text-xs text-muted">
                    {mode === "create"
                      ? "不同池彼此隔离读写与删除权限，底层共享 R2 原图与引用计数。"
                      : `池标识：${pool?.name ?? ""}`}
                  </Dialog.Description>
                </div>
              </div>
              <Dialog.Close
                disabled={submitting || deleting}
                aria-label="关闭资产池弹窗"
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                <X className="size-4" />
              </Dialog.Close>
            </div>

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="mt-4 space-y-3.5"
            >
              {mode === "create" ? (
                <div>
                  <label
                    htmlFor="pool-name-input"
                    className="block text-xs font-medium text-fg"
                  >
                    池标识（Slug） <span className="text-danger">*</span>
                  </label>
                  <input
                    id="pool-name-input"
                    type="text"
                    required
                    autoFocus
                    maxLength={32}
                    disabled={submitting}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：wiki / docs / notes"
                    className="mt-1.5 h-9 w-full rounded-lg border border-border-strong bg-surface-subtle px-3 font-mono text-xs text-fg outline-none placeholder:text-subtle focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-60"
                  />
                  <p className="mt-1 text-[11px] text-subtle">
                    创建后不可修改；仅支持小写字母、数字、下划线或连字符。
                  </p>
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="pool-display-name-input"
                  className="block text-xs font-medium text-fg"
                >
                  显示名称 <span className="text-danger">*</span>
                </label>
                <input
                  id="pool-display-name-input"
                  type="text"
                  required
                  autoFocus={mode === "edit"}
                  maxLength={40}
                  disabled={submitting || deleting}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="例如：知识库图床"
                  className="mt-1.5 h-9 w-full rounded-lg border border-border-strong bg-surface-subtle px-3 text-xs text-fg outline-none placeholder:text-subtle focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-60"
                />
              </div>

              <fieldset disabled={submitting || deleting || isDefaultPool}>
                <legend className="text-xs font-medium text-fg">
                  管理模式
                </legend>
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  {(
                    [
                      {
                        value: "admin",
                        title: "管理台可读写",
                        desc: "可在图床网页直接上传、改名、回收站与移除引用",
                      },
                      {
                        value: "external",
                        title: "外部系统托管（只读）",
                        desc: "仅由绑定该池的外部 Token 变更，防止管理台误删",
                      },
                    ] as const
                  ).map((opt) => {
                    const active = managedBy === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={submitting || deleting || isDefaultPool}
                        onClick={() => setManagedBy(opt.value)}
                        className={`rounded-xl border p-2.5 text-left transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
                          active
                            ? "border-accent bg-accent-soft"
                            : "border-border bg-surface-subtle/60 hover:border-border-strong"
                        }`}
                      >
                        <p className="flex items-center gap-1 text-xs font-semibold text-fg">
                          {opt.value === "external" ? (
                            <Lock className="size-3 text-warning" />
                          ) : null}
                          {opt.title}
                        </p>
                        <p className="mt-1 text-[11px] leading-relaxed text-muted">
                          {opt.desc}
                        </p>
                      </button>
                    )
                  })}
                </div>
                {isDefaultPool ? (
                  <p className="mt-1 text-[11px] text-subtle">
                    内置 default 池始终保持管理台可读写，不可改为外部托管或删除。
                  </p>
                ) : null}
              </fieldset>

              {error ? (
                <div
                  role="alert"
                  className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-xs leading-relaxed text-danger"
                >
                  {error}
                </div>
              ) : null}

              {mode === "edit" && pool && !isDefaultPool ? (
                <div className="rounded-xl border border-border bg-surface-subtle/60 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-fg">删除资产池</p>
                      <p className="mt-0.5 text-[11px] text-muted">
                        {cannotDeleteReason ??
                          "该资产池当前无引用且无未吊销 Token，可以安全删除。"}
                      </p>
                    </div>
                    {!confirmDelete ? (
                      <button
                        type="button"
                        disabled={
                          submitting || deleting || Boolean(cannotDeleteReason)
                        }
                        onClick={() => setConfirmDelete(true)}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-danger/40 bg-danger-soft px-2.5 text-xs font-medium text-danger transition hover:bg-danger hover:text-danger-fg disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <Trash2 className="size-3" />
                        删除
                      </button>
                    ) : (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={deleting}
                          onClick={() => setConfirmDelete(false)}
                          className="h-7 rounded-md border border-border-strong bg-surface px-2 text-[11px] text-muted hover:text-fg"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={deleting}
                          onClick={() => void handleDelete()}
                          className="inline-flex h-7 items-center gap-1 rounded-md bg-danger px-2.5 text-[11px] font-medium text-danger-fg hover:opacity-90 disabled:opacity-50"
                        >
                          {deleting ? (
                            <LoaderCircle className="size-3 animate-spin" />
                          ) : null}
                          确认删除
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={submitting || deleting}
                  onClick={() => onOpenChange(false)}
                  className="h-8 rounded-lg border border-border-strong px-3 text-xs font-medium text-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting || deleting}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary-bg px-3.5 text-xs font-medium text-primary-fg hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                >
                  {submitting ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : null}
                  {mode === "create" ? "创建资产池" : "保存修改"}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

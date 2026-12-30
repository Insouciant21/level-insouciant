import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Drawer } from "@base-ui/react/drawer"
import {
  MEDIA_SCOPES,
  MEDIA_TOKEN_PRESETS,
  type MediaScope,
  type MediaTokenDto,
  type PurgePolicy,
} from "@level-insouciant/media-client"
import {
  Check,
  Clock,
  Copy,
  KeyRound,
  LoaderCircle,
  Plus,
  ShieldAlert,
  ShieldOff,
  X,
} from "lucide-react"

import { createToken, fetchTokens, revokeToken } from "../api"
import {
  copyToClipboard,
  formatFullDateTime,
  formatMediaError,
  formatRelativeDate,
  useMediaQuery,
} from "../utils"
import { ConfirmDialog } from "./ConfirmDialog"
import { pushStudioToast } from "./StudioToast"

type TokenStatusFilter = "all" | "active" | "inactive"

type PresetId = "picgo" | "agent" | "blog"

function getTokenStatus(
  tok: MediaTokenDto,
  nowMs: number
): "revoked" | "expired" | "active" {
  if (tok.revokedAt) return "revoked"
  if (tok.expiresAt && new Date(tok.expiresAt).getTime() <= nowMs) {
    return "expired"
  }
  return "active"
}

const SCOPE_LABELS: Record<MediaScope, string> = {
  "assets:read": "读取资产列表与详情",
  "assets:upload": "上传图片资产",
  "assets:rename": "重命名图片资产",
  "assets:trash": "移入回收站",
  "assets:restore": "从回收站恢复",
  "assets:delete": "移除所属池引用",
  "changes:read": "读取增量变更流",
  "uploads:delegate": "签发直传会话",
}

export function TokenPanel({ purgePolicy }: { purgePolicy: PurgePolicy }) {
  const isSmUp = useMediaQuery("(min-width: 40rem)")

  const [tokens, setTokens] = useState<MediaTokenDto[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [filter, setFilter] = useState<TokenStatusFilter>("all")
  const [nowMs, setNowMs] = useState(() => Date.now())

  const [createOpen, setCreateOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const hasFullListRef = useRef(false)
  const reloadReqIdRef = useRef(0)
  const secretCodeRef = useRef<HTMLElement | null>(null)

  const [name, setName] = useState("")
  const [activePreset, setActivePreset] = useState<PresetId | "custom">("picgo")
  const [scopes, setScopes] = useState<MediaScope[]>([
    ...MEDIA_TOKEN_PRESETS.picgo,
  ])
  const [expiresInDays, setExpiresInDays] = useState<string>("90")
  const [formError, setFormError] = useState<string | null>(null)

  const [createdSecret, setCreatedSecret] = useState<{
    name: string
    secret: string
  } | null>(null)
  const [copiedSecret, setCopiedSecret] = useState(false)

  const [revokeTarget, setRevokeTarget] = useState<MediaTokenDto | null>(null)
  const [revoking, setRevoking] = useState(false)

  const allowPurgeScope = purgePolicy === "standalone"
  const availableScopes = useMemo(
    () =>
      allowPurgeScope
        ? [...MEDIA_SCOPES]
        : MEDIA_SCOPES.filter((scope) => scope !== "assets:delete"),
    [allowPurgeScope]
  )

  const resetCreateForm = useCallback(() => {
    setName("")
    setActivePreset("picgo")
    setScopes(
      MEDIA_TOKEN_PRESETS.picgo.filter(
        (scope) => allowPurgeScope || scope !== "assets:delete"
      )
    )
    setExpiresInDays("90")
    setFormError(null)
  }, [allowPurgeScope])

  const reload = useCallback(async (options?: { silent?: boolean }) => {
    const reqId = ++reloadReqIdRef.current
    if (!options?.silent) {
      setLoading(true)
    }
    setLoadError(null)
    setSyncError(null)
    try {
      const next = await fetchTokens()
      if (reqId !== reloadReqIdRef.current) return
      hasFullListRef.current = true
      setTokens(next)
      setNowMs(Date.now())
    } catch (err) {
      if (reqId !== reloadReqIdRef.current) return
      const msg = formatMediaError(err, "加载 Token 列表失败")
      if (options?.silent) {
        setSyncError(
          hasFullListRef.current
            ? `刷新 Token 列表失败：${msg}`
            : `未能加载已有 Token 列表（当前仅显示刚签发的新凭证）：${msg}`
        )
      } else {
        setLoadError(msg)
      }
    } finally {
      if (reqId === reloadReqIdRef.current) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  // Keep expiration status synchronized across counts, filters, and rows
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now())
      }
    }
    document.addEventListener("visibilitychange", onVisibility)

    let soonestDelay: number | null = null
    for (const tok of tokens) {
      if (tok.revokedAt || !tok.expiresAt) continue
      const diff = new Date(tok.expiresAt).getTime() - nowMs
      if (diff > 0 && (soonestDelay === null || diff < soonestDelay)) {
        soonestDelay = diff
      }
    }

    let timer: number | undefined
    if (soonestDelay !== null) {
      // Cap timer delay to avoid 32-bit setTimeout overflow
      const capped = Math.min(soonestDelay + 500, 2_147_483_000)
      timer = window.setTimeout(() => setNowMs(Date.now()), capped)
    }

    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [nowMs, tokens])

  const counts = useMemo(() => {
    let active = 0
    let expired = 0
    let revoked = 0
    for (const tok of tokens) {
      const st = getTokenStatus(tok, nowMs)
      if (st === "active") active += 1
      else if (st === "expired") expired += 1
      else revoked += 1
    }
    return { total: tokens.length, active, expired, revoked }
  }, [nowMs, tokens])

  const filteredTokens = useMemo(() => {
    return tokens.filter((tok) => {
      const st = getTokenStatus(tok, nowMs)
      if (filter === "active") return st === "active"
      if (filter === "inactive") return st !== "active"
      return true
    })
  }, [filter, nowMs, tokens])

  function applyPreset(preset: PresetId) {
    const presetScopes = MEDIA_TOKEN_PRESETS[preset].filter(
      (scope) => allowPurgeScope || scope !== "assets:delete"
    )
    setActivePreset(preset)
    setScopes([...presetScopes])
  }

  function toggleScope(scope: MediaScope) {
    if (!allowPurgeScope && scope === "assets:delete") return
    setActivePreset("custom")
    setScopes((curr) =>
      curr.includes(scope)
        ? curr.filter((item) => item !== scope)
        : [...curr, scope]
    )
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current) return

    setFormError(null)
    const filteredScopes = allowPurgeScope
      ? scopes
      : scopes.filter((scope) => scope !== "assets:delete")

    if (!name.trim() || filteredScopes.length === 0) {
      setFormError("请填写 Token 名称并至少勾选一个权限")
      return
    }

    submittingRef.current = true
    setSubmitting(true)
    try {
      const days =
        expiresInDays === "never" ? null : Number.parseInt(expiresInDays, 10)
      const res = await createToken({
        name: name.trim(),
        scopes: filteredScopes,
        expiresInDays: days,
      })
      // Invalidate any slower in-flight initial GET so it cannot overwrite the newly created token
      reloadReqIdRef.current += 1
      setLoading(false)
      setLoadError(null)
      setCreatedSecret({ name: res.token.name, secret: res.secret })
      setCopiedSecret(false)
      setNowMs(Date.now())
      setTokens((curr) => [
        res.token,
        ...curr.filter((item) => item.id !== res.token.id),
      ])
      resetCreateForm()
      setCreateOpen(false)
      pushStudioToast({
        title: `已签发 Token「${res.token.name}」`,
        description: "密钥仅展示一次，请尽快复制保存。",
        tone: "success",
      })
      // Authoritatively refresh full token list so existing tokens aren't missing if initial GET was superseded
      void reload({ silent: true })
    } catch (err) {
      setFormError(formatMediaError(err, "创建 Token 失败"))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  async function handleConfirmRevoke() {
    if (!revokeTarget) return
    setRevoking(true)
    try {
      await revokeToken(revokeTarget.id)
      const revokedName = revokeTarget.name
      setRevokeTarget(null)
      pushStudioToast({
        title: `已吊销 Token「${revokedName}」`,
        tone: "info",
      })
      await reload()
    } catch (err) {
      pushStudioToast({
        title: "吊销失败",
        description: formatMediaError(err),
        tone: "error",
      })
    } finally {
      setRevoking(false)
    }
  }

  async function handleCopySecret() {
    if (!createdSecret) return
    const ok = await copyToClipboard(createdSecret.secret)
    if (ok) {
      setCopiedSecret(true)
      pushStudioToast({ title: "已复制 API Token 密钥", tone: "success" })
      setTimeout(() => setCopiedSecret(false), 1800)
    } else {
      if (secretCodeRef.current) {
        const range = document.createRange()
        range.selectNodeContents(secretCodeRef.current)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
      }
      pushStudioToast({
        title: "剪贴板写入失败",
        description: "已自动选中明文密钥，请按 Ctrl/⌘+C 手动复制后再关闭卡片。",
        tone: "error",
        timeout: 5000,
      })
    }
  }

  return (
    <div className="space-y-5">
      {/* Header summary + primary action */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {(
            [
              ["all", `全部 (${counts.total})`],
              ["active", `有效 (${counts.active})`],
              ["inactive", `已失效 (${counts.expired + counts.revoked})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`rounded-lg px-3 py-1.5 font-medium transition tabular-nums focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                filter === key
                  ? "bg-primary-bg text-primary-fg"
                  : "border border-border bg-surface text-muted hover:text-fg"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => {
            resetCreateForm()
            setCreateOpen(true)
          }}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary-bg px-3.5 text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        >
          <Plus className="size-3.5" />
          签发新 Token
        </button>
      </div>

      {/* One-time secret reveal card */}
      {createdSecret ? (
        <div className="rounded-xl border border-accent/40 bg-accent-soft p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <KeyRound className="mt-0.5 size-4 shrink-0 text-accent" />
              <div>
                <p className="text-[13px] font-semibold text-fg">
                  新签发密钥：{createdSecret.name}
                </p>
                <p className="mt-0.5 text-xs text-muted">
                  服务端仅保存 SHA-256 摘要，关闭此卡片后无法再次查看明文密钥。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCreatedSecret(null)}
              aria-label="关闭密钥提示"
              className="rounded-md p-1 text-muted transition hover:bg-surface hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              <X className="size-4" />
            </button>
          </div>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <code
              ref={secretCodeRef}
              className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border-strong bg-surface px-3 py-2 font-mono text-xs text-fg select-all"
            >
              {createdSecret.secret}
            </code>
            <button
              type="button"
              onClick={() => void handleCopySecret()}
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3.5 text-xs font-medium text-accent-fg transition hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              {copiedSecret ? (
                <Check className="size-3.5" />
              ) : (
                <Copy className="size-3.5" />
              )}
              {copiedSecret ? "已复制" : "复制密钥"}
            </button>
          </div>
        </div>
      ) : null}

      {/* Non-blocking sync warning if post-create full list refresh fails */}
      {syncError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning-soft px-4 py-3 text-xs text-warning">
          <span>{syncError}</span>
          <button
            type="button"
            onClick={() => void reload({ silent: true })}
            className="shrink-0 rounded-md border border-warning/50 bg-surface px-2.5 py-1 font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          >
            重新同步列表
          </button>
        </div>
      ) : null}

      {/* Issued tokens table */}
      {loading ? (
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between gap-4 p-4">
              <div className="space-y-2">
                <div className="h-3.5 w-36 animate-pulse rounded bg-matte" />
                <div className="h-2.5 w-56 animate-pulse rounded bg-surface-subtle" />
              </div>
              <div className="h-7 w-16 animate-pulse rounded-md bg-matte" />
            </div>
          ))}
        </div>
      ) : loadError ? (
        <div className="rounded-xl border border-danger/30 bg-danger-soft p-6 text-center text-xs text-danger">
          <p>{loadError}</p>
          <button
            type="button"
            onClick={() => void reload()}
            className="mt-3 rounded-lg border border-danger/40 px-3 py-1.5 font-medium hover:bg-danger hover:text-danger-fg"
          >
            重试加载
          </button>
        </div>
      ) : filteredTokens.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-strong bg-surface/60 px-6 py-14 text-center">
          <div className="flex size-11 items-center justify-center rounded-xl bg-surface-subtle text-subtle">
            <KeyRound className="size-5" />
          </div>
          <p className="mt-3 text-sm font-medium text-fg">
            {tokens.length === 0 ? "尚未签发 API Token" : "当前筛选下无匹配记录"}
          </p>
          <p className="mt-1 text-xs text-muted">
            可为 PicGo、Typora CLI、AI Agent (MCP) 或博客服务端签发最小权限凭证。
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-surface">
          <div className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_8rem_8.5rem_5.5rem] items-center gap-3 border-b border-border bg-surface-subtle px-4 py-2 text-[11px] font-medium text-muted lg:grid">
            <span>名称与前缀</span>
            <span>授权范围</span>
            <span>最近使用</span>
            <span>有效期</span>
            <span className="text-right">操作</span>
          </div>

          <div className="divide-y divide-border">
            {filteredTokens.map((tok) => {
              const status = getTokenStatus(tok, nowMs)
              return (
                <div
                  key={tok.id}
                  className="grid grid-cols-1 gap-3 px-4 py-3.5 text-xs lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_8rem_8.5rem_5.5rem] lg:items-center"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[13px] font-semibold text-fg">
                        {tok.name}
                      </span>
                      <code className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-muted ring-1 ring-border">
                        {tok.prefix}…
                      </code>
                      {status === "active" ? (
                        <span className="inline-flex items-center rounded-full bg-success-soft px-2 py-0.5 text-[10px] font-medium text-success">
                          有效
                        </span>
                      ) : status === "expired" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-[10px] font-medium text-warning">
                          <Clock className="size-2.5" />
                          已过期
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full bg-danger-soft px-2 py-0.5 text-[10px] font-medium text-danger">
                          已吊销
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-subtle tabular-nums">
                      创建于 {formatFullDateTime(tok.createdAt)}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-1">
                    {tok.scopes.map((scope) => (
                      <span
                        key={scope}
                        className="rounded-md bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-muted ring-1 ring-border"
                      >
                        {scope}
                      </span>
                    ))}
                  </div>

                  <span className="text-muted tabular-nums">
                    {tok.lastUsedAt ? formatRelativeDate(tok.lastUsedAt) : "尚未使用"}
                  </span>

                  <span className="text-muted tabular-nums">
                    {tok.expiresAt
                      ? new Date(tok.expiresAt).toLocaleDateString("zh-CN")
                      : "永不过期"}
                  </span>

                  <div className="flex lg:justify-end">
                    {status !== "revoked" ? (
                      <button
                        type="button"
                        onClick={() => setRevokeTarget(tok)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-danger/35 bg-danger-soft px-2.5 text-xs font-medium text-danger transition hover:bg-danger hover:text-danger-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                      >
                        <ShieldOff className="size-3" />
                        吊销
                      </button>
                    ) : (
                      <span className="text-[11px] text-subtle">—</span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Create Token Drawer */}
      <Drawer.Root
        open={createOpen}
        swipeDirection={isSmUp ? "right" : "down"}
        onOpenChange={(next) => {
          if (!submitting) {
            setCreateOpen(next)
            if (!next) resetCreateForm()
          }
        }}
      >
        <Drawer.Portal>
          <Drawer.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
          <Drawer.Viewport className="fixed inset-0 z-50 flex items-end justify-center sm:items-stretch sm:justify-end">
            <Drawer.Popup className="studio-dialog flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-border-strong sm:h-full sm:max-h-none sm:w-[27rem] sm:rounded-none sm:border-t-0 sm:border-l">
              <div className="flex items-center justify-between border-b border-border px-5 py-4">
                <div>
                  <Drawer.Title className="text-[15px] font-semibold text-fg">
                    签发 API Token
                  </Drawer.Title>
                  <Drawer.Description className="mt-0.5 text-xs text-muted">
                    按最小权限原则选择预设或细粒度权限范围
                  </Drawer.Description>
                </div>
                <Drawer.Close
                  disabled={submitting}
                  aria-label="关闭签发抽屉"
                  className="inline-flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  <X className="size-4" />
                </Drawer.Close>
              </div>

              <form
                onSubmit={(e) => void handleCreate(e)}
                className="flex flex-1 flex-col overflow-hidden"
              >
                <div className="flex-1 space-y-5 overflow-y-auto p-5">
                  <div className="grid gap-3.5">
                    <label className="grid gap-1.5 text-xs font-medium text-fg">
                      Token 名称
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        disabled={submitting}
                        placeholder="例如：picgo-mac / claude-mcp / blog-server"
                        className="h-9 rounded-lg border border-border-strong bg-surface-subtle px-3 text-[13px] font-normal text-fg outline-none focus:border-accent focus:ring-2 focus:ring-accent/25 disabled:opacity-50"
                      />
                    </label>

                    <label className="grid gap-1.5 text-xs font-medium text-fg">
                      有效期
                      <select
                        value={expiresInDays}
                        onChange={(e) => setExpiresInDays(e.target.value)}
                        disabled={submitting}
                        className="h-9 rounded-lg border border-border-strong bg-surface-subtle px-3 text-[13px] font-normal text-fg outline-none focus:border-accent focus:ring-2 focus:ring-accent/25 disabled:opacity-50"
                      >
                        <option value="30">30 天</option>
                        <option value="90">90 天（推荐）</option>
                        <option value="365">365 天</option>
                        <option value="never">永不过期</option>
                      </select>
                    </label>
                  </div>

                  <div>
                    <p className="text-xs font-medium text-fg">用途预设</p>
                    <div className="mt-2 grid gap-2">
                      {(
                        [
                          {
                            id: "picgo",
                            title: "PicGo / Typora 上传端",
                            desc: "仅限 assets:upload，最安全",
                          },
                          {
                            id: "agent",
                            title: "AI Agent / MCP 客户端",
                            desc: "读取、上传与签发直传会话",
                          },
                          {
                            id: "blog",
                            title: allowPurgeScope
                              ? "博客服务端（完整权限）"
                              : "博客服务端（不含永久删除）",
                            desc: "资产同步、改名、回收站与恢复",
                          },
                        ] as const
                      ).map((preset) => {
                        const selected = activePreset === preset.id
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            aria-pressed={selected}
                            disabled={submitting}
                            onClick={() => applyPreset(preset.id)}
                            className={`rounded-xl border p-3 text-left transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                              selected
                                ? "border-accent bg-accent-soft"
                                : "border-border bg-surface-subtle/60 hover:border-border-strong"
                            }`}
                          >
                            <p className="text-xs font-semibold text-fg">
                              {preset.title}
                            </p>
                            <p className="mt-0.5 text-[11px] text-muted">
                              {preset.desc}
                            </p>
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <fieldset>
                    <legend className="text-xs font-medium text-fg">
                      细粒度权限（已选 {scopes.length} 项）
                    </legend>
                    <div className="mt-2 grid gap-1.5">
                      {availableScopes.map((scope) => {
                        const checked = scopes.includes(scope)
                        return (
                          <label
                            key={scope}
                            className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition focus-within:ring-2 focus-within:ring-accent ${
                              checked
                                ? "border-accent/60 bg-accent-soft text-fg"
                                : "border-border bg-surface text-muted hover:border-border-strong"
                            } ${submitting ? "cursor-not-allowed opacity-50" : ""}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={submitting}
                              onChange={() => toggleScope(scope)}
                              className="sr-only"
                            />
                            <div className="min-w-0">
                              <span className="font-mono font-medium">
                                {scope}
                              </span>
                              <span className="ml-2 text-[11px] text-muted">
                                {SCOPE_LABELS[scope]}
                              </span>
                            </div>
                            <span
                              aria-hidden="true"
                              className={`flex size-4 shrink-0 items-center justify-center rounded border ${
                                checked
                                  ? "border-accent bg-accent text-accent-fg"
                                  : "border-border-strong"
                              }`}
                            >
                              {checked ? <Check className="size-3" /> : null}
                            </span>
                          </label>
                        )
                      })}
                    </div>

                    {!allowPurgeScope ? (
                      <p className="mt-2.5 flex items-start gap-1.5 rounded-lg bg-warning-soft px-3 py-2 text-[11px] leading-relaxed text-warning">
                        <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
                        受保护模式（protected）下无法从控制台签发 `assets:purge` 权限，仅博客专用 Token 经服务端白名单授权。
                      </p>
                    ) : null}
                  </fieldset>

                  {formError ? (
                    <p className="rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">
                      {formError}
                    </p>
                  ) : null}
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/50 px-5 py-3.5">
                  <Drawer.Close
                    disabled={submitting}
                    className="inline-flex h-9 items-center rounded-lg border border-border-strong bg-surface px-3.5 text-xs font-medium text-fg transition hover:bg-surface-subtle focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                  >
                    取消
                  </Drawer.Close>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary-bg px-4 text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                  >
                    {submitting ? (
                      <LoaderCircle className="size-3.5 animate-spin" />
                    ) : null}
                    {submitting ? "生成中…" : "生成并查看密钥"}
                  </button>
                </div>
              </form>
            </Drawer.Popup>
          </Drawer.Viewport>
        </Drawer.Portal>
      </Drawer.Root>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="确认吊销该 API Token？"
        description="吊销立即生效且不可恢复，使用该凭证的 PicGo、Typora、MCP 或服务端请求将被拒绝。"
        detail={
          revokeTarget
            ? `${revokeTarget.name} (${revokeTarget.prefix}…)`
            : undefined
        }
        confirmLabel="确认吊销"
        tone="danger"
        busy={revoking}
        onConfirm={handleConfirmRevoke}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null)
        }}
      />
    </div>
  )
}

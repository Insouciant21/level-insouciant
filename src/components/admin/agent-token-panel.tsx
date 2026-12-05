import { useEffect, useState } from "react"
import { Copy, KeyRound, Plus, SlidersHorizontal, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

type AgentToken = {
  id: string
  name: string
  access: "READ" | "DRAFT" | "PUBLISH"
  expiresAt: string | null
  revokedAt: string | null
}

const accessLabels = { READ: "只读", DRAFT: "读写草稿", PUBLISH: "可发布" }
const presetDayOptions = [7, 30, 90, 180, 365] as const

type ExpiryPresetValue = "never" | `${(typeof presetDayOptions)[number]}` | "custom"
type EditExpiryOption = "keep" | ExpiryPresetValue

function parseValidDays(raw: string): number | null {
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
    return null
  }
  return parsed
}

function previewExpiryDate(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toLocaleDateString("zh-CN")
}

export function AgentTokenPanel() {
  const [tokens, setTokens] = useState<AgentToken[]>([])
  const [name, setName] = useState("写作 Agent")
  const [access, setAccess] = useState<AgentToken["access"]>("DRAFT")
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPresetValue>("90")
  const [customDays, setCustomDays] = useState("90")
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editAccess, setEditAccess] = useState<AgentToken["access"]>("DRAFT")
  const [editExpiryOption, setEditExpiryOption] =
    useState<EditExpiryOption>("keep")
  const [editCustomDays, setEditCustomDays] = useState("90")
  const [secret, setSecret] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    const response = await fetch("/api/admin/agent-tokens")
    if (response.ok) setTokens((await response.json()) as AgentToken[])
  }

  useEffect(() => {
    void load().catch(() => undefined)
  }, [])

  const createDays =
    expiryPreset === "never"
      ? null
      : expiryPreset === "custom"
        ? parseValidDays(customDays)
        : Number(expiryPreset)

  async function create() {
    if (expiryPreset === "custom" && createDays === null) {
      setError("有效期需为 1 到 365 之间的整数天数")
      return
    }

    setBusy(true)
    setError(null)
    const response = await fetch("/api/admin/agent-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, access, days: createDays }),
    })
    const data = await response.json().catch(() => ({}))
    if (response.ok) {
      setSecret(data.token as string)
      await load()
    } else setError("令牌创建失败")
    setBusy(false)
  }

  function startEdit(token: AgentToken) {
    setError(null)
    if (editingId === token.id) {
      setEditingId(null)
      return
    }
    setEditingId(token.id)
    setEditAccess(token.access)
    setEditExpiryOption("keep")
    setEditCustomDays("90")
  }

  async function saveEdit(token: AgentToken) {
    const nextDays =
      editExpiryOption === "keep"
        ? undefined
        : editExpiryOption === "never"
          ? null
          : editExpiryOption === "custom"
            ? parseValidDays(editCustomDays)
            : Number(editExpiryOption)

    if (editExpiryOption === "custom" && nextDays === null) {
      setError("有效期需为 1 到 365 之间的整数天数")
      return
    }

    const accessChanged = editAccess !== token.access
    const expiryChanged =
      nextDays !== undefined &&
      !(nextDays === null && token.expiresAt === null)
    if (!accessChanged && !expiryChanged) {
      setEditingId(null)
      return
    }

    setSavingId(token.id)
    setError(null)

    try {
      const response = await fetch("/api/admin/agent-tokens", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: token.id,
          ...(accessChanged ? { access: editAccess } : {}),
          ...(expiryChanged ? { days: nextDays } : {}),
        }),
      })
      const data = (await response.json().catch(() => null)) as
        | AgentToken
        | { error?: string }
        | null

      if (!response.ok || !data || !("id" in data)) {
        const errorCode =
          data && "error" in data ? data.error : "UPDATE_FAILED"
        setError(
          errorCode === "TOKEN_REVOKED"
            ? "已撤销的令牌无法调整"
            : "令牌设置更新失败"
        )
        return
      }

      setTokens((current) =>
        current.map((item) => (item.id === token.id ? data : item))
      )
      setEditingId(null)
    } finally {
      setSavingId(null)
    }
  }

  async function revoke(id: string) {
    const response = await fetch("/api/admin/agent-tokens", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    })
    if (response.ok) {
      if (editingId === id) {
        setEditingId(null)
      }
      await load()
    } else {
      setError("令牌撤销失败")
    }
  }

  const editPreviewDays =
    editExpiryOption === "keep" || editExpiryOption === "never"
      ? null
      : editExpiryOption === "custom"
        ? parseValidDays(editCustomDays)
        : Number(editExpiryOption)

  return (
    <div className="grid gap-5">
      <div>
        <p className="admin-kicker-accent">Personal Agent</p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight text-[#edf3e9]">
          Agent 访问令牌
        </h2>
        <p className="admin-copy mt-2">
          令牌只在创建完成时显示一次，撤销后无法恢复；有效令牌可随时调整权限与有效期。
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_9rem_auto] sm:items-end">
        <div className="grid gap-2">
          <Label htmlFor="agent-token-name" className="text-[#dce6d8]">
            名称
          </Label>
          <Input
            id="agent-token-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="admin-input h-11"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="agent-token-access" className="text-[#dce6d8]">
            权限
          </Label>
          <select
            id="agent-token-access"
            value={access}
            onChange={(event) =>
              setAccess(event.target.value as AgentToken["access"])
            }
            className="admin-input h-11 px-3 text-sm"
          >
            {Object.entries(accessLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="agent-token-days" className="text-[#dce6d8]">
            有效期
          </Label>
          <select
            id="agent-token-days"
            value={expiryPreset}
            onChange={(event) =>
              setExpiryPreset(event.target.value as ExpiryPresetValue)
            }
            className="admin-input h-11 px-3 text-sm"
          >
            {presetDayOptions.map((daysOption) => (
              <option key={daysOption} value={String(daysOption)}>
                {daysOption} 天
              </option>
            ))}
            <option value="never">永不过期</option>
            <option value="custom">自定义天数</option>
          </select>
        </div>
        <Button
          type="button"
          onClick={() => void create()}
          disabled={
            busy ||
            !name.trim() ||
            (expiryPreset === "custom" && createDays === null)
          }
        >
          <Plus />
          创建令牌
        </Button>
      </div>
      {expiryPreset === "custom" ? (
        <div className="flex flex-wrap items-center gap-3 text-xs text-white/70">
          <Label htmlFor="agent-token-custom-days" className="text-[#dce6d8]">
            自定义有效天数（1–365）
          </Label>
          <Input
            id="agent-token-custom-days"
            type="number"
            min={1}
            max={365}
            value={customDays}
            onChange={(event) => setCustomDays(event.target.value)}
            className="admin-input h-9 w-28"
          />
          {createDays !== null ? (
            <span>预计到期：{previewExpiryDate(createDays)}</span>
          ) : (
            <span className="text-[#f08b81]">请输入 1–365 的整数</span>
          )}
        </div>
      ) : null}
      {secret ? (
        <div className="grid gap-3 rounded-[var(--radius)] border border-[var(--safety-exit-green)]/35 bg-[var(--safety-exit-green)]/8 p-4">
          <p className="text-sm text-[#edf3e9]">
            请在 MCP 客户端为本站的 /mcp 地址设置 Bearer
            令牌。此密钥只显示一次。
          </p>
          <div className="flex gap-2">
            <Input
              readOnly
              value={secret}
              className="admin-input h-11 font-mono text-xs"
            />
            <Button
              type="button"
              variant="outline"
              aria-label="复制令牌"
              onClick={() => void navigator.clipboard.writeText(secret)}
            >
              <Copy />
            </Button>
          </div>
        </div>
      ) : null}
      {error ? <p className="text-sm text-[#f08b81]">{error}</p> : null}
      <div className="grid gap-2">
        {tokens.map((token) => {
          const isRevoked = token.revokedAt !== null
          const isExpired =
            !isRevoked &&
            token.expiresAt !== null &&
            new Date(token.expiresAt).getTime() <= Date.now()
          const isEditing = editingId === token.id
          const isSaving = savingId === token.id

          return (
            <div
              key={token.id}
              className="grid gap-3 border border-white/10 px-3 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <KeyRound className="size-4 text-[var(--safety-exit-green)]" />
                  <span className="text-sm text-[#edf3e9]">{token.name}</span>
                  <span className="admin-status-pill">
                    {accessLabels[token.access]}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-xs text-white/55">
                  <span className={isExpired ? "text-[#f08b81]" : undefined}>
                    {isRevoked
                      ? "已撤销"
                      : token.expiresAt === null
                        ? "永不过期"
                        : isExpired
                          ? `已过期（${new Date(token.expiresAt).toLocaleDateString("zh-CN")}）`
                          : `至 ${new Date(token.expiresAt).toLocaleDateString("zh-CN")}`}
                  </span>
                  {!isRevoked ? (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`调整 ${token.name}`}
                        onClick={() => startEdit(token)}
                      >
                        <SlidersHorizontal className="size-3.5" />
                        {isEditing ? "收起" : "调整"}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`撤销 ${token.name}`}
                        onClick={() => void revoke(token.id)}
                      >
                        <Trash2 />
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>

              {isEditing ? (
                <div className="grid gap-3 border-t border-white/10 pt-3 sm:grid-cols-[9rem_11rem_auto] sm:items-end">
                  <div className="grid gap-1.5">
                    <Label
                      htmlFor={`edit-access-${token.id}`}
                      className="text-xs text-[#dce6d8]"
                    >
                      调整权限
                    </Label>
                    <select
                      id={`edit-access-${token.id}`}
                      value={editAccess}
                      onChange={(event) =>
                        setEditAccess(
                          event.target.value as AgentToken["access"]
                        )
                      }
                      className="admin-input h-9 px-2.5 text-xs"
                    >
                      {Object.entries(accessLabels).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid gap-1.5">
                    <Label
                      htmlFor={`edit-days-${token.id}`}
                      className="text-xs text-[#dce6d8]"
                    >
                      调整有效期
                    </Label>
                    <select
                      id={`edit-days-${token.id}`}
                      value={editExpiryOption}
                      onChange={(event) =>
                        setEditExpiryOption(
                          event.target.value as EditExpiryOption
                        )
                      }
                      className="admin-input h-9 px-2.5 text-xs"
                    >
                      <option value="keep">保持当前到期日</option>
                      {presetDayOptions.map((daysOption) => (
                        <option key={daysOption} value={String(daysOption)}>
                          自今日起 {daysOption} 天
                        </option>
                      ))}
                      <option value="never">永不过期</option>
                      <option value="custom">自定义天数</option>
                    </select>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {editExpiryOption === "custom" ? (
                      <Input
                        aria-label={`自定义有效天数 ${token.name}`}
                        type="number"
                        min={1}
                        max={365}
                        value={editCustomDays}
                        onChange={(event) =>
                          setEditCustomDays(event.target.value)
                        }
                        className="admin-input h-9 w-24 text-xs"
                      />
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        isSaving ||
                        (editExpiryOption === "custom" &&
                          editPreviewDays === null)
                      }
                      onClick={() => void saveEdit(token)}
                    >
                      {isSaving ? "保存中…" : "保存"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isSaving}
                      onClick={() => setEditingId(null)}
                    >
                      取消
                    </Button>
                  </div>
                  {editExpiryOption === "never" ? (
                    <p className="text-xs text-white/60 sm:col-span-3">
                      新到期状态：永不过期
                    </p>
                  ) : editPreviewDays !== null ? (
                    <p className="text-xs text-white/60 sm:col-span-3">
                      新到期日期：{previewExpiryDate(editPreviewDays)}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

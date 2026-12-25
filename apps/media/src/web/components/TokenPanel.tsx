import { useEffect, useState, type FormEvent } from "react"
import {
  MEDIA_SCOPES,
  MEDIA_TOKEN_PRESETS,
  type MediaScope,
  type MediaTokenDto,
} from "@level-insouciant/media-client"
import { Copy, KeyRound, ShieldOff } from "lucide-react"

import { createToken, fetchTokens, revokeToken } from "../api"

export function TokenPanel() {
  const [tokens, setTokens] = useState<MediaTokenDto[]>([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState("")
  const [scopes, setScopes] = useState<MediaScope[]>([
    ...MEDIA_TOKEN_PRESETS.picgo,
  ])
  const [expiresInDays, setExpiresInDays] = useState<string>("90")
  const [createdSecret, setCreatedSecret] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  async function reload() {
    setLoading(true)
    try {
      setTokens(await fetchTokens())
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载 Token 失败")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  function toggleScope(scope: MediaScope) {
    setScopes((curr) =>
      curr.includes(scope)
        ? curr.filter((s) => s !== scope)
        : [...curr, scope]
    )
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setCreatedSecret(null)

    if (!name.trim() || scopes.length === 0) {
      setError("请填写名称并至少勾选一个权限")
      return
    }

    try {
      const days =
        expiresInDays === "never" ? null : Number.parseInt(expiresInDays, 10)
      const res = await createToken({
        name: name.trim(),
        scopes,
        expiresInDays: days,
      })
      setCreatedSecret(res.secret)
      setName("")
      setTokens((curr) => [res.token, ...curr])
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建失败")
    }
  }

  async function handleRevoke(id: string) {
    try {
      await revokeToken(id)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : "吊销失败")
    }
  }

  async function copySecret() {
    if (!createdSecret) return
    await navigator.clipboard.writeText(createdSecret)
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  return (
    <div className="grid gap-6">
      <form
        onSubmit={handleCreate}
        className="rounded-lg border border-white/10 bg-[#141a16] p-5"
      >
        <div className="flex items-center gap-2 text-sm font-semibold text-[#edf3e9]">
          <KeyRound className="size-4 text-emerald-400" />
          签发新 API Token
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className="grid gap-1.5 text-xs text-[#9fb0a1]">
            Token 名称
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：picgo-mac / blog-server / claude-mcp"
              className="rounded border border-white/15 bg-black/30 px-3 py-2 text-sm text-[#edf3e9] outline-none focus:border-emerald-400"
            />
          </label>
          <label className="grid gap-1.5 text-xs text-[#9fb0a1]">
            有效期
            <select
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
              className="rounded border border-white/15 bg-black/30 px-3 py-2 text-sm text-[#edf3e9] outline-none focus:border-emerald-400"
            >
              <option value="30">30 天</option>
              <option value="90">90 天</option>
              <option value="365">365 天</option>
              <option value="never">永不过期</option>
            </select>
          </label>
        </div>

        <div className="mt-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#9fb0a1]">
            <span>快捷预设：</span>
            {(["picgo", "agent", "blog"] as const).map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setScopes([...MEDIA_TOKEN_PRESETS[preset]])}
                className="rounded border border-white/15 bg-white/5 px-2.5 py-1 text-[#d7e2d5] hover:border-emerald-400/50"
              >
                {preset === "picgo"
                  ? "PicGo / Typora (仅上传)"
                  : preset === "agent"
                    ? "AI Agent / MCP"
                    : "Blog 服务端 (全权限)"}
              </button>
            ))}
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            {MEDIA_SCOPES.map((scope) => {
              const checked = scopes.includes(scope)
              return (
                <button
                  key={scope}
                  type="button"
                  onClick={() => toggleScope(scope)}
                  className={`rounded border px-2.5 py-1 font-mono text-xs transition ${
                    checked
                      ? "border-emerald-400/70 bg-emerald-500/15 text-emerald-200"
                      : "border-white/10 bg-black/20 text-[#8a998b]"
                  }`}
                >
                  {scope}
                </button>
              )
            })}
          </div>
        </div>

        {error ? <p className="mt-3 text-xs text-rose-400">{error}</p> : null}

        <div className="mt-4">
          <button
            type="submit"
            className="rounded-md bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0b120d] hover:bg-emerald-400"
          >
            生成 Token
          </button>
        </div>

        {createdSecret ? (
          <div className="mt-4 rounded-md border border-emerald-400/40 bg-emerald-500/10 p-3">
            <p className="text-xs font-semibold text-emerald-200">
              密钥仅展示这一次，请立即保存：
            </p>
            <div className="mt-2 flex items-center gap-2">
              <code className="flex-1 overflow-x-auto rounded bg-black/40 px-2.5 py-1.5 font-mono text-xs text-[#edf3e9]">
                {createdSecret}
              </code>
              <button
                type="button"
                onClick={() => void copySecret()}
                className="inline-flex items-center gap-1 rounded border border-emerald-400/50 px-2.5 py-1.5 text-xs text-emerald-200 hover:bg-emerald-500/20"
              >
                <Copy className="size-3.5" />
                {copied ? "已复制" : "复制"}
              </button>
            </div>
          </div>
        ) : null}
      </form>

      <section className="rounded-lg border border-white/10 bg-[#141a16] p-5">
        <h2 className="text-sm font-semibold text-[#edf3e9]">已签发 Token</h2>
        {loading ? (
          <p className="mt-3 text-xs text-[#8a998b]">加载中...</p>
        ) : tokens.length === 0 ? (
          <p className="mt-3 text-xs text-[#8a998b]">暂无 API Token</p>
        ) : (
          <div className="mt-3 grid gap-2.5">
            {tokens.map((tok) => (
              <div
                key={tok.id}
                className="flex flex-col gap-2 rounded border border-white/10 bg-black/20 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-[#edf3e9]">
                      {tok.name}
                    </span>
                    <code className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[11px] text-[#a9baa8]">
                      {tok.prefix}…
                    </code>
                    {tok.revokedAt ? (
                      <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[11px] text-rose-300">
                        已吊销
                      </span>
                    ) : (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-300">
                        有效
                      </span>
                    )}
                  </div>
                  <p className="mt-1 font-mono text-[11px] text-[#8a998b]">
                    {tok.scopes.join(", ")}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#6d7c6e]">
                    创建于 {new Date(tok.createdAt).toLocaleString()}
                    {tok.expiresAt
                      ? ` · 过期 ${new Date(tok.expiresAt).toLocaleDateString()}`
                      : " · 永不过期"}
                    {tok.lastUsedAt
                      ? ` · 最近使用 ${new Date(tok.lastUsedAt).toLocaleString()}`
                      : ""}
                  </p>
                </div>
                {!tok.revokedAt ? (
                  <button
                    type="button"
                    onClick={() => void handleRevoke(tok.id)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-rose-400/40 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/15"
                  >
                    <ShieldOff className="size-3.5" />
                    吊销
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

import { useCallback, useEffect, useState } from "react"
import { BellRing, Copy, KeyRound, RefreshCw, Trash2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { SubscriptionListItem } from "@/lib/notifications/subscriptions"

const API_URL = "/api/admin/comment-notifications"

function formatTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

export function CommentNotificationPushCard() {
  const [subscriptions, setSubscriptions] = useState<SubscriptionListItem[]>([])
  const [loading, setLoading] = useState(false)
  const [issuing, setIssuing] = useState(false)
  const [codeInfo, setCodeInfo] = useState<{
    code: string
    expiresAt: string
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(API_URL, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
      })
      if (!res.ok) {
        throw new Error(
          res.status === 401 ? "请先登录管理员账号" : "加载订阅失败"
        )
      }
      const data = (await res.json()) as {
        subscriptions: SubscriptionListItem[]
      }
      setSubscriptions(data.subscriptions)
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载订阅失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function handleIssueCode() {
    setIssuing(true)
    setError(null)
    setCopied(false)
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "issue-code" }),
      })
      if (!res.ok) throw new Error("生成配对码失败，请重试")
      const data = (await res.json()) as { code: string; expiresAt: string }
      setCodeInfo(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : "生成配对码失败")
    } finally {
      setIssuing(false)
    }
  }

  async function handleRevoke(id: string) {
    setRevokingId(id)
    setError(null)
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "revoke-subscription",
          subscriptionId: id,
        }),
      })
      if (!res.ok) throw new Error("解绑失败，请重试")
      const data = (await res.json()) as {
        subscriptions: SubscriptionListItem[]
      }
      setSubscriptions(data.subscriptions)
    } catch (e) {
      setError(e instanceof Error ? e.message : "解绑失败")
    } finally {
      setRevokingId(null)
    }
  }

  async function handleCopy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError("复制失败，请手动选中复制")
    }
  }

  return (
    <div className="admin-surface-muted p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2 font-semibold text-[#edf3e9]">
            <BellRing className="size-4 text-[#b6e2a1]" aria-hidden="true" />
            评论通知推送（Bot Gateway）
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-[#9aa79a]">
            在 QQ 或 Telegram 私聊/群聊发送{" "}
            <code className="rounded bg-black/30 px-1.5 py-0.5 text-[#dce6d8]">
              /blog bind 配对码
            </code>{" "}
            即可把该聊天绑定为评论通知接收方；可绑定多个聊天。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            onClick={() => void handleIssueCode()}
            disabled={issuing}
          >
            <KeyRound className="size-3.5" aria-hidden="true" />
            {issuing ? "生成中…" : "生成一次性配对码"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        </div>
      </div>

      {error ? <p className="mt-3 text-xs text-[#ff9c9c]">{error}</p> : null}

      {codeInfo ? (
        <div className="mt-4 rounded-md border border-[#b6e2a1]/30 bg-[#b6e2a1]/10 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs text-[#9aa79a]">
                配对码（10 分钟内有效，一次性使用；请在聊天里连同命令一起发送）
              </p>
              <p className="mt-1 font-mono text-xl font-bold tracking-[0.2em] text-[#dce6d8]">
                {codeInfo.code}
              </p>
              <p className="mt-1 text-xs text-[#9aa79a]">
                过期时间：{formatTime(codeInfo.expiresAt)}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleCopy(`/blog bind ${codeInfo.code}`)}
              >
                <Copy className="size-3.5" aria-hidden="true" />
                {copied ? "已复制" : "复制完整指令"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="mt-4">
        <p className="text-xs font-medium text-[#9aa79a]">
          当前已绑定会话（{subscriptions.length}）
        </p>
        {subscriptions.length > 0 ? (
          <ul className="mt-2 grid gap-2">
            {subscriptions.map((sub) => (
              <li
                key={sub.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-black/20 px-3 py-2 text-xs"
              >
                <div className="font-mono text-[#dce6d8]">
                  <span className="text-[#b6e2a1]">{sub.botId}</span>
                  {" · "}
                  {sub.scene}
                  {" · "}
                  <span title={sub.targetId}>
                    {sub.targetId.length > 24
                      ? `${sub.targetId.slice(0, 12)}…${sub.targetId.slice(-8)}`
                      : sub.targetId}
                  </span>
                  {sub.threadId > 0 ? ` · thread ${sub.threadId}` : ""}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[#748073]">
                    绑定于 {formatTime(sub.createdAt)}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleRevoke(sub.id)}
                    disabled={revokingId === sub.id}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    解绑
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-[#748073]">
            暂无已绑定的聊天。生成配对码后在目标聊天发送 /blog bind 配对码
            即可绑定。
          </p>
        )}
      </div>
    </div>
  )
}

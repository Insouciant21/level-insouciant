import {
  bindSubscription,
  findSubscription,
  isSubscriptionScene,
  unbindSubscription,
  type SubscriptionTarget,
} from "@/lib/notifications/subscriptions"

export const BLOG_BOT_MANIFEST = {
  name: "Blog Comment Notifications",
  description: "博客新评论通知订阅与解绑",
  namespace: "blog",
  commands: [
    {
      name: "bind",
      description: "将当前会话绑定为博客评论通知接收方",
      usage: "/blog bind",
    },
    {
      name: "unbind",
      description: "取消当前会话的博客评论通知",
      usage: "/blog unbind",
    },
    {
      name: "status",
      description: "查看当前会话是否已订阅博客评论通知",
      usage: "/blog status",
    },
  ],
} as const

export const BLOG_COMMANDS_REPLY_TEXT = [
  "博客评论通知指令：",
  "• /blog bind — 绑定当前聊天接收新评论通知",
  "• /blog unbind — 取消当前聊天的通知",
  "• /blog status — 查看当前聊天是否已绑定",
  "支持同时绑定多个私聊或群聊，绑定后立即生效。",
].join("\n")

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function resolveCommandAction(envelope: JsonRecord): {
  action: string
} | null {
  const event = asRecord(envelope.event)
  if (!event) return null

  const cmd = asRecord(event.command)
  if (cmd) {
    const cmdName = asString(cmd.name).toLowerCase()
    const matchedRoute = asString(cmd.matchedRoute).toLowerCase()

    // Only handle commands routed to this worker's own prefix / explicit alias.
    if (matchedRoute === "/blog") {
      if (["bind", "unbind", "status"].includes(cmdName)) {
        return { action: cmdName }
      }
      return { action: "help" }
    }
    return null
  }

  // Conservative text fallback when command is not supplied by the gateway.
  const rawText = asString(event.text).trim()
  if (!rawText) return null
  const firstToken = rawText.split(/\s+/)[0]!
  const cleanHead = firstToken.replace(/@\w+$/, "").toLowerCase()

  if (cleanHead === "/blog") {
    const rest = rawText.slice(firstToken.length).trim()
    const sub = rest.split(/\s+/)[0]?.toLowerCase() ?? ""
    if (["bind", "unbind", "status"].includes(sub)) {
      return { action: sub }
    }
    return { action: "help" }
  }

  return null
}

function extractTargetFromEnvelope(envelope: JsonRecord): {
  target: SubscriptionTarget
  platform: string
} {
  const bot = asRecord(envelope.bot)
  const event = asRecord(envelope.event)
  if (!bot || !event) throw new Error("INVALID_ENVELOPE")

  const botId = asString(bot.id).trim()
  const platform = asString(bot.platform).trim()
  const scene = asString(event.scene).trim()
  const conversation = asRecord(event.conversation)
  const targetId = asString(conversation?.id).trim()
  const rawThread = conversation?.threadId
  const threadId =
    typeof rawThread === "number" &&
    Number.isInteger(rawThread) &&
    rawThread > 0
      ? rawThread
      : 0

  if (!botId || !isSubscriptionScene(scene) || !targetId) {
    throw new Error("INVALID_TARGET")
  }

  return {
    target: { botId, scene, targetId, threadId },
    platform,
  }
}

export type GatewayReplyResult = {
  status: number
  body:
    | { action: "reply"; messages: Array<{ type: "text"; text: string }> }
    | { action: "ignore" }
}

function textReply(text: string): GatewayReplyResult {
  return {
    status: 200,
    body: {
      action: "reply",
      messages: [{ type: "text", text }],
    },
  }
}

export async function handleGatewayEvent(
  raw: unknown
): Promise<GatewayReplyResult> {
  const envelope = asRecord(raw)
  if (!envelope || envelope.version !== 1) {
    return { status: 200, body: { action: "ignore" } }
  }
  const eventType = asString(asRecord(envelope.event)?.type)
  if (eventType && eventType !== "message.created") {
    return { status: 200, body: { action: "ignore" } }
  }

  const resolved = resolveCommandAction(envelope)
  if (!resolved) {
    return { status: 200, body: { action: "ignore" } }
  }

  if (resolved.action === "help") {
    return textReply(BLOG_COMMANDS_REPLY_TEXT)
  }

  try {
    const { target, platform } = extractTargetFromEnvelope(envelope)
    const sceneLabel =
      target.scene === "c2c"
        ? "当前私聊"
        : target.scene === "group"
          ? "当前群聊"
          : "当前会话"

    if (resolved.action === "bind") {
      await bindSubscription(target)
      const lines = [
        `绑定成功：${sceneLabel}已订阅博客新评论通知。`,
        "有新评论时我会主动发消息到这里。",
      ]
      if (platform === "qq" && target.scene === "c2c") {
        lines.push(
          "提示：QQ 官方对主动私聊消息有月度条数配额，超出后当月后续通知可能发送失败；群聊不受此限制。"
        )
      }
      lines.push("取消订阅：/blog unbind")
      return textReply(lines.join("\n"))
    }

    if (resolved.action === "unbind") {
      const removed = await unbindSubscription(target)
      return textReply(
        removed
          ? `已解绑：${sceneLabel}将不再接收博客评论通知。`
          : `当前未绑定：${sceneLabel}本来就没有订阅博客评论通知。`
      )
    }

    const existing = await findSubscription(target)
    const bound = Boolean(existing?.enabled)
    return textReply(
      bound
        ? `${sceneLabel}已订阅博客评论通知（正常接收中）。发送 /blog unbind 可取消。`
        : `${sceneLabel}未订阅博客评论通知。发送 /blog bind 即可绑定。`
    )
  } catch (error) {
    console.error("[comment-notify] failed to handle gateway command", error)
    return textReply("操作失败：订阅存储暂时不可用，请稍后再试。")
  }
}

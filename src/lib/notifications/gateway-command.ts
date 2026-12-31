import {
  consumeCommentBindCode,
  type consumeCommentBindCode as ConsumeFn,
} from "@/lib/notifications/bind-codes"
import {
  bindSubscription,
  findSubscription,
  isSubscriptionScene,
  unbindSubscription,
  type SubscriptionTarget,
} from "@/lib/notifications/subscriptions"

export const BLOG_BOT_MANIFEST = {
  name: "Blog Comment Notifications",
  description: "博客新评论通知订阅与解绑（需配对码）",
  namespace: "blog",
  commands: [
    {
      name: "bind",
      description: "凭后台配对码将当前会话绑定为博客评论通知接收方",
      usage: "/blog bind <配对码>",
    },
    {
      name: "unbind",
      description: "取消当前会话的博客评论通知（群聊需附带配对码）",
      usage: "/blog unbind [配对码]",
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
  "• /blog bind <配对码> — 绑定当前聊天（配对码在博客后台「评论管理」页生成）",
  "• /blog unbind — 取消当前私聊通知（群聊请用 /blog unbind <配对码>）",
  "• /blog status — 查看当前聊天是否已绑定",
  "后台入口：https://blog.moeblue.top/admin/comments",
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
  rawArg: string
} | null {
  const event = asRecord(envelope.event)
  if (!event) return null

  const cmd = asRecord(event.command)
  if (cmd) {
    const cmdName = asString(cmd.name).toLowerCase()
    const matchedRoute = asString(cmd.matchedRoute).toLowerCase()
    const rawArgsStr = asString(cmd.rawArgs).trim()
    const argsArr = Array.isArray(cmd.args)
      ? cmd.args.filter((v): v is string => typeof v === "string")
      : []
    const rawArg = rawArgsStr || argsArr.join(" ")

    // Only handle commands routed to this worker's own prefix (/blog).
    if (matchedRoute === "/blog") {
      if (["bind", "unbind", "status"].includes(cmdName)) {
        return { action: cmdName, rawArg }
      }
      return { action: "help", rawArg: "" }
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
    const parts = rest ? rest.split(/\s+/) : []
    const sub = (parts[0] ?? "").toLowerCase()
    const restArg = parts.slice(1).join(" ").trim()
    if (["bind", "unbind", "status"].includes(sub)) {
      return { action: sub, rawArg: restArg }
    }
    return { action: "help", rawArg: "" }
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

const DEFAULT_DEPS = {
  consumeCode: consumeCommentBindCode as typeof ConsumeFn,
}

export async function handleGatewayEvent(
  raw: unknown,
  deps: Partial<typeof DEFAULT_DEPS> = {}
): Promise<GatewayReplyResult> {
  const { consumeCode } = { ...DEFAULT_DEPS, ...deps }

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
    const { target } = extractTargetFromEnvelope(envelope)
    const sceneLabel =
      target.scene === "c2c"
        ? "当前私聊"
        : target.scene === "group"
          ? "当前群聊"
          : "当前会话"
    const isDirect = target.scene === "c2c"

    if (resolved.action === "bind") {
      const code = resolved.rawArg.trim()
      if (!code) {
        return textReply(
          `为防止陌生人把群聊绑成通知接收方，绑定需要提供一次性配对码。\n请登录博客后台「评论管理」生成 10 分钟有效的配对码，然后发送：\n/blog bind 配对码\n${"https://blog.moeblue.top/admin/comments"}`
        )
      }
      const consumed = await consumeCode(code)
      if (!consumed) {
        return textReply(
          "配对码无效、已过期或已被使用。请前往后台「评论管理」重新生成配对码后再试。\nhttps://blog.moeblue.top/admin/comments"
        )
      }

      await bindSubscription(target)
      const lines = [
        `绑定成功：${sceneLabel}已订阅博客新评论通知。`,
        "有新评论时我会主动发消息到这里。",
      ]
      lines.push(
        isDirect
          ? "取消订阅：/blog unbind"
          : "取消订阅（群聊需带配对码）：/blog unbind <配对码>"
      )
      return textReply(lines.join("\n"))
    }

    if (resolved.action === "unbind") {
      // In group chats, any member could type /blog unbind — require a valid
      // pairing code to prove blog-owner authorization.
      if (!isDirect) {
        const code = resolved.rawArg.trim()
        if (!code) {
          return textReply(
            "群聊解绑需要附带后台生成的一次性配对码（防止群成员误取消群通知）：\n/blog unbind <配对码>"
          )
        }
        const consumed = await consumeCode(code)
        if (!consumed) {
          return textReply("配对码无效或已过期，无法解绑。请重新生成后再试。")
        }
      }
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
        ? `${sceneLabel}已订阅博客评论通知（正常接收中）。${
            isDirect ? "发送 /blog unbind 可取消。" : ""
          }`
        : `${sceneLabel}未订阅博客评论通知。发送 /blog bind <配对码>（后台评论管理页生成）即可绑定。`
    )
  } catch (error) {
    console.error("[comment-notify] failed to handle gateway command", error)
    return textReply("操作失败：订阅存储暂时不可用，请稍后再试。")
  }
}

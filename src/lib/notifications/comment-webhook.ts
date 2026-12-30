export type BotGatewayScene = "c2c" | "group" | "channel" | "channelDm"

export type CommentNotificationConfig = {
  gatewayOrigin: string
  apiToken: string
  botId: string
  targetId: string
  scene: BotGatewayScene
  threadId?: number
  siteUrl: string
}

export type NewCommentNotificationPayload = {
  commentId: string
  articleSlug: string
  articleTitle: string
  authorName: string
  content: string
  parentId: string | null
}

const VALID_SCENES = new Set<BotGatewayScene>([
  "c2c",
  "group",
  "channel",
  "channelDm",
])

const REQUEST_TIMEOUT_MS = 3_000
const MAX_CONTENT_SNIPPET = 280

export function resolveCommentNotificationConfig(
  env: Record<string, string | undefined> = process.env
): CommentNotificationConfig | null {
  const rawUrl = env.BOT_GATEWAY_URL?.trim() ?? ""
  const apiToken = env.BOT_GATEWAY_API_TOKEN?.trim() ?? ""
  const botId = env.BOT_GATEWAY_BOT_ID?.trim() ?? ""
  const targetId = env.BOT_GATEWAY_TARGET_ID?.trim() ?? ""

  if (!rawUrl || !apiToken || !botId || !targetId) {
    return null
  }

  let gatewayOrigin: string
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null
    }
    gatewayOrigin = parsed.origin
  } catch {
    return null
  }

  const rawScene = (env.BOT_GATEWAY_SCENE?.trim() || "c2c") as BotGatewayScene
  const scene: BotGatewayScene = VALID_SCENES.has(rawScene) ? rawScene : "c2c"

  const rawThreadId = env.BOT_GATEWAY_THREAD_ID?.trim() ?? ""
  let threadId: number | undefined
  if (rawThreadId) {
    const parsedThread = Number(rawThreadId)
    if (Number.isInteger(parsedThread) && parsedThread > 0) {
      threadId = parsedThread
    }
  }

  const rawSiteUrl = env.SITE_URL?.trim() || "https://blog.moeblue.top"
  let siteUrl = "https://blog.moeblue.top"
  try {
    const parsedSite = new URL(rawSiteUrl)
    if (parsedSite.protocol === "https:" || parsedSite.protocol === "http:") {
      siteUrl = parsedSite.origin
    }
  } catch {
    // Keep safe default origin
  }

  return {
    gatewayOrigin,
    apiToken,
    botId,
    targetId,
    scene,
    ...(threadId !== undefined ? { threadId } : {}),
    siteUrl,
  }
}

export function formatCommentNotificationText(
  payload: NewCommentNotificationPayload,
  siteUrl: string
): string {
  const normalizedContent = payload.content.replace(/\s+/g, " ").trim()
  const snippet =
    normalizedContent.length > MAX_CONTENT_SNIPPET
      ? `${normalizedContent.slice(0, MAX_CONTENT_SNIPPET)}…`
      : normalizedContent

  const kindLabel = payload.parentId ? "新评论回复" : "新评论"
  const articleUrl = `${siteUrl}/articles/${encodeURIComponent(payload.articleSlug)}#article-comment`

  return [
    `[${kindLabel}] ${payload.articleTitle}`,
    `评论者：${payload.authorName}`,
    `内容：${snippet}`,
    `链接：${articleUrl}`,
  ].join("\n")
}

export async function notifyNewComment(
  payload: NewCommentNotificationPayload,
  options?: {
    env?: Record<string, string | undefined>
    fetchImpl?: typeof fetch
    timeoutMs?: number
  }
): Promise<boolean> {
  const config = resolveCommentNotificationConfig(options?.env)
  if (!config) {
    return false
  }

  const fetchImpl = options?.fetchImpl ?? fetch
  const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS
  const endpoint = `${config.gatewayOrigin}/v1/bots/${encodeURIComponent(config.botId)}/messages`
  const text = formatCommentNotificationText(payload, config.siteUrl)

  const body: Record<string, unknown> = {
    scene: config.scene,
    targetId: config.targetId,
    message: {
      type: "text",
      text,
    },
  }
  if (config.threadId !== undefined) {
    body.threadId = config.threadId
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json; charset=utf-8",
        "Idempotency-Key": `blog-comment-${payload.commentId}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      console.error(
        `[comment-notify] bot-gateway returned HTTP ${response.status} for comment ${payload.commentId}`
      )
      return false
    }

    return true
  } catch (error) {
    const reason = error instanceof Error ? error.name : "unknown_error"
    console.error(
      `[comment-notify] failed to notify bot-gateway for comment ${payload.commentId}: ${reason}`
    )
    return false
  } finally {
    clearTimeout(timer)
  }
}

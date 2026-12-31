import { createHash } from "node:crypto"

import {
  isSubscriptionScene,
  listEnabledSubscriptions,
  type SubscriptionScene,
} from "@/lib/notifications/subscriptions"

export type BotGatewayScene = SubscriptionScene

export type CommentNotificationConfig = {
  gatewayOrigin: string
  apiToken: string
  siteUrl: string
}

export type CommentNotificationTarget = {
  botId: string
  targetId: string
  scene: BotGatewayScene
  threadId?: number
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

export function resolveCommentNotificationBase(
  env: Record<string, string | undefined> = process.env
): { gatewayOrigin: string; apiToken: string; siteUrl: string } | null {
  const rawUrl = env.BOT_GATEWAY_URL?.trim() ?? ""
  const apiToken = env.BOT_GATEWAY_API_TOKEN?.trim() ?? ""

  if (!rawUrl || !apiToken) {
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

  return { gatewayOrigin, apiToken, siteUrl }
}

export function resolveCommentNotificationConfig(
  env: Record<string, string | undefined> = process.env
): CommentNotificationConfig | null {
  const base = resolveCommentNotificationBase(env)
  if (
    !base ||
    !env.BOT_GATEWAY_BOT_ID?.trim() ||
    !env.BOT_GATEWAY_TARGET_ID?.trim()
  ) {
    return null
  }
  return {
    gatewayOrigin: base.gatewayOrigin,
    apiToken: base.apiToken,
    siteUrl: base.siteUrl,
  }
}

function resolveEnvTarget(
  env: Record<string, string | undefined>
): CommentNotificationTarget | null {
  const botId = env.BOT_GATEWAY_BOT_ID?.trim() ?? ""
  const targetId = env.BOT_GATEWAY_TARGET_ID?.trim() ?? ""
  if (!botId || !targetId) return null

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

  return {
    botId,
    targetId,
    scene,
    ...(threadId !== undefined ? { threadId } : {}),
  }
}

function normalizeDbTarget(target: {
  botId: string
  targetId: string
  scene: string
  threadId: number
}): CommentNotificationTarget | null {
  if (!isSubscriptionScene(target.scene)) return null
  return {
    botId: target.botId,
    targetId: target.targetId,
    scene: target.scene,
    ...(target.threadId > 0 ? { threadId: target.threadId } : {}),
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

function targetDedupeSuffix(target: CommentNotificationTarget): string {
  const key = [
    target.botId,
    target.scene,
    target.targetId,
    target.threadId ?? 0,
  ].join("\u0000")
  return createHash("sha256").update(key).digest("hex").slice(0, 16)
}

export async function sendNotificationToTarget(
  payload: NewCommentNotificationPayload,
  target: CommentNotificationTarget,
  config: { gatewayOrigin: string; apiToken: string; siteUrl: string },
  options?: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    idempotencyScope?: string
  }
): Promise<boolean> {
  const fetchImpl = options?.fetchImpl ?? fetch
  const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS
  const endpoint = `${config.gatewayOrigin}/v1/bots/${encodeURIComponent(target.botId)}/messages`
  const text = formatCommentNotificationText(payload, config.siteUrl)

  const body: Record<string, unknown> = {
    scene: target.scene,
    targetId: target.targetId,
    message: {
      type: "text",
      text,
    },
  }
  if (target.threadId !== undefined) {
    body.threadId = target.threadId
  }

  const rawKey = options?.idempotencyScope
    ? `blog-comment-${payload.commentId}-${targetDedupeSuffix(target)}`
    : `blog-comment-${payload.commentId}`
  const idempotencyKey = rawKey.slice(0, 128)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json; charset=utf-8",
        "Idempotency-Key": idempotencyKey,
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

export async function notifyNewComment(
  payload: NewCommentNotificationPayload,
  options?: {
    env?: Record<string, string | undefined>
    fetchImpl?: typeof fetch
    timeoutMs?: number
    loadSubscriptions?: typeof listEnabledSubscriptions
  }
): Promise<boolean> {
  const env = options?.env ?? process.env
  const base = resolveCommentNotificationBase(env)
  if (!base) return false

  const targets: CommentNotificationTarget[] = []
  const seen = new Set<string>()

  const addTarget = (t: CommentNotificationTarget | null) => {
    if (!t) return
    const key = [t.botId, t.scene, t.targetId, t.threadId ?? 0].join("\u0000")
    if (seen.has(key)) return
    seen.add(key)
    targets.push(t)
  }

  const envTarget = resolveEnvTarget(env)
  if (envTarget) addTarget(envTarget)

  const loadSubscriptions =
    options?.loadSubscriptions ?? listEnabledSubscriptions
  try {
    const subs = await loadSubscriptions()
    for (const sub of subs) {
      addTarget(normalizeDbTarget(sub))
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown_error"
    console.error(`[comment-notify] failed to load subscriptions: ${reason}`)
  }

  if (targets.length === 0) return false

  const results = await Promise.all(
    targets.map((target, index) =>
      sendNotificationToTarget(payload, target, base, {
        fetchImpl: options?.fetchImpl,
        timeoutMs: options?.timeoutMs,
        // Legacy single-target env-only deployments keep the original key format;
        // any multi-target fan-out gets per-target keys to avoid gateway 409 conflicts.
        idempotencyScope:
          targets.length > 1 || index > 0 ? `fanout` : undefined,
      })
    )
  )

  return results.some(Boolean)
}

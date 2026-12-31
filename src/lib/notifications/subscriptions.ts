import { prisma } from "@/lib/prisma"

export const SUBSCRIPTION_SCENES = [
  "c2c",
  "group",
  "channel",
  "channelDm",
] as const

export type SubscriptionScene = (typeof SUBSCRIPTION_SCENES)[number]

export type SubscriptionTarget = {
  botId: string
  scene: SubscriptionScene
  targetId: string
  threadId: number
}

const MAX_BOT_ID = 128
const MAX_TARGET_ID = 512

export function isSubscriptionScene(value: string): value is SubscriptionScene {
  return (SUBSCRIPTION_SCENES as readonly string[]).includes(value)
}

export function normalizeSubscriptionTarget(input: {
  botId: string
  scene: string
  targetId: string
  threadId?: number | null
}): SubscriptionTarget {
  const botId = input.botId.trim()
  const scene = input.scene.trim()
  const targetId = input.targetId.trim()
  const threadId = input.threadId ?? 0

  if (!botId || botId.length > MAX_BOT_ID || /[\s/]/.test(botId)) {
    throw new Error("INVALID_BOT_ID")
  }
  if (!isSubscriptionScene(scene)) {
    throw new Error("INVALID_SCENE")
  }
  if (!targetId || targetId.length > MAX_TARGET_ID || /[\r\n]/.test(targetId)) {
    throw new Error("INVALID_TARGET_ID")
  }
  if (
    !Number.isInteger(threadId) ||
    threadId < 0 ||
    (threadId > 0 && scene !== "c2c" && scene !== "group")
  ) {
    throw new Error("INVALID_THREAD_ID")
  }

  return { botId, scene, targetId, threadId }
}

export async function bindSubscription(
  input: SubscriptionTarget & { label?: string | null }
): Promise<void> {
  const target = normalizeSubscriptionTarget(input)
  const label = input.label?.trim().slice(0, 120) || null
  await prisma.commentPushSubscription.upsert({
    where: { botId_scene_targetId_threadId: target },
    create: { ...target, enabled: true, label },
    update: { enabled: true, ...(label ? { label } : {}) },
  })
}

export async function unbindSubscription(
  input: SubscriptionTarget
): Promise<boolean> {
  const target = normalizeSubscriptionTarget(input)
  const result = await prisma.commentPushSubscription.deleteMany({
    where: target,
  })
  return result.count > 0
}

export async function findSubscription(
  input: SubscriptionTarget
): Promise<{ enabled: boolean; label: string | null } | null> {
  const target = normalizeSubscriptionTarget(input)
  const row = await prisma.commentPushSubscription.findUnique({
    where: { botId_scene_targetId_threadId: target },
    select: { enabled: true, label: true },
  })
  return row
}

export async function listEnabledSubscriptions(): Promise<
  SubscriptionTarget[]
> {
  const rows = await prisma.commentPushSubscription.findMany({
    where: { enabled: true },
    select: { botId: true, scene: true, targetId: true, threadId: true },
  })
  return rows
    .filter((row): row is SubscriptionTarget => isSubscriptionScene(row.scene))
    .map((row) => ({
      botId: row.botId,
      scene: row.scene,
      targetId: row.targetId,
      threadId: row.threadId,
    }))
}

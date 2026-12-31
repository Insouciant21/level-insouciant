import { beforeEach, describe, expect, it, vi } from "vitest"

import { handleGatewayEvent } from "@/lib/notifications/gateway-command"
import {
  bindSubscription,
  findSubscription,
  unbindSubscription,
} from "@/lib/notifications/subscriptions"

vi.mock("@/lib/notifications/subscriptions", () => ({
  bindSubscription: vi.fn(),
  unbindSubscription: vi.fn(),
  findSubscription: vi.fn(),
  isSubscriptionScene: (v: string) =>
    ["c2c", "group", "channel", "channelDm"].includes(v),
}))

function makeEventEnvelope(overrides?: {
  botId?: string
  scene?: string
  targetId?: string
  threadId?: number
  command?: { name: string; matchedRoute: string } | null
  text?: string
  type?: string
}) {
  const conversation: Record<string, unknown> = {
    id: overrides?.targetId ?? "tg-chat-100",
  }
  if (overrides?.threadId !== undefined) {
    conversation.threadId = overrides.threadId
  }
  return {
    version: 1,
    type: "event",
    bot: { id: overrides?.botId ?? "indev-tg", platform: "telegram" },
    event: {
      type: overrides?.type ?? "message.created",
      scene: overrides?.scene ?? "c2c",
      conversation,
      text: overrides?.text ?? "/blog bind",
      command:
        overrides?.command !== undefined
          ? overrides.command
          : { name: "bind", matchedRoute: "/blog" },
    },
  }
}

describe("handleGatewayEvent (/blog command group)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(bindSubscription).mockResolvedValue(undefined)
    vi.mocked(unbindSubscription).mockResolvedValue(true)
    vi.mocked(findSubscription).mockResolvedValue({
      enabled: true,
      label: null,
    })
  })

  it("binds current conversation via /blog bind", async () => {
    const res = await handleGatewayEvent(makeEventEnvelope())
    expect(res.status).toBe(200)
    expect(res.body.action).toBe("reply")
    if (res.body.action === "reply") {
      expect(res.body.messages[0].text).toContain("绑定成功")
    }
    expect(bindSubscription).toHaveBeenCalledWith({
      botId: "indev-tg",
      scene: "c2c",
      targetId: "tg-chat-100",
      threadId: 0,
    })
  })

  it("supports group scene and Telegram threadId", async () => {
    await handleGatewayEvent(
      makeEventEnvelope({
        botId: "indev",
        scene: "group",
        targetId: "group_openid_xyz",
        threadId: 42,
        command: { name: "bind", matchedRoute: "/blog" },
      })
    )
    expect(bindSubscription).toHaveBeenCalledWith({
      botId: "indev",
      scene: "group",
      targetId: "group_openid_xyz",
      threadId: 42,
    })
  })

  it("does NOT intercept commands routed to other workers (e.g. arconline /bind)", async () => {
    const res = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "bind", matchedRoute: "/bind" },
      })
    )
    expect(res.body).toEqual({ action: "ignore" })
    expect(bindSubscription).not.toHaveBeenCalled()
  })

  it("unbinds and reports status", async () => {
    const unbindRes = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "unbind", matchedRoute: "/blog" },
      })
    )
    expect(unbindSubscription).toHaveBeenCalled()
    if (unbindRes.body.action === "reply") {
      expect(unbindRes.body.messages[0].text).toContain("已解绑")
    }

    const statusRes = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "status", matchedRoute: "/blog" },
      })
    )
    if (statusRes.body.action === "reply") {
      expect(statusRes.body.messages[0].text).toContain("已订阅")
    }
  })

  it("ignores non-message.created events and unknown commands", async () => {
    const res = await handleGatewayEvent(
      makeEventEnvelope({ type: "interaction.created" })
    )
    expect(res.body).toEqual({ action: "ignore" })

    const unknown = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "b50", matchedRoute: "/blog" },
      })
    )
    expect(unknown.body.action).toBe("reply")
    expect(bindSubscription).not.toHaveBeenCalled()
  })
})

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
  command?: {
    name: string
    matchedRoute: string
    rawArgs?: string
    args?: string[]
  } | null
  text?: string
  type?: string
}) {
  const conversation: Record<string, unknown> = {
    id: overrides?.targetId ?? "tg-chat-100",
  }
  if (overrides?.threadId !== undefined) {
    conversation.threadId = overrides.threadId
  }
  const cmd = overrides?.command !== undefined ? overrides.command : null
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
          ? cmd
            ? {
                name: cmd.name,
                matchedRoute: cmd.matchedRoute,
                rawArgs: cmd.rawArgs ?? "",
                args: cmd.args ?? [],
              }
            : null
          : { name: "bind", matchedRoute: "/blog", rawArgs: "", args: [] },
    },
  }
}

describe("handleGatewayEvent (/blog command group with pairing codes)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(bindSubscription).mockResolvedValue(undefined)
    vi.mocked(unbindSubscription).mockResolvedValue(true)
    vi.mocked(findSubscription).mockResolvedValue({
      enabled: true,
      label: null,
    })
  })

  it("does NOT bind when /blog bind has no pairing code", async () => {
    const consumeCode = vi.fn()
    const res = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "bind", matchedRoute: "/blog", rawArgs: "" },
      }),
      { consumeCode }
    )
    expect(res.status).toBe(200)
    if (res.body.action === "reply") {
      expect(res.body.messages[0].text).toContain("配对码")
      expect(res.body.messages[0].text).toContain("/admin/comments")
    }
    expect(consumeCode).not.toHaveBeenCalled()
    expect(bindSubscription).not.toHaveBeenCalled()
  })

  it("binds when pairing code is valid", async () => {
    const consumeCode = vi.fn().mockResolvedValue(true)
    const res = await handleGatewayEvent(
      makeEventEnvelope({
        command: {
          name: "bind",
          matchedRoute: "/blog",
          rawArgs: "ABCD2345",
          args: ["ABCD2345"],
        },
      }),
      { consumeCode }
    )
    expect(consumeCode).toHaveBeenCalledWith("ABCD2345")
    expect(bindSubscription).toHaveBeenCalledWith({
      botId: "indev-tg",
      scene: "c2c",
      targetId: "tg-chat-100",
      threadId: 0,
    })
    if (res.body.action === "reply") {
      expect(res.body.messages[0].text).toContain("绑定成功")
    }
  })

  it("rejects invalid/expired/reused pairing codes", async () => {
    const consumeCode = vi.fn().mockResolvedValue(false)
    const res = await handleGatewayEvent(
      makeEventEnvelope({
        command: {
          name: "bind",
          matchedRoute: "/blog",
          rawArgs: "EXPIRED1",
          args: ["EXPIRED1"],
        },
      }),
      { consumeCode }
    )
    expect(bindSubscription).not.toHaveBeenCalled()
    if (res.body.action === "reply") {
      expect(res.body.messages[0].text).toContain("无效")
    }
  })

  it("supports group scene and Telegram threadId when code is valid", async () => {
    const consumeCode = vi.fn().mockResolvedValue(true)
    await handleGatewayEvent(
      makeEventEnvelope({
        botId: "indev",
        scene: "group",
        targetId: "group_openid_xyz",
        command: {
          name: "bind",
          matchedRoute: "/blog",
          rawArgs: "ABCD2345",
        },
      }),
      { consumeCode }
    )
    expect(bindSubscription).toHaveBeenCalledWith({
      botId: "indev",
      scene: "group",
      targetId: "group_openid_xyz",
      threadId: 0,
    })
  })

  it("does NOT intercept commands routed to other workers (e.g. arconline /bind)", async () => {
    const consumeCode = vi.fn()
    const res = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "bind", matchedRoute: "/bind" },
      }),
      { consumeCode }
    )
    expect(res.body).toEqual({ action: "ignore" })
    expect(bindSubscription).not.toHaveBeenCalled()
  })

  it("allows unbind in direct chats without code, but requires code in groups", async () => {
    const consumeCode = vi.fn().mockResolvedValue(true)
    // DM unbind: no code needed
    await handleGatewayEvent(
      makeEventEnvelope({
        scene: "c2c",
        command: { name: "unbind", matchedRoute: "/blog", rawArgs: "" },
      }),
      { consumeCode }
    )
    expect(unbindSubscription).toHaveBeenCalledTimes(1)
    expect(consumeCode).not.toHaveBeenCalled()

    // Group unbind without code: rejected
    const groupNoCode = await handleGatewayEvent(
      makeEventEnvelope({
        scene: "group",
        command: { name: "unbind", matchedRoute: "/blog", rawArgs: "" },
      }),
      { consumeCode }
    )
    expect(unbindSubscription).toHaveBeenCalledTimes(1)
    if (groupNoCode.body.action === "reply") {
      expect(groupNoCode.body.messages[0].text).toContain("群聊解绑需要")
    }

    // Group unbind with valid code: allowed
    await handleGatewayEvent(
      makeEventEnvelope({
        scene: "group",
        command: {
          name: "unbind",
          matchedRoute: "/blog",
          rawArgs: "ABCD2345",
        },
      }),
      { consumeCode }
    )
    expect(unbindSubscription).toHaveBeenCalledTimes(2)
    expect(consumeCode).toHaveBeenCalledWith("ABCD2345")
  })

  it("reports status and handles unknown commands as help", async () => {
    const statusRes = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "status", matchedRoute: "/blog" },
      })
    )
    if (statusRes.body.action === "reply") {
      expect(statusRes.body.messages[0].text).toContain("已订阅")
    }

    const unknown = await handleGatewayEvent(
      makeEventEnvelope({
        command: { name: "foo", matchedRoute: "/blog" },
      })
    )
    expect(unknown.body.action).toBe("reply")
    expect(bindSubscription).not.toHaveBeenCalled()
  })

  it("supports text fallback /blog bind CODE when command is null", async () => {
    const consumeCode = vi.fn().mockResolvedValue(true)
    await handleGatewayEvent(
      makeEventEnvelope({
        command: null,
        text: "/blog bind WXYZ6789",
      }),
      { consumeCode }
    )
    expect(consumeCode).toHaveBeenCalledWith("WXYZ6789")
    expect(bindSubscription).toHaveBeenCalled()
  })
})

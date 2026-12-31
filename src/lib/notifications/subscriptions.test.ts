import { describe, expect, it } from "vitest"

import { normalizeSubscriptionTarget } from "@/lib/notifications/subscriptions"

describe("normalizeSubscriptionTarget", () => {
  it("normalizes valid c2c and group targets and defaults threadId to 0", () => {
    expect(
      normalizeSubscriptionTarget({
        botId: " indev-tg ",
        scene: "c2c",
        targetId: " 123456789 ",
      })
    ).toEqual({
      botId: "indev-tg",
      scene: "c2c",
      targetId: "123456789",
      threadId: 0,
    })
  })

  it("rejects invalid botId, scene, targetId, or threadId values", () => {
    expect(() =>
      normalizeSubscriptionTarget({ botId: "", scene: "c2c", targetId: "1" })
    ).toThrow()
    expect(() =>
      normalizeSubscriptionTarget({
        botId: "bad/bot",
        scene: "c2c",
        targetId: "1",
      })
    ).toThrow()
    expect(() =>
      normalizeSubscriptionTarget({
        botId: "indev",
        scene: "unknown",
        targetId: "1",
      })
    ).toThrow()
    expect(() =>
      normalizeSubscriptionTarget({
        botId: "indev",
        scene: "c2c",
        targetId: "",
      })
    ).toThrow()
    expect(() =>
      normalizeSubscriptionTarget({
        botId: "indev",
        scene: "channel",
        targetId: "1",
        threadId: 5,
      })
    ).toThrow()
  })
})

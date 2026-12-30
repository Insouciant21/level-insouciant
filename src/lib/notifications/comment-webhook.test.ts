import { describe, expect, it, vi } from "vitest"

import {
  formatCommentNotificationText,
  notifyNewComment,
  resolveCommentNotificationConfig,
} from "@/lib/notifications/comment-webhook"

const samplePayload = {
  commentId: "cmt_123",
  articleSlug: "hello-world",
  articleTitle: "测试文章",
  authorName: "访客甲",
  content: "写得很清楚，感谢分享！",
  parentId: null,
}

describe("comment notification (Bot Gateway Protocol v1)", () => {
  it("returns null when required env vars are missing or URL scheme is unsafe", () => {
    expect(resolveCommentNotificationConfig({})).toBeNull()
    expect(
      resolveCommentNotificationConfig({
        BOT_GATEWAY_URL: "ftp://bot.example.com",
        BOT_GATEWAY_API_TOKEN: "tok_test",
        BOT_GATEWAY_BOT_ID: "tg-main",
        BOT_GATEWAY_TARGET_ID: "12345",
      })
    ).toBeNull()
  })

  it("sends Protocol v1 proactive text message with Bearer token and Idempotency-Key", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true, messageId: "m1" }), {
          status: 200,
        })
      )

    const ok = await notifyNewComment(
      { ...samplePayload, parentId: "cmt_parent" },
      {
        env: {
          BOT_GATEWAY_URL: "https://bot.example.com/ignored-path",
          BOT_GATEWAY_API_TOKEN: "gw_token_demo",
          BOT_GATEWAY_BOT_ID: "tg-main",
          BOT_GATEWAY_TARGET_ID: "987654321",
          BOT_GATEWAY_SCENE: "group",
          BOT_GATEWAY_THREAD_ID: "42",
          SITE_URL: "https://blog.example.com",
        },
        fetchImpl: fetchMock,
      }
    )

    expect(ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("https://bot.example.com/v1/bots/tg-main/messages")
    expect(init?.method).toBe("POST")
    expect(init?.headers).toEqual({
      Authorization: "Bearer gw_token_demo",
      "Content-Type": "application/json; charset=utf-8",
      "Idempotency-Key": "blog-comment-cmt_123",
    })

    const sentBody = JSON.parse(String(init?.body))
    expect(sentBody).toEqual({
      scene: "group",
      targetId: "987654321",
      threadId: 42,
      message: {
        type: "text",
        text: formatCommentNotificationText(
          { ...samplePayload, parentId: "cmt_parent" },
          "https://blog.example.com"
        ),
      },
    })
    expect(sentBody.message.text).toContain("[新评论回复] 测试文章")
    expect(sentBody.message.text).toContain(
      "https://blog.example.com/articles/hello-world#article-comment"
    )
  })

  it("handles HTTP errors and network failures safely without throwing", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const errFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("err", { status: 502 }))
      const env = {
        BOT_GATEWAY_URL: "https://bot.example.com",
        BOT_GATEWAY_API_TOKEN: "gw_token_demo",
        BOT_GATEWAY_BOT_ID: "tg-main",
        BOT_GATEWAY_TARGET_ID: "987654321",
      }
      expect(
        await notifyNewComment(samplePayload, { env, fetchImpl: errFetch })
      ).toBe(false)

      const netFetch = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("ECONNREFUSED"))
      expect(
        await notifyNewComment(samplePayload, { env, fetchImpl: netFetch })
      ).toBe(false)
    } finally {
      consoleSpy.mockRestore()
    }
  })
})

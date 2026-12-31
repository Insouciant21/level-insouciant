import { beforeEach, describe, expect, it, vi } from "vitest"

import { GET, POST } from "@/pages/api/admin/comment-notifications"
import { getCurrentAdmin } from "@/lib/auth"
import { issueCommentBindCode } from "@/lib/notifications/bind-codes"
import {
  deleteSubscriptionById,
  listSubscriptionsForAdmin,
} from "@/lib/notifications/subscriptions"

vi.mock("@/lib/auth", () => ({ getCurrentAdmin: vi.fn() }))
vi.mock("@/lib/notifications/bind-codes", () => ({
  issueCommentBindCode: vi.fn(),
}))
vi.mock("@/lib/notifications/subscriptions", () => ({
  deleteSubscriptionById: vi.fn(),
  listSubscriptionsForAdmin: vi.fn(),
}))

describe("/api/admin/comment-notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getCurrentAdmin).mockResolvedValue({ id: "a1" } as never)
  })

  it("rejects non-admin callers with 401", async () => {
    vi.mocked(getCurrentAdmin).mockResolvedValue(null)
    expect((await GET()).status).toBe(401)
    expect(
      (
        await POST({
          request: new Request(
            "https://blog.moeblue.top/api/admin/comment-notifications",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "issue-code" }),
            }
          ),
        })
      ).status
    ).toBe(401)
    expect(issueCommentBindCode).not.toHaveBeenCalled()
  })

  it("issues one-time pairing code for admin", async () => {
    vi.mocked(issueCommentBindCode).mockResolvedValue({
      code: "ABCD2345",
      expiresAt: "2026-12-31T12:00:00.000Z",
    })
    const res = await POST({
      request: new Request(
        "https://blog.moeblue.top/api/admin/comment-notifications",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "issue-code" }),
        }
      ),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      code: "ABCD2345",
      expiresAt: "2026-12-31T12:00:00.000Z",
    })
    expect(res.headers.get("cache-control")).toContain("no-store")
  })

  it("revokes subscription by id", async () => {
    vi.mocked(deleteSubscriptionById).mockResolvedValue(true)
    vi.mocked(listSubscriptionsForAdmin).mockResolvedValue([])
    const res = await POST({
      request: new Request(
        "https://blog.moeblue.top/api/admin/comment-notifications",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "revoke-subscription",
            subscriptionId: "sub-1",
          }),
        }
      ),
    })
    expect(res.status).toBe(200)
    expect(deleteSubscriptionById).toHaveBeenCalledWith("sub-1")
  })
})

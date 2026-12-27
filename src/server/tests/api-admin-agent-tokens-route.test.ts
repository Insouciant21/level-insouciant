import { beforeEach, describe, expect, it, vi } from "vitest"

import { getCurrentAdmin } from "@/lib/auth"
import { issueAgentToken, updateAgentToken } from "@/lib/agent-tokens"
import { PATCH, POST } from "@/pages/api/admin/agent-tokens"

vi.mock("@/lib/auth", () => ({
  getCurrentAdmin: vi.fn(),
}))

vi.mock("@/lib/agent-tokens", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent-tokens")>()
  return {
    ...actual,
    issueAgentToken: vi.fn(),
    listAgentTokens: vi.fn(),
    revokeAgentToken: vi.fn(),
    updateAgentToken: vi.fn(),
  }
})

const admin = { id: "admin-1", role: "ADMIN" }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getCurrentAdmin).mockResolvedValue(admin as never)
})

describe("POST /api/admin/agent-tokens", () => {
  it("passes custom days or null (never-expiring) when creating a token", async () => {
    vi.mocked(issueAgentToken).mockResolvedValue("li_secret")

    const response = await POST({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "POST",
        body: JSON.stringify({
          name: "ChatGPT",
          access: "PUBLISH",
          days: 180,
        }),
      }),
    })

    expect(response.status).toBe(201)
    expect(issueAgentToken).toHaveBeenCalledWith("admin-1", {
      name: "ChatGPT",
      access: "PUBLISH",
      days: 180,
    })

    const neverResponse = await POST({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "POST",
        body: JSON.stringify({
          name: "Permanent",
          access: "READ",
          days: null,
        }),
      }),
    })

    expect(neverResponse.status).toBe(201)
    expect(issueAgentToken).toHaveBeenLastCalledWith("admin-1", {
      name: "Permanent",
      access: "READ",
      days: null,
    })
  })
})

describe("PATCH /api/admin/agent-tokens", () => {
  it("requires an administrator", async () => {
    vi.mocked(getCurrentAdmin).mockResolvedValue(null)

    const response = await PATCH({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "PATCH",
        body: JSON.stringify({ id: "tok-1", access: "PUBLISH" }),
      }),
    })

    expect(response.status).toBe(401)
    expect(updateAgentToken).not.toHaveBeenCalled()
  })

  it("rejects empty or invalid updates", async () => {
    const response = await PATCH({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "PATCH",
        body: JSON.stringify({ id: "tok-1" }),
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "INVALID_TOKEN_SETTINGS" })
  })

  it("returns 404 when the token does not exist and 409 when revoked", async () => {
    vi.mocked(updateAgentToken).mockResolvedValueOnce({ status: "not_found" })
    const missing = await PATCH({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "PATCH",
        body: JSON.stringify({ id: "tok-1", access: "READ" }),
      }),
    })
    expect(missing.status).toBe(404)

    vi.mocked(updateAgentToken).mockResolvedValueOnce({ status: "revoked" })
    const revoked = await PATCH({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "PATCH",
        body: JSON.stringify({ id: "tok-1", days: 30 }),
      }),
    })
    expect(revoked.status).toBe(409)
    expect(await revoked.json()).toEqual({ error: "TOKEN_REVOKED" })
  })

  it("updates permission and validity days", async () => {
    const updated = {
      id: "tok-1",
      name: "ChatGPT",
      access: "PUBLISH",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2027-03-04T00:00:00.000Z",
      revokedAt: null,
    }
    vi.mocked(updateAgentToken).mockResolvedValueOnce({
      status: "updated",
      token: updated as never,
    })

    const response = await PATCH({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "PATCH",
        body: JSON.stringify({ id: "tok-1", access: "PUBLISH", days: 90 }),
      }),
    })

    expect(response.status).toBe(200)
    expect(updateAgentToken).toHaveBeenCalledWith("admin-1", {
      id: "tok-1",
      access: "PUBLISH",
      days: 90,
    })
    expect(await response.json()).toEqual(updated)

    const permanent = { ...updated, expiresAt: null }
    vi.mocked(updateAgentToken).mockResolvedValueOnce({
      status: "updated",
      token: permanent as never,
    })
    const neverResponse = await PATCH({
      request: new Request("http://localhost/api/admin/agent-tokens", {
        method: "PATCH",
        body: JSON.stringify({ id: "tok-1", days: null }),
      }),
    })
    expect(neverResponse.status).toBe(200)
    expect(updateAgentToken).toHaveBeenLastCalledWith("admin-1", {
      id: "tok-1",
      days: null,
    })
    expect(await neverResponse.json()).toEqual(permanent)
  })
})

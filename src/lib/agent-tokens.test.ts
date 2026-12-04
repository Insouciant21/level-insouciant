import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { prisma } from "@/lib/prisma"
import {
  issueAgentToken,
  tokenSettings,
  tokenUpdateSettings,
  updateAgentToken,
} from "@/lib/agent-tokens"

vi.mock("@/lib/prisma", () => ({
  prisma: {
    agentToken: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-04T00:00:00.000Z"))
})

afterEach(() => {
  vi.useRealTimers()
})

describe("agent tokens service", () => {
  it("validates token creation and update settings", () => {
    expect(
      tokenSettings.safeParse({ name: "ChatGPT", access: "DRAFT", days: 30 })
        .success
    ).toBe(true)
    expect(
      tokenSettings.safeParse({ name: "ChatGPT", access: "DRAFT", days: 400 })
        .success
    ).toBe(false)

    expect(tokenUpdateSettings.safeParse({ id: "tok-1" }).success).toBe(false)
    expect(
      tokenUpdateSettings.safeParse({ id: "tok-1", access: "PUBLISH" }).success
    ).toBe(true)
    expect(
      tokenUpdateSettings.safeParse({ id: "tok-1", days: 180 }).success
    ).toBe(true)
  })

  it("issues a token using the requested validity days", async () => {
    vi.mocked(prisma.agentToken.create).mockResolvedValue({} as never)

    const secret = await issueAgentToken("admin-1", {
      name: "ChatGPT",
      access: "PUBLISH",
      days: 30,
    })

    expect(secret).toMatch(/^li_[A-Za-z0-9_-]{43}$/)
    expect(prisma.agentToken.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ownerId: "admin-1",
        name: "ChatGPT",
        access: "PUBLISH",
        expiresAt: new Date("2027-01-03T00:00:00.000Z"),
      }),
    })
  })

  it("updates access and expiration for an active token", async () => {
    const updated = {
      id: "tok-1",
      name: "ChatGPT",
      access: "PUBLISH",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      expiresAt: new Date("2027-03-04T00:00:00.000Z"),
      revokedAt: null,
    }
    vi.mocked(prisma.agentToken.findFirst).mockResolvedValue({
      id: "tok-1",
      revokedAt: null,
    } as never)
    vi.mocked(prisma.agentToken.update).mockResolvedValue(updated as never)

    const result = await updateAgentToken("admin-1", {
      id: "tok-1",
      access: "PUBLISH",
      days: 90,
    })

    expect(prisma.agentToken.update).toHaveBeenCalledWith({
      where: { id: "tok-1" },
      data: {
        access: "PUBLISH",
        expiresAt: new Date("2027-03-04T00:00:00.000Z"),
      },
      select: {
        id: true,
        name: true,
        access: true,
        createdAt: true,
        expiresAt: true,
        revokedAt: true,
      },
    })
    expect(result).toEqual({ status: "updated", token: updated })
  })

  it("rejects updates for missing or revoked tokens", async () => {
    vi.mocked(prisma.agentToken.findFirst).mockResolvedValueOnce(null)
    await expect(
      updateAgentToken("admin-1", { id: "missing", access: "READ" })
    ).resolves.toEqual({ status: "not_found" })

    vi.mocked(prisma.agentToken.findFirst).mockResolvedValueOnce({
      id: "tok-1",
      revokedAt: new Date("2026-12-02T00:00:00.000Z"),
    } as never)
    await expect(
      updateAgentToken("admin-1", { id: "tok-1", access: "READ" })
    ).resolves.toEqual({ status: "revoked" })
    expect(prisma.agentToken.update).not.toHaveBeenCalled()
  })
})

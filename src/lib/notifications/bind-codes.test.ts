import { describe, expect, it, vi, beforeEach } from "vitest"

import {
  consumeCommentBindCode,
  hashBindCode,
  normalizeBindCodeInput,
} from "@/lib/notifications/bind-codes"
import { prisma } from "@/lib/prisma"

vi.mock("@/lib/prisma", () => ({
  prisma: {
    commentBindCode: {
      updateMany: vi.fn(),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}))

describe("bind-codes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("normalizes case, spaces, and hyphens, rejects invalid characters/length", () => {
    expect(normalizeBindCodeInput(" abcd-2345 ")).toBe("ABCD2345")
    expect(normalizeBindCodeInput("ABCD 2345")).toBe("ABCD2345")
    expect(normalizeBindCodeInput("abcd234")).toBeNull()
    expect(normalizeBindCodeInput("OOOO1111")).toBeNull() // O, 0, 1, I excluded from alphabet
    expect(normalizeBindCodeInput("")).toBeNull()
  })

  it("atomically marks unused unexpired codes as used", async () => {
    vi.mocked(prisma.commentBindCode.updateMany).mockResolvedValue({ count: 1 })
    const ok = await consumeCommentBindCode("ABCD2345")
    expect(ok).toBe(true)
    expect(prisma.commentBindCode.updateMany).toHaveBeenCalledWith({
      where: {
        codeHash: hashBindCode("ABCD2345"),
        usedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { usedAt: expect.any(Date) },
    })

    vi.mocked(prisma.commentBindCode.updateMany).mockResolvedValue({ count: 0 })
    expect(await consumeCommentBindCode("ABCD2345")).toBe(false)
    expect(await consumeCommentBindCode("bad")).toBe(false)
  })
})

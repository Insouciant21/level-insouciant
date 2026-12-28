import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ getCurrentUser: vi.fn() }))
vi.mock("@/lib/auth", () => ({ getCurrentUser: mocks.getCurrentUser }))

import {
  requireActionAdmin,
  requireActionUser,
} from "@/server/actions/action-guards"

describe("action guards", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("throws UNAUTHORIZED when unauthenticated", async () => {
    mocks.getCurrentUser.mockResolvedValue(null)
    await expect(requireActionUser()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: "UNAUTHORIZED",
      status: 401,
    })
    await expect(requireActionAdmin()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
  })

  it("throws FORBIDDEN when non-admin calls admin guard", async () => {
    mocks.getCurrentUser.mockResolvedValue({ id: "u1", role: "USER" })
    await expect(requireActionAdmin()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "FORBIDDEN",
      status: 403,
    })
    await expect(requireActionUser()).resolves.toMatchObject({ id: "u1" })
  })

  it("returns the admin user for admin guard", async () => {
    const admin = { id: "a1", role: "ADMIN" }
    mocks.getCurrentUser.mockResolvedValue(admin)
    await expect(requireActionAdmin()).resolves.toBe(admin)
  })
})

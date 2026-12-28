import { beforeEach, describe, expect, it, vi } from "vitest"
import { ActionError } from "astro:actions"

const mocks = vi.hoisted(() => ({
  userLoginAction: vi.fn(),
  logoutAction: vi.fn(),
}))

vi.mock("@/server/actions/actions-auth", () => ({
  userLoginAction: mocks.userLoginAction,
  adminLoginAction: vi.fn(),
  userRegisterAction: vi.fn(),
  logoutAction: mocks.logoutAction,
}))

import { server } from "@/actions/index"
import { HttpSignal } from "@/server/request-context"

describe("src/actions formAction wrapper", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("converts successful undefined return into empty data object", async () => {
    mocks.logoutAction.mockResolvedValue(undefined)
    const result = await server.logoutAction(new FormData())
    expect(result).toEqual({ data: {}, error: undefined })
  })

  it("passes safe form error keys through", async () => {
    mocks.userLoginAction.mockRejectedValue(
      new ActionError({ code: "UNAUTHORIZED", message: "INVALID_CREDENTIALS" })
    )
    const result = await server.userLoginAction(new FormData())
    expect(result.error).toBeInstanceOf(ActionError)
    expect(result.error?.message).toBe("INVALID_CREDENTIALS")
    expect(result.error?.code).toBe("UNAUTHORIZED")
  })

  it("keeps Astro body-size and media-type errors intact", async () => {
    mocks.userLoginAction.mockRejectedValue(
      new ActionError({
        code: "CONTENT_TOO_LARGE",
        message: "Request body exceeds 10485760 bytes",
      })
    )
    const result = await server.userLoginAction(new FormData())
    expect(result.error?.code).toBe("CONTENT_TOO_LARGE")
    expect(result.error?.status).toBe(413)
  })

  it("sanitizes non-whitelist ActionError messages (e.g. Zod issues or DB detail)", async () => {
    mocks.userLoginAction.mockRejectedValue(
      new ActionError({
        code: "BAD_REQUEST",
        message: "Failed to validate: secret field db_column",
      })
    )
    const result = await server.userLoginAction(new FormData())
    expect(result.error?.message).toBe("INTERNAL_ERROR")
    expect(result.error?.code).toBe("INTERNAL_SERVER_ERROR")
  })

  it("masks unexpected non-ActionError exceptions without leaking messages", async () => {
    mocks.userLoginAction.mockRejectedValue(
      new Error("Prisma P2002 Unique constraint failed on `users_email_key`")
    )
    const result = await server.userLoginAction(new FormData())
    expect(result.error?.message).toBe("INTERNAL_ERROR")
    expect(result.error?.status).toBe(500)
  })

  it("converts legacy HttpSignal redirects into safe redirectTo data", async () => {
    mocks.userLoginAction.mockRejectedValue(
      new HttpSignal(303, "//evil.example")
    )
    const result = await server.userLoginAction(new FormData())
    expect(result.data).toEqual({ redirectTo: "/" })
    expect(result.error).toBeUndefined()
  })
})

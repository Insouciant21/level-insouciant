import { CredentialsSignin } from "@auth/core/errors"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  signIn: vi.fn(),
  signOut: vi.fn(),
  isAuthStorageEnabled: vi.fn(() => true),
  registerPasswordUser: vi.fn(),
}))

vi.mock("@/auth", () => ({
  signIn: mocks.signIn,
  signOut: mocks.signOut,
}))

vi.mock("@/lib/auth-credentials", () => ({
  isAuthStorageEnabled: mocks.isAuthStorageEnabled,
  registerPasswordUser: mocks.registerPasswordUser,
}))

import {
  adminLoginAction,
  logoutAction,
  userLoginAction,
  userRegisterAction,
} from "@/server/actions/actions-auth"

function form(entries: Record<string, string>) {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.set(k, v)
  return fd
}

describe("auth form actions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isAuthStorageEnabled.mockReturnValue(true)
    mocks.signIn.mockResolvedValue({ redirectTo: "/" })
    mocks.signOut.mockResolvedValue({ redirectTo: "/" })
  })

  it("userLoginAction returns safe redirectTo without throwing on success", async () => {
    await expect(
      userLoginAction(
        form({
          email: "user@example.com",
          password: "password123",
          redirectTo: "/articles",
        })
      )
    ).resolves.toEqual({ redirectTo: "/articles" })
    expect(mocks.signIn).toHaveBeenCalledWith("credentials", {
      email: "user@example.com",
      password: "password123",
      redirectTo: "/articles",
    })
  })

  it("userLoginAction rejects external redirectTo with fallback '/' and throws INVALID_CREDENTIALS on AuthError", async () => {
    mocks.signIn.mockRejectedValue(new CredentialsSignin())
    await expect(
      userLoginAction(
        form({
          email: "user@example.com",
          password: "wrong-password",
          redirectTo: "//evil.example",
        })
      )
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: "INVALID_CREDENTIALS",
    })
  })

  it("userLoginAction falls back to '/' for external redirectTo on success", async () => {
    await expect(
      userLoginAction(
        form({
          email: "user@example.com",
          password: "password123",
          redirectTo: "https://evil.example/path",
        })
      )
    ).resolves.toEqual({ redirectTo: "/" })
  })

  it("adminLoginAction always returns /admin/dashboard on success", async () => {
    await expect(
      adminLoginAction(
        form({ email: "admin@example.com", password: "password123" })
      )
    ).resolves.toEqual({ redirectTo: "/admin/dashboard" })
  })

  it("userRegisterAction maps domain errors to whitelist keys without leaking raw messages", async () => {
    mocks.registerPasswordUser.mockRejectedValue(
      new Error("Prisma unique constraint failed")
    )
    await expect(
      userRegisterAction(
        form({
          name: "Test",
          email: "user@example.com",
          password: "password123",
        })
      )
    ).rejects.toMatchObject({ message: "INTERNAL_ERROR" })

    mocks.registerPasswordUser.mockRejectedValue(new Error("EMAIL_TAKEN"))
    await expect(
      userRegisterAction(
        form({
          name: "Test",
          email: "user@example.com",
          password: "password123",
        })
      )
    ).rejects.toMatchObject({ message: "EMAIL_TAKEN" })
  })

  it("logoutAction returns redirectTo from signOut", async () => {
    mocks.signOut.mockResolvedValue({ redirectTo: "/" })
    await expect(logoutAction(form({ redirectTo: "/" }))).resolves.toEqual({
      redirectTo: "/",
    })
    expect(mocks.signOut).toHaveBeenCalledWith({ redirectTo: "/" })
  })
})

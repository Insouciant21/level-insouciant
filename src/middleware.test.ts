import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getActionContext: vi.fn(),
}))

vi.mock("astro:actions", () => ({
  getActionContext: mocks.getActionContext,
}))

import { onRequest } from "./middleware"
import { requestContext } from "./server/request-context"

type Handler = (
  context: Record<string, unknown>,
  next: () => Promise<Response>
) => Promise<Response>

const callMiddleware = onRequest as unknown as Handler

function makeContext(url: string, init: RequestInit = {}) {
  const target = new URL(url)
  const request = new Request(target, init)
  const cookies = { set: vi.fn(), delete: vi.fn(), get: vi.fn() }
  const context = {
    request,
    url: target,
    routePattern: target.pathname,
    redirect: (location: string, status = 302) =>
      new Response(null, { status, headers: { location } }),
    rewrite: async (path: string) =>
      new Response(`rewritten:${path}`, { status: 404 }),
    cookies,
  }
  return Object.assign(context, { cookies })
}

describe("middleware form action handling", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getActionContext.mockReturnValue({
      action: undefined,
      setActionResult: vi.fn(),
      serializeActionResult: vi.fn(),
    })
  })

  it("rejects cross-origin POST requests with 403", async () => {
    const ctx = makeContext("http://localhost/login?_action=userLoginAction", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    })
    const next = vi.fn()
    const res = await callMiddleware(ctx, next)
    expect(res.status).toBe(403)
    expect(next).not.toHaveBeenCalled()
  })

  it("runs legacy URL form POST once, returns 303 PRG without calling next, and merges cookies", async () => {
    const body = new URLSearchParams({
      email: "admin@example.test",
      password: "password123",
    })
    const ctx = makeContext("http://localhost/login?_action=userLoginAction", {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    })

    const handler = vi.fn().mockImplementation(async () => {
      // Simulate action setting session cookie via requestContext headers
      requestContext().headers.append(
        "set-cookie",
        "astro-auth.session-token=session-1; Path=/; HttpOnly"
      )
      return { data: { redirectTo: "/articles" }, error: undefined }
    })

    mocks.getActionContext.mockReturnValue({
      action: { calledFrom: "form", name: "userLoginAction", handler },
    })

    const next = vi.fn().mockResolvedValue(new Response("should not render"))
    const res = await callMiddleware(ctx, next)

    expect(handler).toHaveBeenCalledTimes(1)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("/articles")
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect(res.headers.getSetCookie()).toContain(
      "astro-auth.session-token=session-1; Path=/; HttpOnly"
    )
    expect(ctx.cookies.set).not.toHaveBeenCalled()
  })

  it("never re-renders the page on logout via legacy URL (prevents JWT cookie re-issuance)", async () => {
    const ctx = makeContext(
      "http://localhost/admin/dashboard?_action=logoutAction",
      {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "redirectTo=%2F",
      }
    )

    const handler = vi.fn().mockImplementation(async () => {
      requestContext().headers.append(
        "set-cookie",
        "astro-auth.session-token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
      )
      return { data: { redirectTo: "/" }, error: undefined }
    })

    mocks.getActionContext.mockReturnValue({
      action: { calledFrom: "form", name: "logoutAction", handler },
    })

    const next = vi
      .fn()
      // If next() were called, this would simulate auth() re-issuing a fresh cookie.
      .mockImplementation(async () => {
        requestContext().headers.append(
          "set-cookie",
          "astro-auth.session-token=renewed-session; Path=/"
        )
        return new Response("dashboard")
      })

    const res = await callMiddleware(ctx, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toBe(303)
    const cookies = res.headers.getSetCookie()
    expect(cookies).toHaveLength(1)
    expect(cookies[0]).toContain("Max-Age=0")
    expect(
      res.headers.getSetCookie().some((c) => c.includes("renewed-session"))
    ).toBe(false)
  })

  it("passes /forms POST and RPC POST through to next()", async () => {
    mocks.getActionContext.mockReturnValue({
      action: { calledFrom: "form", name: "userLoginAction", handler: vi.fn() },
    })
    const ctxForms = makeContext(
      "http://localhost/forms?_action=userLoginAction",
      {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=a%40b.c",
      }
    )
    const nextForms = vi
      .fn()
      .mockResolvedValue(new Response("forms-endpoint", { status: 303 }))
    const resForms = await callMiddleware(ctxForms, nextForms)
    expect(nextForms).toHaveBeenCalledTimes(1)
    expect(resForms.status).toBe(303)

    mocks.getActionContext.mockReturnValue({
      action: { calledFrom: "rpc", name: "userLoginAction", handler: vi.fn() },
    })
    const ctxRpc = makeContext("http://localhost/_actions/userLoginAction", {
      method: "POST",
      headers: { origin: "http://localhost" },
    })
    const nextRpc = vi.fn().mockResolvedValue(new Response("rpc-result"))
    await callMiddleware(ctxRpc, nextRpc)
    expect(nextRpc).toHaveBeenCalledTimes(1)
  })

  it("handles unknown action names on legacy URLs safely without executing", async () => {
    const handler = vi.fn().mockResolvedValue({
      data: undefined,
      error: { code: "NOT_FOUND", status: 404, message: "Action not found" },
    })
    mocks.getActionContext.mockReturnValue({
      action: { calledFrom: "form", name: "unknownAction", handler },
    })
    const ctx = makeContext("http://localhost/login?_action=unknownAction", {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "",
    })
    const next = vi.fn()
    const res = await callMiddleware(ctx, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toBe(400)
  })

  it("allows HMAC-signed Bot Gateway webhook POSTs without Origin and blocks cross-site ones", async () => {
    const okRes = await callMiddleware(
      makeContext("http://localhost/api/bot/gateway", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: "{}",
      }),
      vi.fn(async () => new Response("ok", { status: 200 }))
    )
    expect(okRes.status).toBe(200)

    const crossOrigin = await callMiddleware(
      makeContext("http://localhost/api/bot/gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: "{}",
      }),
      vi.fn(async () => new Response("ok"))
    )
    expect(crossOrigin.status).toBe(403)

    const secFetchCross = await callMiddleware(
      makeContext("http://localhost/api/bot/gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
        },
        body: "{}",
      }),
      vi.fn(async () => new Response("ok"))
    )
    expect(secFetchCross.status).toBe(403)
  })
})

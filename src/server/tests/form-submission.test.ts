import { describe, expect, it } from "vitest"
import { vi } from "vitest"
import {
  buildFormErrorRedirect,
  readFormDataForOutcome,
  resolveActionResultForForm,
  toFormResponse,
} from "@/server/form-submission"

function form(entries: Record<string, string>) {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.set(k, v)
  return fd
}

describe("resolveActionResultForForm", () => {
  it("redirects successful data via 303 with safe location and no-store", () => {
    const outcome = resolveActionResultForForm({
      actionName: "userLoginAction",
      result: { data: { redirectTo: "/articles?q=1" } },
      formData: new FormData(),
    })
    const response = toFormResponse(outcome)
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/articles?q=1")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
  })

  it("falls back to action landing path on missing or unsafe redirectTo", () => {
    expect(
      toFormResponse(
        resolveActionResultForForm({
          actionName: "updateArticleAction",
          result: { data: { redirectTo: "https://evil.example" } },
          formData: form({ slug: "hello world" }),
        })
      ).headers.get("location")
    ).toBe("/admin/articles/hello%20world/edit")

    expect(
      toFormResponse(
        resolveActionResultForForm({
          actionName: "unknown",
          result: { data: {} },
          formData: new FormData(),
        })
      ).headers.get("location")
    ).toBe("/")
  })

  it("prefers business error keys over status codes (login failure redirects, not 401 page)", () => {
    const outcome = resolveActionResultForForm({
      actionName: "userLoginAction",
      result: {
        error: {
          code: "UNAUTHORIZED",
          status: 401,
          message: "INVALID_CREDENTIALS",
        },
      },
      formData: form({ redirectTo: "/admin" }),
    })
    expect(outcome).toEqual({
      kind: "redirect",
      location: `/login?next=${encodeURIComponent("/admin")}&error=INVALID_CREDENTIALS`,
    })
  })

  it("sanitizes open-redirect redirectTo in login error URLs", () => {
    expect(
      buildFormErrorRedirect(
        "userLoginAction",
        "INVALID_CREDENTIALS",
        form({ redirectTo: "//evil.example" })
      )
    ).toBe("/login?next=%2F&error=INVALID_CREDENTIALS")
    expect(
      buildFormErrorRedirect(
        "userRegisterAction",
        "EMAIL_TAKEN",
        form({ redirectTo: "https://evil.example" })
      )
    ).toBe("/register?next=%2F&error=EMAIL_TAKEN")
  })

  it("routes account errors using accountRole hidden field", () => {
    expect(
      toFormResponse(
        resolveActionResultForForm({
          actionName: "changePasswordAction",
          result: {
            error: {
              code: "BAD_REQUEST",
              status: 400,
              message: "INVALID_CURRENT_PASSWORD",
            },
          },
          formData: form({ accountRole: "ADMIN" }),
        })
      ).headers.get("location")
    ).toBe("/admin/account?error=INVALID_CURRENT_PASSWORD")

    expect(
      toFormResponse(
        resolveActionResultForForm({
          actionName: "changePasswordAction",
          result: {
            error: {
              code: "BAD_REQUEST",
              status: 400,
              message: "INVALID_CURRENT_PASSWORD",
            },
          },
          formData: form({}),
        })
      ).headers.get("location")
    ).toBe("/account?error=INVALID_CURRENT_PASSWORD")
  })

  it("renders 401 login page with back link for unauthenticated protected actions", async () => {
    const response = toFormResponse(
      resolveActionResultForForm({
        actionName: "deleteArticleAction",
        result: {
          error: {
            code: "UNAUTHORIZED",
            status: 401,
            message: "UNAUTHORIZED",
          },
        },
        formData: new FormData(),
      })
    )
    expect(response.status).toBe(401)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    const html = await response.text()
    expect(html).toContain('href="/admin/login"')
    expect(html).not.toContain("UNAUTHORIZED")
  })

  it("renders 403 permission page when non-admin runs admin action", async () => {
    const response = toFormResponse(
      resolveActionResultForForm({
        actionName: "deleteArticleAction",
        result: {
          error: { code: "FORBIDDEN", status: 403, message: "FORBIDDEN" },
        },
        formData: new FormData(),
      })
    )
    expect(response.status).toBe(403)
    expect(await response.text()).toContain("没有操作权限")
  })

  it("never leaks raw exception messages in 500 pages", async () => {
    const raw =
      'PrismaClientKnownRequestError: duplicate key (email="secret@db.internal")'
    const response = toFormResponse(
      resolveActionResultForForm({
        actionName: "userRegisterAction",
        result: {
          error: {
            code: "INTERNAL_SERVER_ERROR",
            status: 500,
            message: raw,
          },
        },
        formData: new FormData(),
      })
    )
    expect(response.status).toBe(500)
    const html = await response.text()
    expect(html).not.toContain("secret@db.internal")
    expect(html).not.toContain("PrismaClient")
    expect(html).toContain('name="robots" content="noindex, nofollow"')
  })

  it("renders readable 413 and 415 pages for body limit and content-type errors", async () => {
    const tooLarge = toFormResponse(
      resolveActionResultForForm({
        actionName: "createArticleAction",
        result: {
          error: {
            code: "CONTENT_TOO_LARGE",
            status: 413,
            message: "Request body exceeds 10485760 bytes",
          },
        },
        formData: new FormData(),
      })
    )
    expect(tooLarge.status).toBe(413)
    expect(await tooLarge.text()).toContain("提交内容过大")

    const badType = toFormResponse(
      resolveActionResultForForm({
        actionName: "createArticleAction",
        result: {
          error: {
            code: "UNSUPPORTED_MEDIA_TYPE",
            status: 415,
            message: "This action only accepts FormData.",
          },
        },
        formData: new FormData(),
      })
    )
    expect(badType.status).toBe(415)
  })

  it("redirects DATABASE_NOT_CONFIGURED via 303 to login/register fallback", () => {
    expect(
      toFormResponse(
        resolveActionResultForForm({
          actionName: "userLoginAction",
          result: {
            error: {
              code: "BAD_REQUEST",
              status: 400,
              message: "DATABASE_NOT_CONFIGURED",
            },
          },
          formData: new FormData(),
        })
      ).headers.get("location")
    ).toBe("/login?next=%2F&error=DATABASE_NOT_CONFIGURED")
  })

  it("renders 500 HTML page for sanitized INTERNAL_ERROR (never 303 loop back to failing page)", () => {
    // Shape produced by formAction sanitizer for an unexpected DB failure.
    const outcome = resolveActionResultForForm({
      actionName: "updateProfileAction",
      result: {
        error: {
          code: "INTERNAL_SERVER_ERROR",
          status: 500,
          message: "INTERNAL_ERROR",
        },
      },
      formData: form({ accountRole: "ADMIN" }),
    })
    const response = toFormResponse(outcome)
    expect(response.status).toBe(500)
    expect(response.headers.get("location")).toBeNull()

    // Domain action wrappers (e.g. userRegisterAction) throw ActionError with
    // code BAD_REQUEST for toFormErrorKey fallback; INTERNAL_ERROR still yields 500.
    const badRequestInternal = toFormResponse(
      resolveActionResultForForm({
        actionName: "userRegisterAction",
        result: {
          error: {
            code: "BAD_REQUEST",
            status: 400,
            message: "INTERNAL_ERROR",
          },
        },
        formData: new FormData(),
      })
    )
    expect(badRequestInternal.status).toBe(500)
    expect(badRequestInternal.headers.get("location")).toBeNull()
  })

  it("uses originPathname for legacy admin account tabs missing accountRole", () => {
    const response = toFormResponse(
      resolveActionResultForForm({
        actionName: "changePasswordAction",
        result: {
          error: {
            code: "BAD_REQUEST",
            status: 400,
            message: "INVALID_CURRENT_PASSWORD",
          },
        },
        formData: new FormData(),
        originPathname: "/admin/account",
      })
    )
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe(
      "/admin/account?error=INVALID_CURRENT_PASSWORD"
    )
  })

  it("sends post-registration auto-login failure to /login with next preserved", () => {
    expect(
      buildFormErrorRedirect(
        "userRegisterAction",
        "INVALID_CREDENTIALS",
        form({ redirectTo: "/articles" })
      )
    ).toBe("/login?next=%2Farticles&error=INVALID_CREDENTIALS")
    expect(
      buildFormErrorRedirect(
        "userRegisterAction",
        "EMAIL_TAKEN",
        form({ redirectTo: "/articles" })
      )
    ).toBe("/register?next=%2Farticles&error=EMAIL_TAKEN")
  })

  it("readFormDataForOutcome skips parsing body on 413/415 and on successful redirectTo", async () => {
    const makeRequest = () => {
      const req = new Request("http://localhost/forms", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "slug=hello",
      })
      const spy = vi.spyOn(req, "clone")
      return { req, spy }
    }

    const a = makeRequest()
    await readFormDataForOutcome(a.req, {
      error: { code: "CONTENT_TOO_LARGE", status: 413 },
    })
    expect(a.spy).not.toHaveBeenCalled()

    const b = makeRequest()
    await readFormDataForOutcome(b.req, {
      error: { code: "UNSUPPORTED_MEDIA_TYPE", status: 415 },
    })
    expect(b.spy).not.toHaveBeenCalled()

    const c = makeRequest()
    await readFormDataForOutcome(c.req, { data: { redirectTo: "/account" } })
    expect(c.spy).not.toHaveBeenCalled()

    const d = makeRequest()
    const fd = await readFormDataForOutcome(d.req, {
      error: { code: "BAD_REQUEST", status: 400, message: "INVALID_TAG" },
    })
    expect(d.spy).toHaveBeenCalledTimes(1)
    expect(fd.get("slug")).toBe("hello")
  })
})

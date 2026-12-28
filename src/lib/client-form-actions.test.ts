import { describe, expect, it } from "vitest"
import {
  canEnhanceFormAction,
  describeClientActionError,
} from "./client-form-actions"

describe("client-form-actions", () => {
  it("only allowlists input-preserving forms for client RPC enhancement", () => {
    expect(canEnhanceFormAction("/forms?_action=updateArticleAction")).toBe(
      true
    )
    expect(canEnhanceFormAction("/forms?_action=createArticleAction")).toBe(
      true
    )
    expect(canEnhanceFormAction("/forms?_action=updateProfileAction")).toBe(
      true
    )
    expect(canEnhanceFormAction("/forms?_action=changePasswordAction")).toBe(
      true
    )

    expect(canEnhanceFormAction("/forms?_action=logoutAction")).toBe(false)
    expect(canEnhanceFormAction("/forms?_action=userLoginAction")).toBe(false)
    expect(canEnhanceFormAction("/forms?_action=userRegisterAction")).toBe(
      false
    )
    expect(canEnhanceFormAction("/forms?_action=deleteArticleAction")).toBe(
      false
    )
    expect(canEnhanceFormAction("?_action=updateProfileAction")).toBe(false)
    expect(canEnhanceFormAction("/_actions/updateProfileAction")).toBe(false)
  })

  it("maps only whitelisted error messages to human-readable copy", () => {
    expect(
      describeClientActionError({
        code: "CONFLICT",
        status: 409,
        message: "VERSION_CONFLICT",
      })
    ).toContain("其他操作修改")

    expect(
      describeClientActionError({
        code: "BAD_REQUEST",
        status: 400,
        message: "INVALID_CURRENT_PASSWORD",
      })
    ).toContain("原密码")

    expect(
      describeClientActionError({
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
        message: "SITE_SETTINGS_SAVE_FAILED",
      })
    ).toContain("站点设置保存失败")
  })

  it("never leaks arbitrary messages or INTERNAL_ERROR key verbatim", () => {
    const raw = describeClientActionError({
      code: "INTERNAL_SERVER_ERROR",
      status: 500,
      message: "SQLITE_ERROR: no such table users",
    })
    expect(raw).not.toContain("SQLITE_ERROR")
    expect(raw).not.toBe("INTERNAL_ERROR")

    const dbAuthLookupFail = describeClientActionError({
      code: "INTERNAL_SERVER_ERROR",
      status: 500,
      message: "INTERNAL_ERROR",
    })
    expect(dbAuthLookupFail).toContain("服务器处理失败")
  })

  it("handles status-level 413, 415, 401, and 403", () => {
    expect(
      describeClientActionError({ code: "CONTENT_TOO_LARGE", status: 413 })
    ).toContain("提交内容过大")
    expect(
      describeClientActionError({ code: "UNSUPPORTED_MEDIA_TYPE", status: 415 })
    ).toContain("请求格式")
    expect(
      describeClientActionError({
        code: "UNAUTHORIZED",
        status: 401,
        message: "UNAUTHORIZED",
      })
    ).toContain("登录")
    expect(
      describeClientActionError({
        code: "FORBIDDEN",
        status: 403,
        message: "FORBIDDEN",
      })
    ).toContain("权限")
  })
})

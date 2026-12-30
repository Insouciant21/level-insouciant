import { safeRedirect } from "@/server/request-context"
import { isFormErrorKey, type FormErrorKey } from "@/lib/form-error-keys"

function getAccountFallbackPath(
  formData: FormData,
  originPathname?: string
): string {
  if (formData.get("accountRole") === "ADMIN") return "/admin/account"
  if (originPathname === "/admin/account") return "/admin/account"
  return "/account"
}

export function getFormFallbackPath(
  actionName: string,
  formData: FormData,
  originPathname?: string
): string {
  const slug = encodeURIComponent(String(formData.get("slug") ?? "").trim())
  switch (actionName) {
    case "userLoginAction":
      return "/login"
    case "adminLoginAction":
      return "/admin/login"
    case "userRegisterAction":
      return "/register"
    case "logoutAction":
      return "/"
    case "updateProfileAction":
    case "changePasswordAction":
    case "deleteOwnCommentAction":
      return getAccountFallbackPath(formData, originPathname)
    case "createArticleAction":
      return "/admin/articles/new"
    case "updateArticleAction":
      return slug ? `/admin/articles/${slug}/edit` : "/admin/articles"
    case "restoreArticleRevisionAction":
      return slug ? `/admin/articles/${slug}/history` : "/admin/articles"
    case "publishArticleAction":
    case "hideArticleAction":
    case "deleteArticleAction":
      return "/admin/articles"
    case "hideCommentAction":
    case "approveCommentAction":
    case "deleteCommentAction":
      return "/admin/comments"
    case "renameTagAction":
    case "removeTagAction":
      return "/admin/tags"
    case "createSeriesAction":
    case "updateSeriesAction":
    case "deleteSeriesAction":
      return "/admin/series"
    case "updateSiteSettingsAction":
      return "/admin/settings"
    default:
      return "/"
  }
}

function appendErrorParam(path: string, errorKey: FormErrorKey): string {
  const url = new URL(path, "http://localhost")
  url.searchParams.set("error", errorKey)
  return `${url.pathname}${url.search}`
}

/**
 * Builds the post/redirect/get landing URL for a known business error key.
 * Unknown or internal errors never place raw exception messages in URLs.
 */
export function buildFormErrorRedirect(
  actionName: string,
  errorKey: FormErrorKey,
  formData: FormData,
  originPathname?: string
): string {
  if (actionName === "userLoginAction") {
    const next = safeRedirect(
      String(formData.get("redirectTo") ?? "").trim(),
      "/"
    )
    return appendErrorParam(`/login?next=${encodeURIComponent(next)}`, errorKey)
  }

  if (actionName === "adminLoginAction") {
    return `/admin/login?error=${encodeURIComponent(errorKey)}`
  }

  if (actionName === "userRegisterAction") {
    const next = safeRedirect(
      String(formData.get("redirectTo") ?? "").trim(),
      "/"
    )
    if (errorKey === "INVALID_CREDENTIALS") {
      // Account was already created, but auto sign-in failed: send to login so
      // retrying login does not produce EMAIL_TAKEN on the register page.
      return appendErrorParam(
        `/login?next=${encodeURIComponent(next)}`,
        errorKey
      )
    }
    return appendErrorParam(
      `/register?next=${encodeURIComponent(next)}`,
      errorKey
    )
  }

  return appendErrorParam(
    getFormFallbackPath(actionName, formData, originPathname),
    errorKey
  )
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

function renderErrorPage(
  title: string,
  detail: string,
  status: number,
  backHref: string,
  backLabel = "返回继续操作"
): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #f5f3ea; color: #181b17; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
      main { max-width: 34rem; background: #fffdf6; border: 1px solid #73766f; padding: 2rem; border-radius: 4px; }
      a { color: #4a6b3a; font-weight: 600; }
    </style>
  </head>
  <body>
    <main>
      <h1 style="margin-top:0;font-size:1.35rem;">${escapeHtml(title)}</h1>
      <p>${escapeHtml(detail)}</p>
      <p><a href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a></p>
    </main>
  </body>
</html>`
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
    },
  })
}

export type ResolvedFormOutcome =
  | { kind: "redirect"; location: string }
  | { kind: "response"; response: Response }

function redirectOutcome(location: string): ResolvedFormOutcome {
  return { kind: "redirect", location }
}

function pageOutcome(
  title: string,
  detail: string,
  status: number,
  backHref: string,
  backLabel?: string
): ResolvedFormOutcome {
  return {
    kind: "response",
    response: renderErrorPage(title, detail, status, backHref, backLabel),
  }
}

export function resolveActionResultForForm(input: {
  actionName: string
  result: { data?: unknown; error?: unknown } | undefined
  formData: FormData
  originPathname?: string
}): ResolvedFormOutcome {
  const { actionName, result, formData, originPathname } = input
  const fallbackPath = getFormFallbackPath(actionName, formData, originPathname)

  if (!result) {
    return pageOutcome(
      "请求无法识别",
      "表单已失效或请求参数不完整，请回到页面重新提交。",
      400,
      fallbackPath
    )
  }

  const error = result.error as
    { status?: number; code?: string; message?: string } | undefined

  if (error) {
    const status = error.status ?? 500
    const code = error.code ?? "INTERNAL_SERVER_ERROR"
    const rawMessage = error.message ?? ""

    if (code === "CONTENT_TOO_LARGE" || status === 413) {
      return pageOutcome(
        "提交内容过大",
        "正文或表单数据超过单次提交上限（10 MB），请精简内容后重试。",
        413,
        fallbackPath
      )
    }

    if (code === "UNSUPPORTED_MEDIA_TYPE" || status === 415) {
      return pageOutcome(
        "请求格式不受支持",
        "请通过页面中的表单重新提交。",
        415,
        fallbackPath
      )
    }

    // HTTP-level auth/permission failures (session absent or insufficient role)
    // get their own status page; business keys thrown with BAD_REQUEST (400),
    // such as login failure or comment-ownership FORBIDDEN, redirect back.
    if (status === 403 || (code === "FORBIDDEN" && status !== 400)) {
      return pageOutcome(
        "没有操作权限",
        "当前账号无权执行此操作，请确认登录账号后重试。",
        403,
        "/"
      )
    }

    const isServerConfigKey =
      rawMessage === "DATABASE_NOT_CONFIGURED" ||
      rawMessage === "SITE_SETTINGS_SAVE_FAILED"
    if (
      isFormErrorKey(rawMessage) &&
      rawMessage !== "INTERNAL_ERROR" &&
      (status < 500 || isServerConfigKey)
    ) {
      return redirectOutcome(
        buildFormErrorRedirect(actionName, rawMessage, formData, originPathname)
      )
    }

    if (code === "UNAUTHORIZED" || status === 401) {
      const loginHref = fallbackPath.startsWith("/admin")
        ? "/admin/login"
        : `/login?next=${encodeURIComponent(fallbackPath)}`
      return pageOutcome(
        "请先登录",
        "当前会话未登录或已过期，请登录后重试。",
        401,
        loginHref,
        "前往登录"
      )
    }

    return pageOutcome(
      "服务器处理失败",
      "操作未能完成，请稍后重试。若问题持续存在，请刷新页面后确认状态。",
      rawMessage === "INTERNAL_ERROR" || status >= 500 ? 500 : 400,
      fallbackPath
    )
  }

  const data = result.data as { redirectTo?: unknown } | undefined
  const location =
    typeof data?.redirectTo === "string" && data.redirectTo
      ? safeRedirect(data.redirectTo, fallbackPath)
      : fallbackPath

  return redirectOutcome(location)
}

/**
 * Reads original form fields only when resolving the outcome actually needs them.
 * Skips parsing entirely for body-limit/media rejections (avoids buffering a
 * >10 MiB payload twice) and for success results that already carry redirectTo.
 */
export async function readFormDataForOutcome(
  request: Request,
  result: { data?: unknown; error?: unknown } | undefined
): Promise<FormData> {
  const error = result?.error as { code?: string; status?: number } | undefined
  if (
    error &&
    (error.status === 413 ||
      error.code === "CONTENT_TOO_LARGE" ||
      error.status === 415 ||
      error.code === "UNSUPPORTED_MEDIA_TYPE")
  ) {
    return new FormData()
  }
  if (!error && result?.data) {
    const redirectTo = (result.data as { redirectTo?: unknown }).redirectTo
    if (typeof redirectTo === "string" && redirectTo) {
      return new FormData()
    }
  }

  try {
    return await request.clone().formData()
  } catch {
    return new FormData()
  }
}

export function toFormResponse(outcome: ResolvedFormOutcome): Response {
  if (outcome.kind === "redirect") {
    return new Response(null, {
      status: 303,
      headers: {
        location: outcome.location,
        "cache-control": "private, no-store",
      },
    })
  }
  return outcome.response
}

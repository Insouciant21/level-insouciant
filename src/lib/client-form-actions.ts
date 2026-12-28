import { actions } from "astro:actions"

import { FORM_ERROR_MESSAGES } from "@/lib/form-error-messages"

export type ClientActionError = {
  code?: string
  status?: number
  message?: string
}

export type ClientActionResult = {
  data?: { redirectTo?: string } | undefined
  error?: ClientActionError
}

type ClientFormActionFn = (formData: FormData) => Promise<ClientActionResult>

// Only actions explicitly enhanced on the client belong here. All other forms
// keep native POST to /forms without any client RPC code path.
const clientActionsByName: Record<string, ClientFormActionFn> = {
  updateArticleAction: (data) => actions.updateArticleAction(data),
  createArticleAction: (data) => actions.createArticleAction(data),
  updateProfileAction: (data) => actions.updateProfileAction(data),
  changePasswordAction: (data) => actions.changePasswordAction(data),
}

function getActionName(actionUrl: string): string | null {
  try {
    const url = new URL(actionUrl, "http://localhost")
    if (url.pathname !== "/forms") return null
    const values = url.searchParams.getAll("_action")
    return values.length === 1 && values[0] ? values[0] : null
  } catch {
    return null
  }
}

export function canEnhanceFormAction(actionUrl: string): boolean {
  const name = getActionName(actionUrl)
  return Boolean(name && Object.hasOwn(clientActionsByName, name))
}

export async function runClientFormAction(
  actionUrl: string,
  formData: FormData
): Promise<ClientActionResult> {
  const name = getActionName(actionUrl)
  if (!name || !Object.hasOwn(clientActionsByName, name)) {
    throw new Error("Unsupported client form action")
  }
  return clientActionsByName[name](formData)
}

/**
 * Maps an RPC ActionError to a safe, user-facing message without exposing raw
 * server/Prisma error strings.
 */
export function describeClientActionError(error: ClientActionError): string {
  const status = error.status ?? 500
  const code = error.code ?? "INTERNAL_SERVER_ERROR"
  const message = error.message ?? ""

  if (code === "CONTENT_TOO_LARGE" || status === 413) {
    return "提交内容过大，请精简正文后重试。"
  }
  if (code === "UNSUPPORTED_MEDIA_TYPE" || status === 415) {
    return "请求格式不受支持，请刷新页面后重试。"
  }
  if (status === 403 || (code === "FORBIDDEN" && status !== 400)) {
    return FORM_ERROR_MESSAGES.FORBIDDEN
  }
  if (
    message &&
    message !== "INTERNAL_ERROR" &&
    Object.hasOwn(FORM_ERROR_MESSAGES, message) &&
    (status < 500 ||
      message === "DATABASE_NOT_CONFIGURED" ||
      message === "SITE_SETTINGS_SAVE_FAILED")
  ) {
    return FORM_ERROR_MESSAGES[message]
  }
  if (code === "UNAUTHORIZED" || status === 401) {
    return FORM_ERROR_MESSAGES.UNAUTHORIZED
  }
  return FORM_ERROR_MESSAGES.INTERNAL_ERROR
}

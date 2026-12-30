import { ActionError, defineAction } from "astro:actions"
import { HttpSignal, safeRedirect } from "@/server/request-context"
import { isFormErrorKey } from "@/lib/form-error-keys"
import {
  userLoginAction,
  adminLoginAction,
  userRegisterAction,
  logoutAction,
} from "@/server/actions/actions-auth"
import {
  updateProfileAction,
  changePasswordAction,
  deleteOwnCommentAction,
} from "@/server/actions/account-actions"
import {
  createArticleAction,
  updateArticleAction,
  restoreArticleRevisionAction,
  publishArticleAction,
  hideArticleAction,
  deleteArticleAction,
  hideCommentAction,
  approveCommentAction,
  deleteCommentAction,
  renameTagAction,
  removeTagAction,
  createSeriesAction,
  updateSeriesAction,
  deleteSeriesAction,
} from "@/server/actions/admin-actions"
import { updateSiteSettingsAction } from "@/server/actions/admin-settings-actions"

function toSafeActionError(error: ActionError): ActionError {
  if (isFormErrorKey(error.message)) return error
  if (
    error.code === "CONTENT_TOO_LARGE" ||
    error.code === "UNSUPPORTED_MEDIA_TYPE"
  ) {
    return error
  }
  if (error.code === "UNAUTHORIZED") {
    return new ActionError({ code: "UNAUTHORIZED", message: "UNAUTHORIZED" })
  }
  return new ActionError({
    code: "INTERNAL_SERVER_ERROR",
    message: "INTERNAL_ERROR",
  })
}

function formAction(
  handler: (data: FormData) => Promise<{ redirectTo: string } | void>
) {
  return defineAction({
    accept: "form",
    async handler(data: FormData) {
      try {
        const result = await handler(data)
        return result ?? {}
      } catch (error) {
        if (error instanceof ActionError) throw toSafeActionError(error)
        if (error instanceof HttpSignal) {
          if (error.location) {
            return { redirectTo: safeRedirect(error.location) }
          }
          throw new ActionError({
            code: "INTERNAL_SERVER_ERROR",
            message: "INTERNAL_ERROR",
          })
        }
        console.error(
          "[action] unexpected failure:",
          error instanceof Error ? error.message : "unknown error"
        )
        throw new ActionError({
          code: "INTERNAL_SERVER_ERROR",
          message: "INTERNAL_ERROR",
        })
      }
    },
  })
}

export const server = {
  userLoginAction: formAction(userLoginAction),
  adminLoginAction: formAction(adminLoginAction),
  userRegisterAction: formAction(userRegisterAction),
  logoutAction: formAction(logoutAction),
  updateProfileAction: formAction(updateProfileAction),
  changePasswordAction: formAction(changePasswordAction),
  deleteOwnCommentAction: formAction(deleteOwnCommentAction),
  createArticleAction: formAction(createArticleAction),
  updateArticleAction: formAction(updateArticleAction),
  restoreArticleRevisionAction: formAction(restoreArticleRevisionAction),
  publishArticleAction: formAction(publishArticleAction),
  hideArticleAction: formAction(hideArticleAction),
  deleteArticleAction: formAction(deleteArticleAction),
  hideCommentAction: formAction(hideCommentAction),
  approveCommentAction: formAction(approveCommentAction),
  deleteCommentAction: formAction(deleteCommentAction),
  renameTagAction: formAction(renameTagAction),
  removeTagAction: formAction(removeTagAction),
  createSeriesAction: formAction(createSeriesAction),
  updateSeriesAction: formAction(updateSeriesAction),
  deleteSeriesAction: formAction(deleteSeriesAction),
  updateSiteSettingsAction: formAction(updateSiteSettingsAction),
}

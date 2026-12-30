import type { APIRoute } from "astro"
import { actions } from "astro:actions"
import {
  readFormDataForOutcome,
  resolveActionResultForForm,
  toFormResponse,
} from "@/server/form-submission"

const formActions = {
  userLoginAction: actions.userLoginAction,
  adminLoginAction: actions.adminLoginAction,
  userRegisterAction: actions.userRegisterAction,
  logoutAction: actions.logoutAction,
  updateProfileAction: actions.updateProfileAction,
  changePasswordAction: actions.changePasswordAction,
  deleteOwnCommentAction: actions.deleteOwnCommentAction,
  createArticleAction: actions.createArticleAction,
  updateArticleAction: actions.updateArticleAction,
  restoreArticleRevisionAction: actions.restoreArticleRevisionAction,
  publishArticleAction: actions.publishArticleAction,
  hideArticleAction: actions.hideArticleAction,
  deleteArticleAction: actions.deleteArticleAction,
  hideCommentAction: actions.hideCommentAction,
  approveCommentAction: actions.approveCommentAction,
  deleteCommentAction: actions.deleteCommentAction,
  renameTagAction: actions.renameTagAction,
  removeTagAction: actions.removeTagAction,
  createSeriesAction: actions.createSeriesAction,
  updateSeriesAction: actions.updateSeriesAction,
  deleteSeriesAction: actions.deleteSeriesAction,
  updateSiteSettingsAction: actions.updateSiteSettingsAction,
} as const

export const POST: APIRoute = async (ctx) => {
  const name = ctx.url.searchParams.get("_action")
  if (!name || !Object.hasOwn(formActions, name)) {
    return new Response("Bad Request", {
      status: 400,
      headers: { "cache-control": "private, no-store" },
    })
  }

  const key = name as keyof typeof formActions
  const result = ctx.getActionResult(formActions[key]) as
    { data?: unknown; error?: unknown } | undefined

  // handleAction consumed a clone; read original fields only if needed.
  const formData = await readFormDataForOutcome(ctx.request, result)

  return toFormResponse(
    resolveActionResultForForm({
      actionName: key,
      result,
      formData,
    })
  )
}

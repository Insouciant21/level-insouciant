import { actions } from "astro:actions"

function toFormEndpointUrl(action: { toString(): string }): string {
  return `/forms${action.toString()}`
}

export const userLoginAction = toFormEndpointUrl(actions.userLoginAction)
export const adminLoginAction = toFormEndpointUrl(actions.adminLoginAction)
export const userRegisterAction = toFormEndpointUrl(actions.userRegisterAction)
export const logoutAction = toFormEndpointUrl(actions.logoutAction)
export const updateProfileAction = toFormEndpointUrl(
  actions.updateProfileAction
)
export const changePasswordAction = toFormEndpointUrl(
  actions.changePasswordAction
)
export const deleteOwnCommentAction = toFormEndpointUrl(
  actions.deleteOwnCommentAction
)
export const createArticleAction = toFormEndpointUrl(
  actions.createArticleAction
)
export const updateArticleAction = toFormEndpointUrl(
  actions.updateArticleAction
)
export const restoreArticleRevisionAction = toFormEndpointUrl(
  actions.restoreArticleRevisionAction
)
export const publishArticleAction = toFormEndpointUrl(
  actions.publishArticleAction
)
export const hideArticleAction = toFormEndpointUrl(actions.hideArticleAction)
export const deleteArticleAction = toFormEndpointUrl(
  actions.deleteArticleAction
)
export const hideCommentAction = toFormEndpointUrl(actions.hideCommentAction)
export const approveCommentAction = toFormEndpointUrl(
  actions.approveCommentAction
)
export const deleteCommentAction = toFormEndpointUrl(
  actions.deleteCommentAction
)
export const renameTagAction = toFormEndpointUrl(actions.renameTagAction)
export const removeTagAction = toFormEndpointUrl(actions.removeTagAction)
export const updateSiteSettingsAction = toFormEndpointUrl(
  actions.updateSiteSettingsAction
)

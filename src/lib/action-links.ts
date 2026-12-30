// String form actions keep native submission on the server PRG endpoint (/forms)
// even after React hydration (function references would trigger React RPC).
function toFormEndpointUrl(name: string): string {
  return `/forms?_action=${name}`
}

export const userLoginAction = toFormEndpointUrl("userLoginAction")
export const adminLoginAction = toFormEndpointUrl("adminLoginAction")
export const userRegisterAction = toFormEndpointUrl("userRegisterAction")
export const logoutAction = toFormEndpointUrl("logoutAction")
export const updateProfileAction = toFormEndpointUrl("updateProfileAction")
export const changePasswordAction = toFormEndpointUrl("changePasswordAction")
export const deleteOwnCommentAction = toFormEndpointUrl(
  "deleteOwnCommentAction"
)
export const createArticleAction = toFormEndpointUrl("createArticleAction")
export const updateArticleAction = toFormEndpointUrl("updateArticleAction")
export const restoreArticleRevisionAction = toFormEndpointUrl(
  "restoreArticleRevisionAction"
)
export const publishArticleAction = toFormEndpointUrl("publishArticleAction")
export const hideArticleAction = toFormEndpointUrl("hideArticleAction")
export const deleteArticleAction = toFormEndpointUrl("deleteArticleAction")
export const hideCommentAction = toFormEndpointUrl("hideCommentAction")
export const approveCommentAction = toFormEndpointUrl("approveCommentAction")
export const deleteCommentAction = toFormEndpointUrl("deleteCommentAction")
export const renameTagAction = toFormEndpointUrl("renameTagAction")
export const removeTagAction = toFormEndpointUrl("removeTagAction")
export const createSeriesAction = toFormEndpointUrl("createSeriesAction")
export const updateSeriesAction = toFormEndpointUrl("updateSeriesAction")
export const deleteSeriesAction = toFormEndpointUrl("deleteSeriesAction")
export const updateSiteSettingsAction = toFormEndpointUrl(
  "updateSiteSettingsAction"
)

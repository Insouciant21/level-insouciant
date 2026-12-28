import { ZodError } from "zod"

import {
  changeOwnPassword,
  deleteOwnComment,
  updateOwnProfile,
} from "@/lib/account"
import { getAccountPath } from "@/lib/account-page"
import { toFormErrorKey } from "@/lib/form-error-keys"
import { requireActionUser } from "@/server/actions/action-guards"
import { throwFormError } from "@/server/actions/actions-auth"
import {
  parsePasswordChangeFormData,
  parseProfileFormData,
} from "@/lib/validation/form-data"

function getString(formData: FormData, key: string) {
  return String(formData.get(key) ?? "").trim()
}

export async function updateProfileAction(formData: FormData) {
  const user = await requireActionUser()
  const accountPath = getAccountPath(user.role)

  try {
    await updateOwnProfile(user.id, parseProfileFormData(formData))
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_PROFILE_INPUT", "UNPROCESSABLE_CONTENT")
    }
    throwFormError(toFormErrorKey(error))
  }

  return { redirectTo: `${accountPath}?profile=1` }
}

export async function changePasswordAction(formData: FormData) {
  const user = await requireActionUser()
  const accountPath = getAccountPath(user.role)

  try {
    await changeOwnPassword(user.id, parsePasswordChangeFormData(formData))
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_PASSWORD_INPUT", "UNPROCESSABLE_CONTENT")
    }
    throwFormError(toFormErrorKey(error))
  }

  return { redirectTo: `${accountPath}?password=1` }
}

export async function deleteOwnCommentAction(formData: FormData) {
  const user = await requireActionUser()
  const accountPath = getAccountPath(user.role)
  const commentId = getString(formData, "commentId")

  try {
    await deleteOwnComment(user.id, commentId)
  } catch (error) {
    throwFormError(toFormErrorKey(error))
  }

  return { redirectTo: `${accountPath}?comment=1` }
}

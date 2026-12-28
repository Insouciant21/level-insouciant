import { ZodError } from "zod"

import { saveSiteConfig } from "@/lib/site-config"
import { parseSiteSettingsFormData } from "@/lib/validation/form-data"
import { requireActionAdmin } from "@/server/actions/action-guards"
import { throwFormError } from "@/server/actions/actions-auth"
import { toFormErrorKey } from "@/lib/form-error-keys"

export { parseSiteSettingsFormData }

export async function updateSiteSettingsAction(formData: FormData) {
  await requireActionAdmin()

  let data

  try {
    data = parseSiteSettingsFormData(formData)
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) {
      throwFormError("INVALID_SITE_SETTINGS", "UNPROCESSABLE_CONTENT")
    }
    throw error
  }

  try {
    await saveSiteConfig(data)
  } catch (error) {
    const key = toFormErrorKey(error)
    throwFormError(
      key === "INTERNAL_ERROR" ? "SITE_SETTINGS_SAVE_FAILED" : key,
      "INTERNAL_SERVER_ERROR"
    )
  }

  return { redirectTo: "/admin/settings?notice=site-settings-saved" }
}

export const FORM_ERROR_KEYS = [
  "ARTICLE_IMAGE_ALT_REQUIRED",
  "ARTICLE_NOT_FOUND",
  "ARTICLE_SLUG_TAKEN",
  "COMMENT_HAS_REPLIES",
  "COMMENT_NOT_FOUND",
  "DATABASE_NOT_CONFIGURED",
  "EMAIL_TAKEN",
  "FORBIDDEN",
  "INTERNAL_ERROR",
  "INVALID_ARTICLE_INPUT",
  "INVALID_CREDENTIALS",
  "INVALID_CURRENT_PASSWORD",
  "INVALID_PASSWORD_INPUT",
  "INVALID_PROFILE_INPUT",
  "INVALID_REGISTRATION_INPUT",
  "INVALID_SERIES_INPUT",
  "INVALID_SITE_SETTINGS",
  "INVALID_TAG",
  "PASSWORD_CONFIRM_MISMATCH",
  "RESERVED_EMAIL",
  "REVISION_NOT_FOUND",
  "SERIES_NOT_FOUND",
  "SERIES_SLUG_TAKEN",
  "SITE_SETTINGS_SAVE_FAILED",
  "USER_NOT_FOUND",
  "VERSION_CONFLICT",
] as const

export type FormErrorKey = (typeof FORM_ERROR_KEYS)[number]

const formErrorKeySet = new Set<string>(FORM_ERROR_KEYS)

export function isFormErrorKey(value: string): value is FormErrorKey {
  return formErrorKeySet.has(value)
}

export function toFormErrorKey(error: unknown): FormErrorKey {
  if (error instanceof Error) {
    if (isFormErrorKey(error.message)) return error.message
  }
  return "INTERNAL_ERROR"
}

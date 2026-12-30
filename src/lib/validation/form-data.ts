import { commentInputSchema, type CommentInput } from "@/lib/validation/comment"
import {
  managedArticleInputSchema,
  type ManagedArticleInput,
} from "@/lib/validation/article"
import {
  loginInputSchema,
  passwordChangeInputSchema,
  profileInputSchema,
  registrationInputSchema,
  type LoginInput,
  type PasswordChangeInput,
  type ProfileInput,
  type RegistrationInput,
} from "@/lib/validation/auth"
import { seriesInputSchema, type SeriesInput } from "@/lib/validation/series"
import { type SiteConfigData } from "@/lib/site"
import { siteConfigDataSchema } from "@/lib/validation/site-settings"

function getFormString(formData: FormData, key: string) {
  return String(formData.get(key) ?? "")
}

function getFormTags(formData: FormData) {
  return getFormString(formData, "tags").split(/[\n,]/)
}

function parseOptionalSeriesOrder(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!/^\d+$/.test(trimmed)) return Number.NaN
  return Number.parseInt(trimmed, 10)
}

export function parseManagedArticleFormData(
  formData: FormData
): ManagedArticleInput {
  const hasSeriesField = formData.has("seriesId")
  const seriesId = hasSeriesField
    ? getFormString(formData, "seriesId").trim() || null
    : undefined
  const rawOrder = getFormString(formData, "seriesOrder")
  const seriesOrder = hasSeriesField
    ? seriesId
      ? parseOptionalSeriesOrder(rawOrder)
      : null
    : undefined

  return managedArticleInputSchema.parse({
    slug: getFormString(formData, "slug"),
    title: getFormString(formData, "title"),
    desc: getFormString(formData, "desc"),
    category: getFormString(formData, "category"),
    tags: getFormTags(formData),
    cover: getFormString(formData, "cover"),
    publishedAt: getFormString(formData, "publishedAt"),
    content: getFormString(formData, "content"),
    draft: getFormString(formData, "intent").trim() !== "publish",
    ...(hasSeriesField ? { seriesId, seriesOrder } : {}),
  })
}

export function parseSeriesFormData(formData: FormData): SeriesInput {
  return seriesInputSchema.parse({
    slug: getFormString(formData, "slug"),
    title: getFormString(formData, "title"),
    desc: getFormString(formData, "desc"),
    cover: getFormString(formData, "cover"),
  })
}

export function parseLoginFormData(formData: FormData): LoginInput {
  return loginInputSchema.parse({
    email: getFormString(formData, "email"),
    password: getFormString(formData, "password").trim(),
  })
}

export function parseRegistrationFormData(
  formData: FormData
): RegistrationInput {
  return registrationInputSchema.parse({
    name: getFormString(formData, "name"),
    email: getFormString(formData, "email"),
    password: getFormString(formData, "password").trim(),
  })
}

export function parseProfileFormData(formData: FormData): ProfileInput {
  return profileInputSchema.parse({
    name: getFormString(formData, "name"),
    email: getFormString(formData, "email"),
    avatarUrl: getFormString(formData, "avatarUrl"),
  })
}

export function parsePasswordChangeFormData(
  formData: FormData
): PasswordChangeInput {
  return passwordChangeInputSchema.parse({
    currentPassword: getFormString(formData, "currentPassword").trim(),
    nextPassword: getFormString(formData, "nextPassword").trim(),
    confirmPassword: getFormString(formData, "confirmPassword").trim(),
  })
}

export function parseSiteSettingsFormData(formData: FormData): SiteConfigData {
  return siteConfigDataSchema.parse(
    JSON.parse(getFormString(formData, "settings"))
  )
}

export function parseCommentRequestBody(value: unknown): CommentInput {
  return commentInputSchema.parse(value)
}

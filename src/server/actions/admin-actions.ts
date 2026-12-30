import { ActionError } from "astro:actions"
import { ZodError } from "zod"

import {
  COMMENT_STATUS,
  deleteCommentForAdmin,
  setCommentStatus,
} from "@/lib/admin"
import {
  createManagedArticle,
  deleteArticleBySlug,
  removeTagAcrossArticles,
  restoreArticleRevision,
  renameTagAcrossArticles,
  setArticleDraftState,
  updateManagedArticle,
} from "@/lib/content-admin"
import { toFormErrorKey } from "@/lib/form-error-keys"
import { hasMissingImageAlt } from "@/lib/media/references"
import { createSeries, deleteSeries, updateSeries } from "@/lib/series"
import {
  parseManagedArticleFormData,
  parseSeriesFormData,
} from "@/lib/validation/form-data"
import { requireActionAdmin } from "@/server/actions/action-guards"
import { throwFormError } from "@/server/actions/actions-auth"

function getString(formData: FormData, key: string) {
  return String(formData.get(key) ?? "").trim()
}

function getArticlePayload(formData: FormData) {
  try {
    const payload = parseManagedArticleFormData(formData)

    if (hasMissingImageAlt(payload.content)) {
      throw new Error("ARTICLE_IMAGE_ALT_REQUIRED")
    }

    return payload
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_ARTICLE_INPUT", "UNPROCESSABLE_CONTENT")
    }
    throw error
  }
}

function buildRedirectQuery(params: Record<string, string>) {
  return `?${new URLSearchParams(params).toString()}`
}

function throwDomainError(error: unknown): never {
  if (error instanceof ActionError) throw error
  throwFormError(toFormErrorKey(error))
}

export async function createArticleAction(formData: FormData) {
  const admin = await requireActionAdmin()
  let article

  try {
    const payload = getArticlePayload(formData)
    article = await createManagedArticle(payload, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/articles/${encodeURIComponent(article.slug)}/edit${buildRedirectQuery({ created: "1", notice: article.draft ? "article-draft-created" : "article-created" })}`,
  }
}

export async function updateArticleAction(formData: FormData) {
  const admin = await requireActionAdmin()
  const slug = getString(formData, "slug")
  let draft = true

  try {
    const payload = getArticlePayload(formData)
    draft = payload.draft
    await updateManagedArticle(slug, payload, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/articles/${encodeURIComponent(slug)}/edit${buildRedirectQuery({ saved: "1", notice: draft ? "article-draft-saved" : "article-published" })}`,
  }
}

export async function restoreArticleRevisionAction(formData: FormData) {
  const admin = await requireActionAdmin()
  const slug = getString(formData, "slug")
  const revisionId = getString(formData, "revisionId")

  try {
    await restoreArticleRevision(slug, revisionId, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/articles/${encodeURIComponent(slug)}/history${buildRedirectQuery({ restored: "1", notice: "revision-restored" })}`,
  }
}

export async function publishArticleAction(formData: FormData) {
  const admin = await requireActionAdmin()
  const slug = getString(formData, "slug")

  try {
    await setArticleDraftState(slug, false, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/articles${buildRedirectQuery({ notice: "article-published" })}`,
  }
}

export async function hideArticleAction(formData: FormData) {
  const admin = await requireActionAdmin()
  const slug = getString(formData, "slug")

  try {
    await setArticleDraftState(slug, true, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/articles${buildRedirectQuery({ notice: "article-hidden" })}`,
  }
}

export async function deleteArticleAction(formData: FormData) {
  await requireActionAdmin()
  const slug = getString(formData, "slug")

  try {
    await deleteArticleBySlug(slug)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/articles${buildRedirectQuery({ notice: "article-deleted" })}`,
  }
}

export async function hideCommentAction(formData: FormData) {
  await requireActionAdmin()
  const commentId = getString(formData, "commentId")

  try {
    await setCommentStatus(commentId, COMMENT_STATUS.HIDDEN)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/comments${buildRedirectQuery({ notice: "comment-hidden" })}`,
  }
}

export async function approveCommentAction(formData: FormData) {
  await requireActionAdmin()
  const commentId = getString(formData, "commentId")

  try {
    await setCommentStatus(commentId, COMMENT_STATUS.APPROVED)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/comments${buildRedirectQuery({ notice: "comment-approved" })}`,
  }
}

export async function deleteCommentAction(formData: FormData) {
  await requireActionAdmin()
  const commentId = getString(formData, "commentId")

  try {
    await deleteCommentForAdmin(commentId)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/comments${buildRedirectQuery({ notice: "comment-deleted" })}`,
  }
}

export async function renameTagAction(formData: FormData) {
  const admin = await requireActionAdmin()
  const sourceTag = getString(formData, "sourceTag")
  const targetTag = getString(formData, "targetTag")

  try {
    await renameTagAcrossArticles(sourceTag, targetTag, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/tags${buildRedirectQuery({ notice: "tag-renamed" })}`,
  }
}

export async function removeTagAction(formData: FormData) {
  const admin = await requireActionAdmin()
  const sourceTag = getString(formData, "sourceTag")

  try {
    await removeTagAcrossArticles(sourceTag, admin.id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/tags${buildRedirectQuery({ notice: "tag-removed" })}`,
  }
}

function getSeriesPayload(formData: FormData) {
  try {
    return parseSeriesFormData(formData)
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_SERIES_INPUT", "UNPROCESSABLE_CONTENT")
    }
    throw error
  }
}

export async function createSeriesAction(formData: FormData) {
  await requireActionAdmin()

  try {
    const payload = getSeriesPayload(formData)
    await createSeries(payload)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/series${buildRedirectQuery({ notice: "series-created" })}`,
  }
}

export async function updateSeriesAction(formData: FormData) {
  await requireActionAdmin()
  const id = getString(formData, "id")

  try {
    const payload = getSeriesPayload(formData)
    await updateSeries(id, payload)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/series${buildRedirectQuery({ notice: "series-updated" })}`,
  }
}

export async function deleteSeriesAction(formData: FormData) {
  await requireActionAdmin()
  const id = getString(formData, "id")

  try {
    await deleteSeries(id)
  } catch (error) {
    throwDomainError(error)
  }

  return {
    redirectTo: `/admin/series${buildRedirectQuery({ notice: "series-deleted" })}`,
  }
}

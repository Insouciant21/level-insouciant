import type { APIContext } from "astro"

import { getCurrentAdmin } from "@/lib/auth"
import {
  deleteMediaAsset,
  getMediaAssetDetails,
  renameMediaAsset,
  retryMediaAssetDeletion,
} from "@/lib/media/assets"
import { getMediaServiceErrorResponse } from "@/server/media-error-response"

export async function GET({ params }: Pick<APIContext, "params">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const id = params.id ?? ""

  try {
    const asset = await getMediaAssetDetails(id)

    if (!asset) {
      return Response.json({ error: "MEDIA_ASSET_NOT_FOUND" }, { status: 404 })
    }

    return Response.json(asset)
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

export async function PATCH({
  request,
  params,
}: Pick<APIContext, "request" | "params">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const id = params.id ?? ""
  let displayName: unknown

  try {
    const body = await request.json()
    displayName = body?.displayName
  } catch {
    return Response.json(
      { error: "INVALID_MEDIA_DISPLAY_NAME" },
      { status: 400 }
    )
  }

  if (typeof displayName !== "string") {
    return Response.json(
      { error: "INVALID_MEDIA_DISPLAY_NAME" },
      { status: 400 }
    )
  }

  try {
    const asset = await renameMediaAsset(id, displayName)
    return Response.json(asset)
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

export async function DELETE({
  request,
  params,
}: Pick<APIContext, "request" | "params">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const id = params.id ?? ""
  const url = new URL(request.url)
  const isRetry = url.searchParams.get("retry") === "1"
  const isPurge = url.searchParams.get("purge") === "1"

  try {
    const result = isRetry
      ? await retryMediaAssetDeletion(id, admin.id)
      : isPurge
        ? await deleteMediaAsset(id, admin.id, { purge: true })
        : await deleteMediaAsset(id, admin.id)

    return Response.json(result)
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

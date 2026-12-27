import type { APIContext } from "astro"

import { getCurrentAdmin } from "@/lib/auth"
import { toMediaAssetSummary } from "@/lib/media/assets"
import { completeRemoteUploadSession } from "@/lib/media/remote-sync"
import { getMediaServiceErrorResponse } from "@/server/media-error-response"

export async function POST({ request }: Pick<APIContext, "request">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  let uploadId = ""
  try {
    const parsed = await request.json()
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { uploadId?: unknown }).uploadId === "string"
    ) {
      uploadId = (parsed as { uploadId: string }).uploadId
    }
  } catch {
    return Response.json({ error: "MEDIA_UPLOAD_NOT_FOUND" }, { status: 400 })
  }

  if (!uploadId.trim()) {
    return Response.json({ error: "MEDIA_UPLOAD_NOT_FOUND" }, { status: 400 })
  }

  try {
    const { asset, linkedArticleCount } = await completeRemoteUploadSession({
      uploadId,
      uploadedByUserId: admin.id,
    })

    return Response.json(toMediaAssetSummary(asset, linkedArticleCount), {
      status: 201,
    })
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

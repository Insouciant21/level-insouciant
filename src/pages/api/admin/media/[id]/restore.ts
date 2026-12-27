import type { APIContext } from "astro"

import { getCurrentAdmin } from "@/lib/auth"
import { restoreMediaAsset } from "@/lib/media/assets"
import { getMediaServiceErrorResponse } from "@/server/media-error-response"

export async function POST({ params }: Pick<APIContext, "params">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const id = params.id ?? ""

  try {
    const asset = await restoreMediaAsset(id)
    return Response.json(asset)
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

import { getCurrentAdmin } from "@/lib/auth"
import {
  normalizeMediaServiceError,
  syncRemoteMediaChanges,
} from "@/lib/media/remote-sync"
import { getMediaServiceErrorResponse } from "@/server/media-error-response"

export async function POST() {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  try {
    const result = await syncRemoteMediaChanges({ force: true })
    return Response.json(result)
  } catch (error) {
    return getMediaServiceErrorResponse(normalizeMediaServiceError(error))
  }
}

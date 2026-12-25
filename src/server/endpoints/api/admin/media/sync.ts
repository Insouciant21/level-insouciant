import { getCurrentAdmin } from "@/lib/auth"
import { getMediaBackendMode } from "@/lib/media/config"
import {
  normalizeMediaServiceError,
  syncRemoteMediaChanges,
} from "@/lib/media/remote-sync"
import { getMediaServiceErrorResponse } from "@/server/endpoints/api/admin/media/error-response"

export async function POST() {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  try {
    if (getMediaBackendMode() !== "remote") {
      return Response.json(
        { error: "MEDIA_REMOTE_MODE_DISABLED" },
        { status: 409 }
      )
    }

    const result = await syncRemoteMediaChanges({ force: true })
    return Response.json(result)
  } catch (error) {
    return getMediaServiceErrorResponse(normalizeMediaServiceError(error))
  }
}

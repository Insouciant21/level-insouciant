import { getCurrentAdmin } from "@/lib/auth"
import { getMediaBackendMode } from "@/lib/media/config"
import { getMediaServiceErrorResponse } from "@/server/endpoints/api/admin/media/error-response"

export async function GET() {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  try {
    return Response.json({ backend: getMediaBackendMode() })
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

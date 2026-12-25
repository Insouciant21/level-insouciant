import { getCurrentAdmin } from "@/lib/auth"
import { restoreMediaAsset } from "@/lib/media/assets"
import { getMediaServiceErrorResponse } from "@/server/endpoints/api/admin/media/error-response"

type RouteProps = {
  params: Promise<{
    id: string
  }>
}

export async function POST(_request: Request, { params }: RouteProps) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const { id } = await params

  try {
    const asset = await restoreMediaAsset(id)
    return Response.json(asset)
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

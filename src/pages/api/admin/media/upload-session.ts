import type { APIContext } from "astro"

import { getCurrentAdmin } from "@/lib/auth"
import { createRemoteUploadSession } from "@/lib/media/remote-sync"
import { getMediaServiceErrorResponse } from "@/server/media-error-response"

export async function POST({ request }: Pick<APIContext, "request">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  let body: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Response.json({ error: "INVALID_MEDIA_FILE" }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return Response.json({ error: "INVALID_MEDIA_FILE" }, { status: 400 })
  }

  try {
    const session = await createRemoteUploadSession({
      filename: typeof body.filename === "string" ? body.filename : "",
      displayName:
        typeof body.displayName === "string" ? body.displayName : undefined,
      mimeType: typeof body.mimeType === "string" ? body.mimeType : "",
      sizeBytes:
        typeof body.sizeBytes === "number" ? body.sizeBytes : Number.NaN,
      idempotencyKey: request.headers.get("Idempotency-Key") ?? undefined,
    })

    return Response.json(session, { status: 201 })
  } catch (error) {
    return getMediaServiceErrorResponse(error)
  }
}

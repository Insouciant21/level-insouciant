import type { APIContext } from "astro"

import { getCurrentAdmin } from "@/lib/auth"
import { getArticleRevisionBody } from "@/lib/content-admin"

export async function GET({ params }: Pick<APIContext, "params">) {
  const admin = await getCurrentAdmin()

  if (!admin) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const slug = params.slug ?? ""
  const revisionId = params.revisionId ?? ""
  const revision = await getArticleRevisionBody(slug, revisionId)

  if (!revision) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 })
  }

  return Response.json(revision)
}

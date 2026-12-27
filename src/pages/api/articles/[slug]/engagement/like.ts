import type { APIContext } from "astro"

import { getCurrentUser } from "@/lib/auth"
import { isArticlePublished } from "@/lib/content"
import { toggleLike } from "@/lib/behavior"

export async function POST({ params }: Pick<APIContext, "params">) {
  const slug = params.slug ?? ""
  if (!(await isArticlePublished(slug))) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 })
  }

  const user = await getCurrentUser()

  if (!user) {
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })
  }

  const result = await toggleLike(slug, user.id)
  return Response.json(result)
}

import type { APIContext } from "astro"

import {
  attachBehaviorViewerCookie,
  getOrCreateBehaviorViewerId,
} from "@/lib/behavior-session"
import { isArticlePublished } from "@/lib/content"
import { recordPageView } from "@/lib/behavior"

export async function POST({ params }: Pick<APIContext, "params">) {
  const slug = params.slug ?? ""
  if (!(await isArticlePublished(slug))) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 })
  }

  const { viewerId, isNew } = await getOrCreateBehaviorViewerId()
  const result = await recordPageView(slug, viewerId)
  const response = Response.json(result)

  return attachBehaviorViewerCookie(response, {
    viewerId,
    shouldSet: isNew,
  })
}

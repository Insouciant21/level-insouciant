import {
  getEngagementSnapshot,
  recordViewOnce,
  isBehaviorStorageEnabled,
} from "@/lib/behavior"
import { getCurrentUser, getUserDisplayName } from "@/lib/auth"
import {
  attachBehaviorViewerCookie,
  getOrCreateBehaviorViewerId,
} from "@/lib/behavior-session"
import { isArticlePublished } from "@/lib/content"

type RouteProps = {
  params: Promise<{
    slug: string
  }>
}

export function GET(_request: Request, props: RouteProps) {
  return engagement(props)
}

export async function POST(request: Request, props: RouteProps) {
  const token = request.headers.get("Idempotency-Key")
  if (!token || !/^[0-9a-f]{32}$/i.test(token)) {
    return Response.json({ error: "INVALID_VIEW_KEY" }, { status: 400 })
  }
  return engagement(props, token.toLowerCase())
}

async function engagement({ params }: RouteProps, token?: string) {
  const { slug } = await params
  if (!(await isArticlePublished(slug))) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 })
  }

  const [user, session] = await Promise.all([
    getCurrentUser(),
    getOrCreateBehaviorViewerId(),
  ])
  try {
    const storageEnabled = isBehaviorStorageEnabled()
    if (token && storageEnabled)
      await recordViewOnce(slug, session.viewerId, token)
    const snapshot = await getEngagementSnapshot(slug, user?.id)
    const response = Response.json({
      ...snapshot,
      ...(token ? { viewRecorded: storageEnabled } : {}),
      isAuthenticated: Boolean(user),
      currentUserName: user ? getUserDisplayName(user) : null,
    })

    return attachBehaviorViewerCookie(response, {
      viewerId: session.viewerId,
      shouldSet: session.isNew,
    })
  } catch {
    return Response.json({ error: "ENGAGEMENT_UNAVAILABLE" }, { status: 503 })
  }
}

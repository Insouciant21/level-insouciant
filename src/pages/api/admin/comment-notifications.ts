import type { APIContext } from "astro"

import { getCurrentAdmin } from "@/lib/auth"
import { issueCommentBindCode } from "@/lib/notifications/bind-codes"
import {
  deleteSubscriptionById,
  listSubscriptionsForAdmin,
} from "@/lib/notifications/subscriptions"

export const prerender = false

function jsonResponse(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  })
}

export async function GET() {
  const admin = await getCurrentAdmin()
  if (!admin) {
    return jsonResponse({ error: "AUTH_REQUIRED" }, 401)
  }

  try {
    const subscriptions = await listSubscriptionsForAdmin()
    return jsonResponse({ subscriptions })
  } catch {
    return jsonResponse({ error: "COMMENT_NOTIFY_UNAVAILABLE" }, 503)
  }
}

export async function POST({ request }: Pick<APIContext, "request">) {
  const admin = await getCurrentAdmin()
  if (!admin) {
    return jsonResponse({ error: "AUTH_REQUIRED" }, 401)
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400)
  }

  const action =
    body !== null && typeof body === "object" && "action" in body
      ? (body as { action?: unknown }).action
      : null

  try {
    if (action === "issue-code") {
      const issued = await issueCommentBindCode()
      return jsonResponse(issued)
    }

    if (action === "revoke-subscription") {
      const subscriptionId =
        body !== null &&
        typeof body === "object" &&
        "subscriptionId" in body &&
        typeof (body as { subscriptionId?: unknown }).subscriptionId ===
          "string"
          ? (body as { subscriptionId: string }).subscriptionId
          : ""
      const removed = await deleteSubscriptionById(subscriptionId)
      if (!removed) {
        return jsonResponse({ error: "SUBSCRIPTION_NOT_FOUND" }, 404)
      }
      const subscriptions = await listSubscriptionsForAdmin()
      return jsonResponse({ subscriptions })
    }

    return jsonResponse({ error: "INVALID_ACTION" }, 400)
  } catch {
    return jsonResponse({ error: "COMMENT_NOTIFY_UNAVAILABLE" }, 503)
  }
}

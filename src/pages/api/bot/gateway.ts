import type { APIContext } from "astro"

import {
  BLOG_BOT_MANIFEST,
  handleGatewayEvent,
} from "@/lib/notifications/gateway-command"
import { verifyGatewaySignature } from "@/lib/notifications/gateway-signature"
import { isBehaviorStorageEnabled } from "@/lib/behavior"

export const prerender = false

const MAX_RAW_BODY_CHARS = 256 * 1024

export async function POST({ request }: Pick<APIContext, "request">) {
  const contentType = request.headers.get("content-type") ?? ""
  if (!contentType.toLowerCase().includes("application/json")) {
    return Response.json({ error: "UNSUPPORTED_MEDIA_TYPE" }, { status: 415 })
  }

  const rawBody = await request.text()
  if (rawBody.length > MAX_RAW_BODY_CHARS) {
    return Response.json({ error: "PAYLOAD_TOO_LARGE" }, { status: 413 })
  }

  const verification = verifyGatewaySignature({
    rawBody,
    timestampHeader: request.headers.get("x-gateway-timestamp"),
    signatureHeader: request.headers.get("x-gateway-signature"),
    signatureNextHeader: request.headers.get("x-gateway-signature-next"),
    secret: process.env.BOT_GATEWAY_SIGNING_SECRET ?? "",
  })

  if (!verification.ok) {
    return Response.json(
      { error: verification.error },
      { status: verification.status }
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return Response.json({ error: "INVALID_JSON" }, { status: 400 })
  }

  const action = request.headers.get("x-gateway-action")?.trim()
  const isPing =
    action === "ping" ||
    (parsed !== null &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).type === "ping")

  if (isPing) {
    return Response.json({
      ok: true,
      name: BLOG_BOT_MANIFEST.name,
      description: BLOG_BOT_MANIFEST.description,
      manifest: BLOG_BOT_MANIFEST,
    })
  }

  if (action && action !== "event") {
    return Response.json({ error: "UNSUPPORTED_ACTION" }, { status: 400 })
  }

  if (!isBehaviorStorageEnabled()) {
    return Response.json(
      {
        action: "reply",
        messages: [
          {
            type: "text",
            text: "博客数据库暂未启用，暂时无法保存订阅。",
          },
        ],
      },
      { status: 200 }
    )
  }

  const result = await handleGatewayEvent(parsed)
  return Response.json(result.body, {
    status: result.status,
    headers: { "cache-control": "no-store" },
  })
}

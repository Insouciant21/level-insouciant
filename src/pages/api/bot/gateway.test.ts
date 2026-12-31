import { createHmac } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { POST } from "@/pages/api/bot/gateway"
import { isBehaviorStorageEnabled } from "@/lib/behavior"
import { handleGatewayEvent } from "@/lib/notifications/gateway-command"

vi.mock("@/lib/behavior", () => ({
  isBehaviorStorageEnabled: vi.fn(),
}))

vi.mock("@/lib/notifications/gateway-command", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/notifications/gateway-command")
  >("@/lib/notifications/gateway-command")
  return {
    ...actual,
    handleGatewayEvent: vi.fn(),
  }
})

function signedRequest(
  body: object,
  opts?: { secret?: string; headers?: Record<string, string> }
) {
  const secret = opts?.secret ?? "test-signing-secret"
  const raw = JSON.stringify(body)
  const ts = String(Math.floor(Date.now() / 1000))
  const sig =
    "v1=" + createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")
  return new Request("https://blog.moeblue.top/api/bot/gateway", {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-gateway-action": "event",
      "x-gateway-timestamp": ts,
      "x-gateway-signature": sig,
      ...(opts?.headers ?? {}),
    },
    body: raw,
  })
}

describe("POST /api/bot/gateway", () => {
  beforeEach(() => {
    vi.stubEnv("BOT_GATEWAY_SIGNING_SECRET", "test-signing-secret")
    vi.mocked(isBehaviorStorageEnabled).mockReturnValue(true)
    vi.mocked(handleGatewayEvent).mockResolvedValue({
      status: 200,
      body: { action: "reply", messages: [{ type: "text", text: "ok" }] },
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  it("answers gateway ping with manifest", async () => {
    const res = await POST({
      request: signedRequest(
        { version: 1, type: "ping", workerId: "blog-comments" },
        { headers: { "x-gateway-action": "ping" } }
      ),
    })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(json.manifest.commands.map((c: { name: string }) => c.name)).toEqual(
      ["bind", "unbind", "status"]
    )
    expect(handleGatewayEvent).not.toHaveBeenCalled()
  })

  it("rejects invalid signatures with 401", async () => {
    const res = await POST({
      request: signedRequest({ version: 1 }, { secret: "wrong-secret" }),
    })
    expect(res.status).toBe(401)
    expect(handleGatewayEvent).not.toHaveBeenCalled()
  })

  it("rejects non-JSON content type with 415", async () => {
    const res = await POST({
      request: new Request("https://blog.moeblue.top/api/bot/gateway", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello",
      }),
    })
    expect(res.status).toBe(415)
  })

  it("dispatches verified event envelopes to handleGatewayEvent", async () => {
    const payload = { version: 1, event: { text: "/blog bind" } }
    const res = await POST({ request: signedRequest(payload) })
    expect(res.status).toBe(200)
    expect(handleGatewayEvent).toHaveBeenCalledWith(payload)
  })
})

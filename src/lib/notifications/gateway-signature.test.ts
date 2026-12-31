import { createHmac } from "node:crypto"

import { describe, expect, it } from "vitest"

import { verifyGatewaySignature } from "@/lib/notifications/gateway-signature"

function sign(secret: string, ts: string, body: string) {
  return (
    "v1=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")
  )
}

describe("verifyGatewaySignature", () => {
  const secret = "gw_sec_test_secret_value"
  const body = JSON.stringify({ version: 1, type: "ping" })
  const ts = "1767246000"

  it("accepts a valid signature within the allowed time window", () => {
    const res = verifyGatewaySignature({
      rawBody: body,
      timestampHeader: ts,
      signatureHeader: sign(secret, ts, body),
      secret,
      nowSeconds: Number(ts) + 120,
    })
    expect(res).toEqual({ ok: true })
  })

  it("accepts signature-next header during key overlap", () => {
    const res = verifyGatewaySignature({
      rawBody: body,
      timestampHeader: ts,
      signatureHeader: "v1=" + "0".repeat(64),
      signatureNextHeader: sign(secret, ts, body),
      secret,
      nowSeconds: Number(ts),
    })
    expect(res.ok).toBe(true)
  })

  it("rejects stale timestamps, tampered bodies, wrong secrets, and missing config", () => {
    const good = sign(secret, ts, body)
    expect(
      verifyGatewaySignature({
        rawBody: body,
        timestampHeader: ts,
        signatureHeader: good,
        secret,
        nowSeconds: Number(ts) + 301,
      })
    ).toMatchObject({ ok: false, error: "TIMESTAMP_SKEW" })

    expect(
      verifyGatewaySignature({
        rawBody: body + " ",
        timestampHeader: ts,
        signatureHeader: good,
        secret,
        nowSeconds: Number(ts),
      }).ok
    ).toBe(false)

    expect(
      verifyGatewaySignature({
        rawBody: body,
        timestampHeader: ts,
        signatureHeader: sign("other-secret", ts, body),
        secret,
        nowSeconds: Number(ts),
      }).ok
    ).toBe(false)

    expect(
      verifyGatewaySignature({
        rawBody: body,
        timestampHeader: ts,
        signatureHeader: good,
        secret: "",
        nowSeconds: Number(ts),
      })
    ).toMatchObject({ ok: false, status: 503 })
  })
})

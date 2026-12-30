#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from "node:crypto"

const PRESETS = {
  picgo: {
    pool: "picgo",
    scopes: ["assets:upload", "assets:trash"],
  },
  blog: {
    pool: "blog",
    scopes: [
      "assets:read",
      "assets:upload",
      "assets:rename",
      "assets:trash",
      "assets:restore",
      "assets:delete",
      "changes:read",
      "uploads:delegate",
    ],
  },
  agent: {
    pool: "default",
    scopes: ["assets:read", "assets:upload", "uploads:delegate"],
  },
}

const rawArgs = process.argv.slice(2)
let jsonMode = false
let poolOverride = null
const positional = []

for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i]
  if (arg === "--json") {
    jsonMode = true
  } else if (arg === "--pool") {
    poolOverride = rawArgs[++i] ?? null
  } else {
    positional.push(arg)
  }
}

const name = positional[0] || "bootstrap-token"
const presetOrScopes = positional[1] || "blog"
const preset = presetOrScopes in PRESETS ? PRESETS[presetOrScopes] : null
const scopes = preset
  ? preset.scopes
  : presetOrScopes
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
const pool = (poolOverride || preset?.pool || "default").trim()

const id = randomUUID()
const secret = `im_${randomBytes(32).toString("base64url")}`
const prefix = secret.slice(0, 10)
const digest = createHash("sha256").update(secret).digest("hex")
const createdAt = new Date().toISOString()

const sqlEscape = (value) => value.replace(/'/g, "''")
const sql = `INSERT INTO api_tokens (id, name, prefix, digest, pool, scopes, created_at) VALUES ('${sqlEscape(id)}', '${sqlEscape(name)}', '${sqlEscape(prefix)}', '${sqlEscape(digest)}', '${sqlEscape(pool)}', '${sqlEscape(scopes.join(","))}', '${sqlEscape(createdAt)}');`

if (jsonMode) {
  console.log(JSON.stringify({ id, name, prefix, pool, scopes, secret, sql }))
} else {
  console.log("Token Name :", name)
  console.log("Pool       :", pool)
  console.log("Scopes     :", scopes.join(","))
  console.log("Secret     :", secret)
  console.log("SQL        :", sql)
}

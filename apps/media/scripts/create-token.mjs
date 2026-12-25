#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from "node:crypto"

const PRESETS = {
  picgo: ["assets:upload"],
  blog: [
    "assets:read",
    "assets:upload",
    "assets:rename",
    "assets:trash",
    "assets:restore",
    "assets:purge",
    "changes:read",
    "uploads:delegate",
  ],
  agent: ["assets:read", "assets:upload", "uploads:delegate"],
}

const args = process.argv.slice(2)
const name = args[0] || "bootstrap-token"
const presetOrScopes = args[1] || "blog"
const scopes =
  presetOrScopes in PRESETS
    ? PRESETS[presetOrScopes]
    : presetOrScopes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)

const id = randomUUID()
const secret = `im_${randomBytes(32).toString("base64url")}`
const prefix = secret.slice(0, 10)
const digest = createHash("sha256").update(secret).digest("hex")
const createdAt = new Date().toISOString()

const sqlEscape = (value) => value.replace(/'/g, "''")
const sql = `INSERT INTO api_tokens (id, name, prefix, digest, scopes, created_at) VALUES ('${sqlEscape(id)}', '${sqlEscape(name)}', '${sqlEscape(prefix)}', '${sqlEscape(digest)}', '${sqlEscape(scopes.join(","))}', '${sqlEscape(createdAt)}');`

if (args.includes("--json")) {
  console.log(JSON.stringify({ id, name, prefix, scopes, secret, sql }))
} else {
  console.log("Token Name :", name)
  console.log("Scopes     :", scopes.join(","))
  console.log("Secret     :", secret)
  console.log("SQL        :", sql)
}

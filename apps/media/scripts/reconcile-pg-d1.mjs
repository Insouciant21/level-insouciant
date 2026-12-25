#!/usr/bin/env node
/**
 * Reconcile PostgreSQL MediaAsset rows against the standalone Media Service API
 * and optionally verify live R2 public URLs via HTTP HEAD.
 *
 * Usage:
 *   DATABASE_URL=... MEDIA_SERVICE_URL=https://media.moeblue.top MEDIA_SERVICE_TOKEN=... \
 *     node apps/media/scripts/reconcile-pg-d1.mjs [--pg-json file.json] [--check-http]
 */
import { readFile } from "node:fs/promises"
import process from "node:process"

function parseArgs(argv) {
  const args = {
    pgJson: null,
    checkHttp: false,
    allowExtraRemote: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--pg-json") args.pgJson = argv[++i] ?? null
    else if (token === "--check-http") args.checkHttp = true
    else if (token === "--allow-extra-remote") args.allowExtraRemote = true
    else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node apps/media/scripts/reconcile-pg-d1.mjs [--pg-json file.json] [--check-http] [--allow-extra-remote]"
      )
      process.exit(0)
    }
  }
  return args
}

async function loadPgAssets(pgJson) {
  if (pgJson) {
    const raw = await readFile(pgJson, "utf8")
    return JSON.parse(raw)
  }
  const databaseUrl = process.env.DATABASE_URL?.trim()
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required when --pg-json is not provided")
  }
  const { Client } = await import("pg")
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const res = await client.query(`
      SELECT id, "displayName", provider, "objectKey", "publicUrl", "mimeType", "sizeBytes", status
      FROM "MediaAsset"
      WHERE provider = 'R2' AND status IN ('ACTIVE', 'TRASHED')
      ORDER BY "createdAt" ASC, id ASC
    `)
    return res.rows
  } finally {
    await client.end()
  }
}

async function fetchAllRemoteAssets(baseUrl, token) {
  const items = []
  let page = 1
  while (true) {
    const res = await fetch(
      `${baseUrl}/api/v1/assets?status=all&page=${page}&pageSize=100`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    )
    if (!res.ok) {
      throw new Error(`Remote media API returned HTTP ${res.status}`)
    }
    const body = await res.json()
    items.push(...body.items)
    if (page >= body.totalPages || body.items.length === 0) {
      break
    }
    page += 1
  }
  return items
}

export function diffPgAndRemoteAssets(pgRows, remoteRows) {
  const remoteById = new Map(remoteRows.map((row) => [row.id, row]))
  const pgById = new Map(pgRows.map((row) => [row.id, row]))

  const missingInRemote = []
  const mismatched = []
  const extraInRemote = []

  for (const pg of pgRows) {
    const remote = remoteById.get(pg.id)
    if (!remote) {
      missingInRemote.push({ id: pg.id, objectKey: pg.objectKey, publicUrl: pg.publicUrl })
      continue
    }
    const diffs = []
    if (
      pg.displayName !== undefined &&
      remote.displayName !== pg.displayName
    ) {
      diffs.push(
        `displayName: pg=${pg.displayName} remote=${remote.displayName}`
      )
    }
    if (pg.status !== undefined && remote.status !== pg.status) {
      diffs.push(`status: pg=${pg.status} remote=${remote.status}`)
    }
    if (remote.objectKey !== pg.objectKey) {
      diffs.push(`objectKey: pg=${pg.objectKey} remote=${remote.objectKey}`)
    }
    if (remote.publicUrl !== pg.publicUrl) {
      diffs.push(`publicUrl: pg=${pg.publicUrl} remote=${remote.publicUrl}`)
    }
    if (remote.mimeType !== pg.mimeType) {
      diffs.push(`mimeType: pg=${pg.mimeType} remote=${remote.mimeType}`)
    }
    if (Number(remote.sizeBytes) !== Number(pg.sizeBytes)) {
      diffs.push(`sizeBytes: pg=${pg.sizeBytes} remote=${remote.sizeBytes}`)
    }
    if (diffs.length > 0) {
      mismatched.push({ id: pg.id, diffs })
    }
  }

  for (const remote of remoteRows) {
    if (!pgById.has(remote.id)) {
      extraInRemote.push({
        id: remote.id,
        objectKey: remote.objectKey,
        status: remote.status,
      })
    }
  }

  return {
    pgCount: pgRows.length,
    remoteCount: remoteRows.length,
    missingInRemote,
    mismatched,
    extraInRemote,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const baseUrl = process.env.MEDIA_SERVICE_URL?.trim().replace(/\/+$/, "")
  const token = process.env.MEDIA_SERVICE_TOKEN?.trim()
  if (!baseUrl || !token) {
    throw new Error("MEDIA_SERVICE_URL and MEDIA_SERVICE_TOKEN are required")
  }

  const [pgRows, remoteRows] = await Promise.all([
    loadPgAssets(args.pgJson),
    fetchAllRemoteAssets(baseUrl, token),
  ])

  const report = diffPgAndRemoteAssets(pgRows, remoteRows)
  const httpFailures = []

  if (args.checkHttp) {
    for (const row of remoteRows) {
      const head = await fetch(row.publicUrl, {
        method: "HEAD",
        headers: { "User-Agent": "level-insouciant-reconcile/1.0" },
      })
      const contentLength = Number(head.headers.get("content-length") ?? -1)
      if (!head.ok || (contentLength >= 0 && contentLength !== Number(row.sizeBytes))) {
        httpFailures.push({
          id: row.id,
          publicUrl: row.publicUrl,
          httpStatus: head.status,
          expectedBytes: Number(row.sizeBytes),
          actualBytes: contentLength,
        })
      }
    }
  }

  const fullReport = { ...report, httpFailures }
  console.log(JSON.stringify(fullReport, null, 2))

  if (
    report.missingInRemote.length > 0 ||
    report.mismatched.length > 0 ||
    (!args.allowExtraRemote && report.extraInRemote.length > 0) ||
    httpFailures.length > 0
  ) {
    process.exit(1)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}

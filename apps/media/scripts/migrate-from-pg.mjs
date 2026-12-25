#!/usr/bin/env node
/**
 * Audit PostgreSQL MediaAsset rows and generate idempotent D1 SQL (`INSERT OR IGNORE`)
 * preserving exact id, object_key, public_url, metadata, and timestamps.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node apps/media/scripts/migrate-from-pg.mjs --out /tmp/d1-backfill.sql
 *   node apps/media/scripts/migrate-from-pg.mjs --input /tmp/pg-assets.json --out /tmp/d1-backfill.sql
 */
import { readFile, writeFile } from "node:fs/promises"
import process from "node:process"

function parseArgs(argv) {
  const args = {
    input: null,
    out: null,
    manifest: null,
    allowNonR2: false,
    allowFailed: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--input") args.input = argv[++i] ?? null
    else if (token === "--out") args.out = argv[++i] ?? null
    else if (token === "--manifest") args.manifest = argv[++i] ?? null
    else if (token === "--allow-non-r2") args.allowNonR2 = true
    else if (token === "--allow-failed") args.allowFailed = true
    else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node apps/media/scripts/migrate-from-pg.mjs [--input file.json] [--out backfill.sql] [--manifest manifest.json] [--allow-non-r2] [--allow-failed]"
      )
      process.exit(0)
    }
  }
  return args
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Invalid numeric value: ${value}`)
    return String(value)
  }
  return `'${String(value).replace(/'/g, "''")}'`
}

function normalizeSearchText(displayName, originalFilename) {
  return `${String(displayName ?? "").trim()} ${String(originalFilename ?? "").trim()}`
    .trim()
    .toLowerCase()
}

function toIsoString(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp: ${String(value)}`)
  }
  return date.toISOString()
}

async function loadPgAssets(args) {
  if (args.input) {
    const raw = await readFile(args.input, "utf8")
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      throw new Error("--input JSON must be an array of MediaAsset rows")
    }
    return parsed
  }

  const databaseUrl = process.env.DATABASE_URL?.trim()
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required when --input is not provided")
  }

  const { Client } = await import("pg")
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const res = await client.query(`
      SELECT
        id,
        "displayName",
        provider,
        "objectKey",
        "publicUrl",
        "originalFilename",
        "mimeType",
        "sizeBytes",
        status,
        "createdAt",
        "updatedAt"
      FROM "MediaAsset"
      ORDER BY "createdAt" ASC, id ASC
    `)
    return res.rows
  } finally {
    await client.end()
  }
}

export function buildMigrationPlan(rows, options = {}) {
  const counts = new Map()
  const warnings = []
  const eligible = []

  for (const row of rows) {
    const provider = String(row.provider ?? "").toUpperCase()
    const status = String(row.status ?? "").toUpperCase()
    const key = `${provider}:${status}`
    counts.set(key, (counts.get(key) ?? 0) + 1)

    if (provider !== "R2") {
      if (!options.allowNonR2) {
        throw new Error(
          `Found non-R2 MediaAsset (${row.id}, provider=${provider}). Re-run with --allow-non-r2 to skip non-R2 rows explicitly.`
        )
      }
      warnings.push(`Skipped non-R2 asset ${row.id} (${provider})`)
      continue
    }

    if (status === "DELETING" || status === "DELETE_FAILED") {
      if (!options.allowFailed) {
        throw new Error(
          `Found unfinished deletion MediaAsset (${row.id}, status=${status}). Resolve or re-run with --allow-failed.`
        )
      }
      warnings.push(`Skipped ${status} asset ${row.id}`)
      continue
    }

    if (status === "DELETED") {
      warnings.push(`Skipped DELETED tombstone ${row.id}`)
      continue
    }

    const mappedStatus = status === "TRASHED" ? "TRASHED" : "ACTIVE"
    const createdAt = toIsoString(row.createdAt) ?? new Date().toISOString()
    const updatedAt = toIsoString(row.updatedAt) ?? createdAt
    const trashedAt =
      mappedStatus === "TRASHED"
        ? toIsoString(row.trashedAt) ?? updatedAt
        : null

    eligible.push({
      id: String(row.id),
      displayName: String(row.displayName),
      objectKey: String(row.objectKey),
      publicUrl: String(row.publicUrl),
      originalFilename: String(row.originalFilename),
      mimeType: String(row.mimeType),
      sizeBytes: Number(row.sizeBytes),
      status: mappedStatus,
      version: 1,
      searchText: normalizeSearchText(row.displayName, row.originalFilename),
      createdAt,
      updatedAt,
      trashedAt,
    })
  }

  const statements = eligible.map(
    (asset) =>
      `INSERT OR IGNORE INTO assets (id, display_name, object_key, public_url, original_filename, mime_type, size_bytes, etag, status, version, search_text, created_by, created_at, updated_at, trashed_at, deleted_at) VALUES (${[
        sqlLiteral(asset.id),
        sqlLiteral(asset.displayName),
        sqlLiteral(asset.objectKey),
        sqlLiteral(asset.publicUrl),
        sqlLiteral(asset.originalFilename),
        sqlLiteral(asset.mimeType),
        sqlLiteral(asset.sizeBytes),
        "NULL",
        sqlLiteral(asset.status),
        sqlLiteral(asset.version),
        sqlLiteral(asset.searchText),
        "NULL",
        sqlLiteral(asset.createdAt),
        sqlLiteral(asset.updatedAt),
        sqlLiteral(asset.trashedAt),
        "NULL",
      ].join(", ")});`
  )

  return {
    summary: Object.fromEntries(counts.entries()),
    totalInput: rows.length,
    eligibleCount: eligible.length,
    warnings,
    eligible,
    sql: `${statements.join("\n")}\n`,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const rows = await loadPgAssets(args)
  const plan = buildMigrationPlan(rows, {
    allowNonR2: args.allowNonR2,
    allowFailed: args.allowFailed,
  })

  console.error("PG MediaAsset Audit Summary:", JSON.stringify(plan.summary))
  console.error(
    `Eligible for D1 backfill: ${plan.eligibleCount} / ${plan.totalInput}`
  )
  for (const warning of plan.warnings) {
    console.error("WARN:", warning)
  }

  if (args.manifest) {
    await writeFile(
      args.manifest,
      `${JSON.stringify(plan.eligible, null, 2)}\n`,
      "utf8"
    )
    console.error(`Wrote manifest to ${args.manifest}`)
  }

  if (args.out) {
    await writeFile(args.out, plan.sql, "utf8")
    console.error(`Wrote idempotent D1 SQL to ${args.out}`)
  } else {
    process.stdout.write(plan.sql)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}

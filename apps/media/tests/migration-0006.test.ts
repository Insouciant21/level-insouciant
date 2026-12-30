import { applyD1Migrations } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"

describe("migration 0006_pools_and_ref_gc backfill", () => {
  it("migrates legacy tokens, assets (including PURGE_FAILED and PURGING), and historical/orphaned events safely", async () => {
    const pre0006 = env.TEST_MIGRATIONS.filter(
      (m) => !m.name.startsWith("0006_")
    )
    const migration0006 = env.TEST_MIGRATIONS.filter((m) =>
      m.name.startsWith("0006_")
    )
    expect(migration0006).toHaveLength(1)

    await applyD1Migrations(env.DB, pre0006)

    const nowIso = "2026-12-29T12:00:00.000Z"
    const pastIso = "2026-12-28T12:00:00.000Z"

    // Seed legacy tokens (blog with assets:purge, picgo, and generic agent)
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO api_tokens (id, name, prefix, digest, scopes, created_at)
         VALUES ('tok-blog', 'blog-server-prod', 'im_blog001', 'digest-blog', 'assets:read,assets:upload,assets:trash,assets:restore,assets:purge,changes:read', ?)`
      ).bind(pastIso),
      env.DB.prepare(
        `INSERT INTO api_tokens (id, name, prefix, digest, scopes, created_at)
         VALUES ('tok-picgo', 'picgo-windows', 'im_picg001', 'digest-picgo', 'assets:upload,assets:trash', ?)`
      ).bind(pastIso),
      env.DB.prepare(
        `INSERT INTO api_tokens (id, name, prefix, digest, scopes, created_at)
         VALUES ('tok-agent', 'mcp-agent', 'im_agen001', 'digest-agent', 'assets:read,assets:upload', ?)`
      ).bind(pastIso),
    ])

    // Seed legacy assets across statuses and creators
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO assets (
          id, display_name, object_key, public_url, original_filename, mime_type,
          size_bytes, status, version, search_text, created_by, created_at, updated_at
        ) VALUES ('a-blog-legacy', 'legacy.png', 'images/legacy.png', 'https://pic.test/images/legacy.png', 'legacy.png', 'image/png', 100, 'ACTIVE', 1, 'legacy.png', NULL, ?, ?)`
      ).bind(pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO assets (
          id, display_name, object_key, public_url, original_filename, mime_type,
          size_bytes, status, version, search_text, created_by, created_at, updated_at
        ) VALUES ('a-picgo', 'snap.png', 'images/snap.png', 'https://pic.test/images/snap.png', 'snap.png', 'image/png', 120, 'ACTIVE', 1, 'snap.png', 'tok-picgo', ?, ?)`
      ).bind(pastIso, pastIso),
      env.DB.prepare(
        `INSERT INTO assets (
          id, display_name, object_key, public_url, original_filename, mime_type,
          size_bytes, status, version, search_text, created_by, created_at, updated_at, trashed_at
        ) VALUES ('a-purge-failed', 'pf.png', 'images/pf.png', 'https://pic.test/images/pf.png', 'pf.png', 'image/png', 140, 'PURGE_FAILED', 3, 'pf.png', 'tok-blog', ?, ?, ?)`
      ).bind(pastIso, nowIso, pastIso),
      env.DB.prepare(
        `INSERT INTO assets (
          id, display_name, object_key, public_url, original_filename, mime_type,
          size_bytes, status, version, search_text, created_by, created_at, updated_at, trashed_at, claim_token
        ) VALUES ('a-purging', 'purging.png', 'images/purging.png', 'https://pic.test/images/purging.png', 'purging.png', 'image/png', 160, 'PURGING', 4, 'purging.png', 'tok-blog', ?, ?, ?, 'claim-1')`
      ).bind(pastIso, nowIso, pastIso),
      env.DB.prepare(
        `INSERT INTO assets (
          id, display_name, object_key, public_url, original_filename, mime_type,
          size_bytes, status, version, search_text, created_by, created_at, updated_at, deleted_at
        ) VALUES ('a-deleted', 'del.png', 'images/del.png', 'https://pic.test/images/del.png', 'del.png', 'image/png', 180, 'DELETED', 5, 'del.png', 'tok-blog', ?, ?, ?)`
      ).bind(pastIso, nowIso, nowIso),
    ])

    // Seed historical asset_events including an orphaned PURGED event with no row in assets
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO asset_events (asset_id, asset_version, event_type, payload, created_at)
         VALUES ('a-blog-legacy', 1, 'CREATED', '{"id":"a-blog-legacy","createdBy":null}', ?)`
      ).bind(pastIso),
      env.DB.prepare(
        `INSERT INTO asset_events (asset_id, asset_version, event_type, payload, created_at)
         VALUES ('a-picgo', 1, 'CREATED', '{"id":"a-picgo","createdBy":"tok-picgo"}', ?)`
      ).bind(pastIso),
      env.DB.prepare(
        `INSERT INTO asset_events (asset_id, asset_version, event_type, payload, created_at)
         VALUES ('a-orphan-blog-del', 2, 'PURGED', '{"id":"a-orphan-blog-del","createdBy":null}', ?)`
      ).bind(nowIso),
      env.DB.prepare(
        `INSERT INTO asset_events (asset_id, asset_version, event_type, payload, created_at)
         VALUES ('a-orphan-tok-del', 2, 'PURGED', '{"id":"a-orphan-tok-del","createdBy":"tok-blog"}', ?)`
      ).bind(nowIso),
    ])

    // Apply migration 0006
    await applyD1Migrations(env.DB, migration0006)

    // 1. Tokens mapped to pools & assets:purge rewritten to assets:delete
    const tokens = await env.DB.prepare(
      `SELECT id, pool, scopes FROM api_tokens ORDER BY id ASC`
    ).all<{ id: string; pool: string; scopes: string }>()
    expect(tokens.results).toEqual([
      { id: "tok-agent", pool: "default", scopes: "assets:read,assets:upload" },
      {
        id: "tok-blog",
        pool: "blog",
        scopes:
          "assets:read,assets:upload,assets:trash,assets:restore,assets:delete,changes:read",
      },
      { id: "tok-picgo", pool: "picgo", scopes: "assets:upload,assets:trash" },
    ])

    // 2. Legacy PURGE_FAILED fails closed -> LIVE object + TRASHED holding ref (GC cannot delete it!)
    const pfObj = await env.DB.prepare(
      `SELECT gc_state, unreferenced_at FROM media_objects WHERE id = 'a-purge-failed'`
    ).first<{ gc_state: string; unreferenced_at: string | null }>()
    expect(pfObj).toEqual({ gc_state: "LIVE", unreferenced_at: null })

    const pfRef = await env.DB.prepare(
      `SELECT pool, status, version FROM pool_assets WHERE object_id = 'a-purge-failed'`
    ).first<{ pool: string; status: string; version: number }>()
    expect(pfRef).toEqual({ pool: "blog", status: "TRASHED", version: 3 })

    // 3. Legacy PURGING -> PURGING object + REMOVED ref (version bumped) + UNLINKED event emitted
    const purgingObj = await env.DB.prepare(
      `SELECT gc_state FROM media_objects WHERE id = 'a-purging'`
    ).first<{ gc_state: string }>()
    expect(purgingObj).toEqual({ gc_state: "PURGING" })

    const purgingRef = await env.DB.prepare(
      `SELECT pool, status, version FROM pool_assets WHERE object_id = 'a-purging'`
    ).first<{ pool: string; status: string; version: number }>()
    expect(purgingRef).toEqual({ pool: "blog", status: "REMOVED", version: 5 })

    const purgingEvent = await env.DB.prepare(
      `SELECT pool, asset_version, event_type FROM asset_events WHERE asset_id = 'a-purging'`
    ).first<{ pool: string; asset_version: number; event_type: string }>()
    expect(purgingEvent).toEqual({
      pool: "blog",
      asset_version: 5,
      event_type: "UNLINKED",
    })

    // 4. Legacy NULL creator -> blog, picgo creator -> picgo, DELETED -> PURGED + REMOVED
    const allRefs = await env.DB.prepare(
      `SELECT object_id, pool, status FROM pool_assets ORDER BY object_id ASC`
    ).all<{ object_id: string; pool: string; status: string }>()
    expect(allRefs.results).toEqual([
      { object_id: "a-blog-legacy", pool: "blog", status: "ACTIVE" },
      { object_id: "a-deleted", pool: "blog", status: "REMOVED" },
      { object_id: "a-picgo", pool: "picgo", status: "ACTIVE" },
      { object_id: "a-purge-failed", pool: "blog", status: "TRASHED" },
      { object_id: "a-purging", pool: "blog", status: "REMOVED" },
    ])

    // 5. Historical and orphaned events keep deterministic pools (never dropped into default for blog assets)
    const events = await env.DB.prepare(
      `SELECT asset_id, pool, event_type FROM asset_events ORDER BY asset_id ASC`
    ).all<{ asset_id: string; pool: string; event_type: string }>()
    expect(events.results).toEqual([
      { asset_id: "a-blog-legacy", pool: "blog", event_type: "CREATED" },
      { asset_id: "a-orphan-blog-del", pool: "blog", event_type: "PURGED" },
      { asset_id: "a-orphan-tok-del", pool: "blog", event_type: "PURGED" },
      { asset_id: "a-picgo", pool: "picgo", event_type: "CREATED" },
      { asset_id: "a-purging", pool: "blog", event_type: "UNLINKED" },
    ])
  })
})

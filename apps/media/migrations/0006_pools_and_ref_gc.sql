-- Pool-isolated reference counting and background object garbage collection.

CREATE TABLE IF NOT EXISTS pools (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  managed_by TEXT NOT NULL DEFAULT 'admin' CHECK (managed_by IN ('admin', 'external')),
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO pools (name, display_name, managed_by, created_at) VALUES
  ('default', '通用池', 'admin', '2026-01-01T00:00:00.000Z'),
  ('picgo', 'PicGo', 'admin', '2026-01-01T00:00:00.000Z'),
  ('blog', '博客', 'external', '2026-01-01T00:00:00.000Z');

-- Bind every API token to a pool and migrate legacy assets:purge -> assets:delete.
ALTER TABLE api_tokens ADD COLUMN pool TEXT NOT NULL DEFAULT 'default';

UPDATE api_tokens
SET pool = CASE
  WHEN (',' || replace(scopes, ' ', '') || ',') LIKE '%,assets:purge,%'
    OR (',' || replace(scopes, ' ', '') || ',') LIKE '%,changes:read,%'
    OR lower(name) LIKE 'blog%'
    THEN 'blog'
  WHEN lower(name) LIKE '%picgo%'
    THEN 'picgo'
  ELSE 'default'
END;

UPDATE api_tokens
SET scopes = replace(scopes, 'assets:purge', 'assets:delete')
WHERE instr(scopes, 'assets:purge') > 0;

CREATE INDEX IF NOT EXISTS idx_api_tokens_pool
  ON api_tokens (pool, created_at DESC);

-- Bind upload sessions to a pool.
ALTER TABLE upload_sessions ADD COLUMN pool TEXT NOT NULL DEFAULT 'default';

UPDATE upload_sessions
SET pool = COALESCE(
  (SELECT t.pool FROM api_tokens t WHERE t.id = upload_sessions.created_by),
  CASE
    WHEN created_by IS NULL THEN 'blog'
    ELSE 'default'
  END
);

-- Underlying physical R2 objects (deduplicated across pools, physically purged only by background GC).
CREATE TABLE IF NOT EXISTS media_objects (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  public_url TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  sha256 TEXT,
  etag TEXT,
  gc_state TEXT NOT NULL DEFAULT 'LIVE' CHECK (gc_state IN ('LIVE', 'PURGING', 'PURGE_FAILED', 'PURGED')),
  unreferenced_at TEXT,
  claim_token TEXT,
  purge_lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  purged_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_media_objects_live_sha256
  ON media_objects (sha256, size_bytes, mime_type)
  WHERE gc_state = 'LIVE' AND sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_media_objects_gc
  ON media_objects (gc_state, unreferenced_at, purge_lease_expires_at, updated_at);

CREATE INDEX IF NOT EXISTS idx_media_objects_created
  ON media_objects (created_at DESC, id DESC);

-- Per-pool reference rows (at most one row per (object_id, pool)).
CREATE TABLE IF NOT EXISTS pool_assets (
  object_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  display_name TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  search_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'TRASHED', 'REMOVED')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  trashed_at TEXT,
  removed_at TEXT,
  PRIMARY KEY (object_id, pool),
  FOREIGN KEY (object_id) REFERENCES media_objects(id),
  FOREIGN KEY (pool) REFERENCES pools(name)
);

CREATE INDEX IF NOT EXISTS idx_pool_assets_pool_status_created
  ON pool_assets (pool, status, created_at DESC, object_id DESC);

CREATE INDEX IF NOT EXISTS idx_pool_assets_object_status
  ON pool_assets (object_id, status);

-- Backfill physical objects from legacy assets table, preserving IDs and public URLs.
-- Fail-closed for legacy PURGE_FAILED rows: keep them LIVE with a TRASHED holding reference
-- so GC never deletes an R2 blob while external callers (e.g. Blog) have not finished cleanup.
INSERT INTO media_objects (
  id, object_key, public_url, mime_type, size_bytes, width, height, sha256, etag,
  gc_state, unreferenced_at, claim_token, purge_lease_expires_at,
  created_at, updated_at, purged_at
)
SELECT
  id,
  object_key,
  public_url,
  mime_type,
  size_bytes,
  width,
  height,
  sha256,
  etag,
  CASE status
    WHEN 'DELETED' THEN 'PURGED'
    WHEN 'PURGING' THEN 'PURGING'
    ELSE 'LIVE'
  END,
  CASE
    WHEN status IN ('ACTIVE', 'TRASHED', 'PURGE_FAILED', 'DELETED', 'PURGING') THEN NULL
    ELSE updated_at
  END,
  CASE WHEN status = 'PURGING' THEN claim_token ELSE NULL END,
  CASE WHEN status = 'PURGING' THEN purge_lease_expires_at ELSE NULL END,
  created_at,
  updated_at,
  CASE WHEN status = 'DELETED' THEN deleted_at ELSE NULL END
FROM assets;

-- Backfill per-pool references from legacy assets table.
INSERT INTO pool_assets (
  object_id, pool, display_name, original_filename, search_text,
  status, version, created_by, created_at, updated_at, trashed_at, removed_at
)
SELECT
  a.id,
  COALESCE(
    (SELECT t.pool FROM api_tokens t WHERE t.id = a.created_by),
    CASE
      WHEN a.created_by IS NULL THEN 'blog'
      ELSE 'default'
    END
  ),
  a.display_name,
  a.original_filename,
  a.search_text,
  CASE
    WHEN a.status = 'ACTIVE' THEN 'ACTIVE'
    WHEN a.status IN ('TRASHED', 'PURGE_FAILED') THEN 'TRASHED'
    ELSE 'REMOVED'
  END,
  CASE
    WHEN a.status = 'PURGING' THEN a.version + 1
    ELSE a.version
  END,
  a.created_by,
  a.created_at,
  a.updated_at,
  CASE
    WHEN a.status IN ('TRASHED', 'PURGE_FAILED') THEN COALESCE(a.trashed_at, a.updated_at)
    ELSE a.trashed_at
  END,
  CASE
    WHEN a.status IN ('ACTIVE', 'TRASHED', 'PURGE_FAILED') THEN NULL
    ELSE COALESCE(a.deleted_at, a.updated_at)
  END
FROM assets a;

-- Scope asset_events by pool deterministically (matching pool_assets backfill rules even for orphaned events).
ALTER TABLE asset_events ADD COLUMN pool TEXT NOT NULL DEFAULT 'default';

UPDATE asset_events
SET pool = COALESCE(
  (SELECT p.pool FROM pool_assets p WHERE p.object_id = asset_events.asset_id LIMIT 1),
  (
    SELECT t.pool
    FROM api_tokens t
    WHERE json_valid(asset_events.payload)
      AND t.id = json_extract(asset_events.payload, '$.createdBy')
  ),
  CASE
    WHEN json_valid(asset_events.payload)
      AND json_extract(asset_events.payload, '$.createdBy') IS NULL
      THEN 'blog'
    ELSE 'default'
  END
);

-- Emit an UNLINKED event for any legacy in-flight PURGING rows whose pool reference was marked REMOVED
-- so incremental consumers (e.g. Blog) observe the terminal transition before GC finishes R2 deletion.
INSERT INTO asset_events (pool, asset_id, asset_version, event_type, payload, created_at)
SELECT
  p.pool,
  p.object_id,
  p.version,
  'UNLINKED',
  json_object(
    'id', p.object_id,
    'pool', p.pool,
    'displayName', p.display_name,
    'objectKey', o.object_key,
    'publicUrl', o.public_url,
    'originalFilename', p.original_filename,
    'mimeType', o.mime_type,
    'sizeBytes', o.size_bytes,
    'width', o.width,
    'height', o.height,
    'sha256', o.sha256,
    'etag', o.etag,
    'status', 'REMOVED',
    'version', p.version,
    'createdBy', p.created_by,
    'createdAt', p.created_at,
    'updatedAt', p.updated_at,
    'trashedAt', p.trashed_at,
    'deletedAt', p.removed_at
  ),
  p.updated_at
FROM assets a
INNER JOIN pool_assets p ON p.object_id = a.id
INNER JOIN media_objects o ON o.id = a.id
WHERE a.status = 'PURGING';

CREATE INDEX IF NOT EXISTS idx_asset_events_pool_seq
  ON asset_events (pool, seq);

DROP TABLE assets;

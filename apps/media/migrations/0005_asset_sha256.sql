-- Store SHA-256 content hashes for atomic deduplication, session dedup/cleanup tracking,
-- and indexes for format/size filtering & sorting.

ALTER TABLE assets ADD COLUMN sha256 TEXT;

CREATE INDEX IF NOT EXISTS idx_assets_active_sha256
  ON assets (sha256, size_bytes, mime_type)
  WHERE status = 'ACTIVE' AND sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_assets_status_mime_size
  ON assets (status, mime_type, size_bytes DESC, id DESC);

ALTER TABLE upload_sessions ADD COLUMN deduplicated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE upload_sessions ADD COLUMN allow_cross_owner_dedup INTEGER NOT NULL DEFAULT 0;
ALTER TABLE upload_sessions ADD COLUMN cleanup_object_key TEXT;
ALTER TABLE upload_sessions ADD COLUMN expected_sha256 TEXT;

CREATE INDEX IF NOT EXISTS idx_upload_sessions_cleanup_key
  ON upload_sessions (cleanup_object_key)
  WHERE cleanup_object_key IS NOT NULL;

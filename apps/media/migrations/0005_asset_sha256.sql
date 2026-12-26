-- Store SHA-256 content hashes for deduplication and add index for format/size queries

ALTER TABLE assets ADD COLUMN sha256 TEXT;

CREATE INDEX IF NOT EXISTS idx_assets_active_sha256
  ON assets (sha256)
  WHERE status = 'ACTIVE' AND sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_assets_status_mime_size
  ON assets (status, mime_type, size_bytes DESC, id DESC);

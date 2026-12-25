-- Exclusive purge leases on assets and active upload leases on upload_sessions

ALTER TABLE assets ADD COLUMN claim_token TEXT;
ALTER TABLE assets ADD COLUMN purge_lease_expires_at TEXT;

ALTER TABLE upload_sessions ADD COLUMN lease_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_assets_purge_reconcile
  ON assets (status, purge_lease_expires_at, updated_at);

CREATE INDEX IF NOT EXISTS idx_upload_sessions_lease
  ON upload_sessions (status, lease_expires_at, expires_at);

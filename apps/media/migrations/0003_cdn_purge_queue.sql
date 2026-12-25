-- Retry queue for best-effort Cloudflare Zone CDN cache purges after R2/D1 deletion

CREATE TABLE IF NOT EXISTS cdn_purge_queue (
  url TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cdn_purge_queue_retry
  ON cdn_purge_queue (next_retry_at);

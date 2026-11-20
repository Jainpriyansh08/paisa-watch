-- Phase 2: statement imports, transfer pairing, interactive notifications.

CREATE TABLE import_jobs (
  id            TEXT PRIMARY KEY,
  file_name     TEXT,
  file_sha256   TEXT NOT NULL,
  content       TEXT,                         -- decoded statement text; cleared after commit/cancel
  account_id    TEXT,                         -- NULL until detected or chosen
  status        TEXT NOT NULL CHECK (status IN ('needs_account','preview','committing','committed','cancelled','failed')),
  summary       TEXT,                         -- JSON
  progress      TEXT,                         -- JSON running totals while committing in chunks
  channel       TEXT NOT NULL,                -- 'telegram' | 'api'
  created_at    TEXT NOT NULL,
  committed_at  TEXT
);
CREATE INDEX import_jobs_status ON import_jobs(status, created_at);

ALTER TABLE transactions ADD COLUMN pair_txn_id TEXT;      -- the other leg of a self-transfer
ALTER TABLE notification_events ADD COLUMN markup TEXT;     -- Telegram inline keyboard JSON

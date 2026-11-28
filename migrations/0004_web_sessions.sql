-- Phase 4: dashboard sign-in (Telegram magic link) and sessions. Only SHA-256 hashes of secrets are stored.

CREATE TABLE login_tokens (
  token_hash  TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);

CREATE TABLE sessions (
  id_hash       TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  user_agent    TEXT,
  revoked_at    TEXT
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

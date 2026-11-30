-- Phase 5: statement PDFs waiting to be imported (from Gmail or Telegram), and savings goals.

-- PDFs are decrypted and read in the dashboard (the password never reaches the server). The file is kept
-- only until it is imported or dismissed, then the content is deleted.
CREATE TABLE pending_documents (
  id            TEXT PRIMARY KEY,
  source        TEXT NOT NULL CHECK (source IN ('gmail','telegram')),
  sha256        TEXT NOT NULL UNIQUE,
  file_name     TEXT,
  subject       TEXT,
  sender        TEXT,
  size_bytes    INTEGER NOT NULL,
  content_b64   TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','imported','dismissed')),
  received_at   TEXT NOT NULL,
  closed_at     TEXT
);
CREATE INDEX pending_documents_status ON pending_documents(status, received_at);

CREATE TABLE goals (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  target_paise   INTEGER NOT NULL CHECK (target_paise > 0),
  target_date    TEXT,                          -- 'YYYY-MM-DD' (end of the target month)
  saved_paise    INTEGER NOT NULL DEFAULT 0,    -- amount already saved when the goal was set / manual updates
  pattern        TEXT,                          -- optional: payee whose investments/transfers count toward it (e.g. "ZERODHA", own savings a/c name)
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','archived')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

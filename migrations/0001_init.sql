-- Paisa Watch core schema. Money = INTEGER paise. Dates = 'YYYY-MM-DD' (Asia/Kolkata). Timestamps = ISO-8601 UTC.

CREATE TABLE accounts (
  id            TEXT PRIMARY KEY,               -- e.g. 'idfc_cc_1234', 'sbi_sb_5678'
  kind          TEXT NOT NULL CHECK (kind IN ('credit_card','savings','cash','investment','loan')),
  institution   TEXT NOT NULL,                  -- 'IDFC FIRST', 'SBI'
  mask          TEXT,                           -- last 4 only, never full numbers
  label         TEXT,
  is_liability  INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

-- Every input exactly as received. Layer-1 idempotency lives here.
CREATE TABLE raw_events (
  id               TEXT PRIMARY KEY,
  source           TEXT NOT NULL CHECK (source IN ('gmail','sms','statement','manual')),
  source_event_id  TEXT NOT NULL,               -- Gmail message id / sha256 of SMS / file+row hash
  sender           TEXT,
  subject          TEXT,
  body             TEXT,                        -- NULL when redacted (OTP) or past retention
  received_at      TEXT NOT NULL,               -- when the source received it (email/SMS time)
  ingested_at      TEXT NOT NULL,               -- when we processed it
  live             INTEGER NOT NULL DEFAULT 1,  -- 0 = backfill/import: never triggers live alerts
  status           TEXT NOT NULL CHECK (status IN ('received','parsed','ignored','unparsed','error')),
  parser           TEXT,
  detail           TEXT,                        -- ignore reason / parse error
  UNIQUE (source, source_event_id)
);
CREATE INDEX raw_events_status ON raw_events(status, ingested_at);

-- Canonical financial transactions: one row per real-world money movement.
CREATE TABLE transactions (
  id                  TEXT PRIMARY KEY,
  account_id          TEXT NOT NULL REFERENCES accounts(id),
  direction           TEXT NOT NULL CHECK (direction IN ('debit','credit')),
  amount_paise        INTEGER NOT NULL CHECK (amount_paise > 0),
  currency            TEXT NOT NULL DEFAULT 'INR',
  txn_date            TEXT NOT NULL,
  txn_time            TEXT,                     -- NULL when the source does not say; never invented
  kind                TEXT NOT NULL CHECK (kind IN
                        ('expense','refund','income','transfer','card_settlement','investment','debt_payment','reversal','unknown')),
  merchant_raw        TEXT,
  merchant            TEXT,
  reference           TEXT,                     -- UPI RRN / NEFT / IMPS ref when present
  bucket              TEXT NOT NULL DEFAULT 'uncategorised',
  category            TEXT NOT NULL DEFAULT 'Uncategorised',
  category_source     TEXT NOT NULL DEFAULT 'default',
  status              TEXT NOT NULL DEFAULT 'provisional' CHECK (status IN ('provisional','confirmed','needs_review','void')),
  confidence          TEXT NOT NULL DEFAULT 'high' CHECK (confidence IN ('high','medium','low')),
  first_seen_at       TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  notes               TEXT
);
CREATE UNIQUE INDEX transactions_account_ref ON transactions(account_id, reference) WHERE reference IS NOT NULL;
CREATE INDEX transactions_date ON transactions(txn_date);
CREATE INDEX transactions_match ON transactions(account_id, direction, amount_paise, txn_date);

-- Which raw events support which transaction (provenance). A raw event maps to at most one transaction.
CREATE TABLE transaction_sources (
  raw_event_id    TEXT PRIMARY KEY REFERENCES raw_events(id),
  transaction_id  TEXT NOT NULL REFERENCES transactions(id),
  source          TEXT NOT NULL,
  match_type      TEXT NOT NULL CHECK (match_type IN ('created','reference','fuzzy','manual')),
  confidence      TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX transaction_sources_txn ON transaction_sources(transaction_id);

CREATE TABLE category_rules (
  id           TEXT PRIMARY KEY,
  pattern      TEXT NOT NULL,                  -- case-insensitive substring of merchant
  bucket       TEXT NOT NULL,
  category     TEXT NOT NULL,
  kind         TEXT,                           -- optional accounting-kind override, e.g. 'transfer'
  priority     INTEGER NOT NULL DEFAULT 100,
  created_from TEXT NOT NULL,                  -- 'user' | 'correction'
  created_at   TEXT NOT NULL
);

CREATE TABLE review_items (
  id                 TEXT PRIMARY KEY,
  transaction_id     TEXT NOT NULL REFERENCES transactions(id),
  reason             TEXT NOT NULL,            -- 'possible_duplicate' | 'uncategorised' | 'low_confidence_parse' ...
  candidate_txn_id   TEXT,
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  created_at         TEXT NOT NULL,
  resolved_at        TEXT
);

CREATE TABLE notification_events (
  id               TEXT PRIMARY KEY,
  dedupe_key       TEXT NOT NULL UNIQUE,       -- one alert per txn/event, ever
  transaction_id   TEXT,
  kind             TEXT NOT NULL,              -- 'txn_alert' | 'stale_source' | 'digest' ...
  channel          TEXT NOT NULL DEFAULT 'telegram',
  level            TEXT NOT NULL CHECK (level IN ('quiet','loud')),
  text             TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','skipped')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  created_at       TEXT NOT NULL,
  sent_at          TEXT
);
CREATE INDEX notification_events_status ON notification_events(status);

CREATE TABLE source_heartbeats (
  source           TEXT PRIMARY KEY,           -- 'gmail', 'sms', 'telegram'
  last_seen_at     TEXT,                       -- any contact at all (incl. empty polls)
  last_event_at    TEXT,                       -- last time it delivered a real event
  last_error       TEXT,
  last_error_at    TEXT,
  last_count       INTEGER
);

CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL                         -- JSON
);

CREATE TABLE audit_log (
  id         TEXT PRIMARY KEY,
  entity     TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  action     TEXT NOT NULL,
  detail     TEXT,                             -- JSON
  actor      TEXT NOT NULL,                    -- 'system' | 'user' | 'telegram'
  at         TEXT NOT NULL
);
CREATE INDEX audit_entity ON audit_log(entity, entity_id);

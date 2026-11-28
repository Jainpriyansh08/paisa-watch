-- Phase 3: recurring obligations, category caps, reminders.

CREATE TABLE obligations (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  pattern          TEXT NOT NULL,                -- matched against merchant / payee (case-insensitive term)
  amount_paise     INTEGER NOT NULL CHECK (amount_paise > 0),
  tolerance_pct    INTEGER NOT NULL DEFAULT 15,  -- amount may vary by this much and still count as this bill
  due_day          INTEGER CHECK (due_day BETWEEN 1 AND 31),
  kind             TEXT NOT NULL CHECK (kind IN ('rent','emi','subscription','utility','insurance','sip','bill')),
  counts_in_limit  INTEGER NOT NULL DEFAULT 1,   -- 0 for savings/investments (reserved outside the spending plan)
  status           TEXT NOT NULL CHECK (status IN ('proposed','active','dismissed')),
  created_from     TEXT NOT NULL,                -- 'user' | 'detected'
  created_at       TEXT NOT NULL
);

CREATE TABLE category_budgets (
  category     TEXT PRIMARY KEY,
  limit_paise  INTEGER NOT NULL CHECK (limit_paise > 0),
  strict       INTEGER NOT NULL DEFAULT 1,      -- 1: every payment over the cap is a loud alert
  updated_at   TEXT NOT NULL
);

CREATE TABLE reminders (
  id          TEXT PRIMARY KEY,
  due_at      TEXT NOT NULL,
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','cancelled')),
  created_at  TEXT NOT NULL
);
CREATE INDEX reminders_due ON reminders(status, due_at);

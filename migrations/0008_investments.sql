-- Mutual-fund purchases confirmed by email (CAMS, KFintech, INDmoney). Separate from the ledger:
-- the bank debit for the same SIP is a ledger row already, so these never add to spending totals.
CREATE TABLE investments (
  id            TEXT PRIMARY KEY,
  fund          TEXT NOT NULL,
  fund_key      TEXT NOT NULL,          -- normalised scheme name, used to merge two emails about one purchase
  amount_paise  INTEGER,                -- NULL until an email that states it arrives
  txn_date      TEXT NOT NULL,
  platforms     TEXT NOT NULL,          -- e.g. "INDmoney,CAMS"
  folio         TEXT,
  bank_mask     TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX investments_lookup ON investments(fund_key, txn_date);

-- Which raw emails fed which investment row (also keeps them out of the orphan-recovery sweep).
CREATE TABLE investment_sources (
  raw_event_id   TEXT PRIMARY KEY REFERENCES raw_events(id),
  investment_id  TEXT NOT NULL REFERENCES investments(id),
  created_at     TEXT NOT NULL
);

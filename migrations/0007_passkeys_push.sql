-- iPhone notifications (Web Push) and Face ID sign-in (passkeys), replacing the Telegram requirement.

-- Face ID / Touch ID passkeys. Only public keys are stored; the private key never leaves the phone's Secure Enclave.
CREATE TABLE passkeys (
  id            TEXT PRIMARY KEY,      -- credential id, base64url
  public_key    TEXT NOT NULL,         -- JWK (JSON)
  alg           INTEGER NOT NULL,      -- COSE algorithm: -7 ES256, -257 RS256
  sign_count    INTEGER NOT NULL DEFAULT 0,
  name          TEXT,
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT
);

-- One-time WebAuthn challenges (5 minutes).
CREATE TABLE webauthn_challenges (
  challenge   TEXT PRIMARY KEY,        -- base64url
  kind        TEXT NOT NULL CHECK (kind IN ('register','login')),
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);

-- Browsers/devices that receive notifications.
CREATE TABLE push_subscriptions (
  endpoint      TEXT PRIMARY KEY,
  p256dh        TEXT NOT NULL,
  auth          TEXT NOT NULL,
  user_agent    TEXT,
  created_at    TEXT NOT NULL,
  last_ok_at    TEXT,
  failures      INTEGER NOT NULL DEFAULT 0
);

-- Where tapping a notification takes you in the dashboard.
ALTER TABLE notification_events ADD COLUMN url TEXT;

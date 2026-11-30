-- Statement imports committed in chunks: stop a job that keeps failing, and keep two callers
-- (minute cron, dashboard, Telegram tap) from running the same job's chunk at the same time.

ALTER TABLE import_jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;  -- chunks that threw; 3 → status 'failed'
ALTER TABLE import_jobs ADD COLUMN lease_until TEXT;                      -- ISO time; a chunk is running until then

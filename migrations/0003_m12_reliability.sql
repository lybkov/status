-- STATUS M1.2 reliability migration (locking for telegram_updates and index for incident retention)

ALTER TABLE telegram_updates ADD COLUMN lock_owner TEXT;
ALTER TABLE telegram_updates ADD COLUMN lock_expires_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_telegram_updates_lock
  ON telegram_updates(status, lock_expires_at);

CREATE INDEX IF NOT EXISTS idx_incidents_status_recovered
  ON incidents(status, recovered_at);

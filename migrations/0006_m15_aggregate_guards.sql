-- STATUS M1.5 optimistic concurrency & backfill lock guards

ALTER TABLE hourly_stats ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;

ALTER TABLE monitor_state ADD COLUMN backfill_lock_owner TEXT;
ALTER TABLE monitor_state ADD COLUMN backfill_lock_until INTEGER;

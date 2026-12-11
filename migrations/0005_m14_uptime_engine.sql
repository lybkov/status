-- STATUS M1.4 Uptime Engine versioning and backfill tracking

ALTER TABLE hourly_stats ADD COLUMN engine_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE monitor_state ADD COLUMN uptime_engine_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE monitor_state ADD COLUMN backfill_completed_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_hourly_stats_engine_version
  ON hourly_stats(engine_version, hour_start);

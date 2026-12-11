-- STATUS M1.3 uptime duration aggregates

ALTER TABLE hourly_stats ADD COLUMN available_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hourly_stats ADD COLUMN unavailable_ms INTEGER NOT NULL DEFAULT 0;

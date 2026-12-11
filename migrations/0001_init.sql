-- STATUS M1 initial schema (all timestamps in UTC epoch milliseconds)

CREATE TABLE IF NOT EXISTS checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at INTEGER NOT NULL,
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  status_code INTEGER,
  response_time_ms INTEGER NOT NULL,
  error_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_checks_checked_at ON checks(checked_at);

CREATE TABLE IF NOT EXISTS hourly_stats (
  hour_start INTEGER PRIMARY KEY,
  total_checks INTEGER NOT NULL DEFAULT 0,
  ok_checks INTEGER NOT NULL DEFAULT 0,
  failed_checks INTEGER NOT NULL DEFAULT 0,
  sum_response_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,
  confirmed_at INTEGER NOT NULL,
  recovered_at INTEGER,
  duration_ms INTEGER,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved'))
);

CREATE INDEX IF NOT EXISTS idx_incidents_started_at ON incidents(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);

CREATE TABLE IF NOT EXISTS monitor_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL CHECK (status IN ('unknown', 'up', 'pending_down', 'down', 'pending_up')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  consecutive_successes INTEGER NOT NULL DEFAULT 0,
  pending_failure_started_at INTEGER,
  pending_failure_reason TEXT,
  pending_recovery_started_at INTEGER,
  current_incident_id INTEGER,
  last_up_since INTEGER,
  last_check_at INTEGER,
  last_ok INTEGER,
  last_status_code INTEGER,
  last_response_time_ms INTEGER,
  last_error_reason TEXT,
  first_check_at INTEGER,
  lock_until INTEGER,
  last_cleanup_at INTEGER
);

INSERT OR IGNORE INTO monitor_state (id, status) VALUES (1, 'unknown');

CREATE TABLE IF NOT EXISTS notification_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  incident_id INTEGER,
  event_type TEXT NOT NULL CHECK (event_type IN ('outage', 'recovery')),
  message_html TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  uncertain_attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  telegram_message_id INTEGER,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_notification_queue_pending
  ON notification_queue(status, next_retry_at);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('sent', 'http_error', 'network_uncertain')),
  http_status INTEGER,
  telegram_message_id INTEGER,
  error_detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_queue_id
  ON notification_deliveries(queue_id);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_updates_received_at
  ON telegram_updates(received_at);

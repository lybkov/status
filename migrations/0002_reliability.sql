-- STATUS M1.1 reliability migration (compatible with both existing and fresh DBs)

ALTER TABLE monitor_state ADD COLUMN lock_owner TEXT;
ALTER TABLE monitor_state ADD COLUMN last_scheduled_minute INTEGER;

ALTER TABLE notification_queue ADD COLUMN attempt_id TEXT;
ALTER TABLE notification_queue ADD COLUMN sending_expires_at INTEGER;
ALTER TABLE notification_queue ADD COLUMN is_permanent_error INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_notification_queue_sending_exp
  ON notification_queue(status, sending_expires_at);

ALTER TABLE telegram_updates ADD COLUMN status TEXT NOT NULL DEFAULT 'done';
ALTER TABLE telegram_updates ADD COLUMN chat_id INTEGER;
ALTER TABLE telegram_updates ADD COLUMN command TEXT;
ALTER TABLE telegram_updates ADD COLUMN reply_html TEXT;
ALTER TABLE telegram_updates ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telegram_updates ADD COLUMN next_retry_at INTEGER;
ALTER TABLE telegram_updates ADD COLUMN last_error TEXT;

CREATE INDEX IF NOT EXISTS idx_telegram_updates_retry
  ON telegram_updates(status, next_retry_at);

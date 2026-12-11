export interface Env {
  DB: D1Database;
  MONITOR_URL: string;
  MONITOR_HOST: string;
  TIMEZONE: string;
  CHECK_TIMEOUT_MS: string;
  FAILURE_THRESHOLD: string;
  RECOVERY_THRESHOLD: string;
  RETENTION_DAYS: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ALLOWED_TELEGRAM_USER_ID: string;
}

export type MonitorStatus = 'unknown' | 'up' | 'pending_down' | 'down' | 'pending_up';

export interface MonitorState {
  id: number;
  status: MonitorStatus;
  consecutive_failures: number;
  consecutive_successes: number;
  pending_failure_started_at: number | null;
  pending_failure_reason: string | null;
  pending_recovery_started_at: number | null;
  current_incident_id: number | null;
  last_up_since: number | null;
  last_check_at: number | null;
  last_ok: number | null;
  last_status_code: number | null;
  last_response_time_ms: number | null;
  last_error_reason: string | null;
  first_check_at: number | null;
  lock_until: number | null;
  lock_owner: string | null;
  last_scheduled_minute: number | null;
  last_cleanup_at: number | null;
}

export interface CheckResult {
  checkedAt: number;
  ok: boolean;
  statusCode: number | null;
  responseTimeMs: number;
  errorReason: string | null;
}

export interface Incident {
  id: number;
  started_at: number;
  confirmed_at: number;
  recovered_at: number | null;
  duration_ms: number | null;
  reason: string;
  status: 'open' | 'resolved';
}

export interface NotificationQueueRow {
  id: number;
  idempotency_key: string;
  incident_id: number | null;
  event_type: 'outage' | 'recovery';
  message_html: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  uncertain_attempts: number;
  next_retry_at: number;
  created_at: number;
  sent_at: number | null;
  telegram_message_id: number | null;
  last_error: string | null;
  attempt_id: string | null;
  sending_expires_at: number | null;
  is_permanent_error: number;
}

export interface TelegramUpdateRow {
  update_id: number;
  received_at: number;
  status: 'processing' | 'done' | 'failed' | 'permanent_error';
  chat_id: number | null;
  command: string | null;
  reply_html: string | null;
  attempts: number;
  next_retry_at: number | null;
  last_error: string | null;
  lock_owner: string | null;
  lock_expires_at: number | null;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
}

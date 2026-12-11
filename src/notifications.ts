import { escapeHtml, formatDateTime, formatDuration } from './time';
import type { FetchLike } from './checker';
import type { Env, NotificationQueueRow } from './types';

const SENDING_LEASE_MS = 30_000;
const MAX_RETRY_DELAY_MS = 30 * 60_000;
export const PERMANENT_RECHECK_DELAY_MS = 6 * 3_600_000;

export function buildOutageMessage(
  host: string,
  startedAt: number,
  reason: string,
  timeZone: string,
): string {
  const cleanReason = reason.endsWith('.') ? reason : `${reason}.`;
  return [
    '🔴 <b>Домашняя инфраструктура недоступна</b>',
    '',
    `Адрес: ${escapeHtml(host)}`,
    '',
    `Начало сбоя: ${formatDateTime(startedAt, timeZone)}`,
    '',
    `Причина: ${escapeHtml(cleanReason)}`,
  ].join('\n');
}

export function buildRecoveryMessage(
  startedAt: number,
  recoveredAt: number,
  timeZone: string,
): string {
  const durationText = formatDuration(recoveredAt - startedAt);
  return [
    '🟢 <b>Домашняя инфраструктура восстановлена</b>',
    '',
    `Начало сбоя: ${formatDateTime(startedAt, timeZone)}`,
    '',
    `Восстановление: ${formatDateTime(recoveredAt, timeZone)}`,
    '',
    `Продолжительность простоя: ${durationText}.`,
  ].join('\n');
}

export interface TelegramSendResult {
  outcome: 'sent' | 'http_error' | 'network_uncertain';
  httpStatus: number | null;
  messageId: number | null;
  retryAfterSeconds: number | null;
  isPermanent: boolean;
  errorDetail: string | null;
}

interface TelegramApiResponse {
  ok?: boolean;
  result?: { message_id?: number };
  description?: string;
  parameters?: { retry_after?: number };
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  htmlText: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 10_000,
  allowedUserId?: string,
): Promise<TelegramSendResult> {
  // F11: Centralized recipient check directly before calling Telegram API
  if (
    !allowedUserId ||
    !chatId ||
    String(chatId).trim() !== String(allowedUserId).trim()
  ) {
    return {
      outcome: 'http_error',
      httpStatus: 403,
      messageId: null,
      retryAfterSeconds: null,
      isPermanent: true,
      errorDetail: 'Получатель не разрешён политикой безопасности',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('telegram_timeout'), timeoutMs);

  try {
    const response = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      },
    );

    let payload: TelegramApiResponse | null = null;
    try {
      payload = (await response.json()) as TelegramApiResponse;
    } catch {
      payload = null;
    }

    if (response.ok && payload?.ok) {
      return {
        outcome: 'sent',
        httpStatus: response.status,
        messageId: payload.result?.message_id ?? null,
        retryAfterSeconds: null,
        isPermanent: false,
        errorDetail: null,
      };
    }

    const retryAfter =
      response.status === 429 && typeof payload?.parameters?.retry_after === 'number'
        ? Math.max(1, payload.parameters.retry_after)
        : null;

    const isPermanent =
      response.status === 400 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 404;

    return {
      outcome: 'http_error',
      httpStatus: response.status,
      messageId: null,
      retryAfterSeconds: retryAfter,
      isPermanent,
      errorDetail: payload?.description ?? `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      outcome: 'network_uncertain',
      httpStatus: null,
      messageId: null,
      retryAfterSeconds: null,
      isPermanent: false,
      errorDetail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function sendOwnerTelegramMessage(
  env: Env,
  htmlText: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 10_000,
): Promise<TelegramSendResult> {
  return sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    env.ALLOWED_TELEGRAM_USER_ID,
    htmlText,
    fetchImpl,
    timeoutMs,
    env.ALLOWED_TELEGRAM_USER_ID,
  );
}

export function computeNextRetryDelayMs(attempts: number, retryAfterSeconds: number | null): number {
  if (retryAfterSeconds !== null) {
    // F14: Respect Telegram retry_after without artificial 30-minute cap
    return retryAfterSeconds * 1000;
  }
  const exponentialMs = Math.pow(2, Math.max(0, attempts - 1)) * 60_000;
  return Math.min(MAX_RETRY_DELAY_MS, exponentialMs);
}

export async function processNotificationQueue(
  env: Env,
  nowMs: () => number = Date.now,
  fetchImpl: FetchLike = fetch,
): Promise<{ sent: number; failed: number; recovered: number }> {
  const now = nowMs();

  // Recover stuck 'sending' notifications whose lease has expired (F01)
  const resetStuck = await env.DB.prepare(
    `UPDATE notification_queue
     SET status = 'failed',
         attempt_id = NULL,
         sending_expires_at = NULL,
         last_error = COALESCE(last_error, 'превышено время блокировки отправки (восстановлено)')
     WHERE status = 'sending' AND sending_expires_at IS NOT NULL AND sending_expires_at < ?`,
  )
    .bind(now)
    .run();

  const recovered = resetStuck.meta.changes ?? 0;

  // Select ready items, preserving outage -> recovery order per incident, without blocking queue (F05, F14)
  const { results } = await env.DB.prepare(
    `SELECT q.* FROM notification_queue q
     WHERE q.status IN ('pending', 'failed')
       AND q.next_retry_at <= ?
       AND (
         q.event_type != 'recovery'
         OR q.incident_id IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM notification_queue o
           WHERE o.incident_id = q.incident_id
             AND o.event_type = 'outage'
             AND o.status != 'sent'
         )
       )
     ORDER BY q.is_permanent_error ASC, q.next_retry_at ASC, q.created_at ASC, q.id ASC
     LIMIT 10`,
  )
    .bind(now)
    .all<NotificationQueueRow>();

  let sent = 0;
  let failed = 0;

  for (const row of results) {
    const attemptNow = nowMs();
    const attemptId = crypto.randomUUID();
    const sendingExpiresAt = attemptNow + SENDING_LEASE_MS;

    // F14: Enforce next_retry_at directly in the atomic claim
    const claim = await env.DB.prepare(
      `UPDATE notification_queue
       SET status = 'sending',
           attempt_id = ?,
           sending_expires_at = ?,
           attempts = attempts + 1
       WHERE id = ?
         AND status IN ('pending', 'failed')
         AND next_retry_at <= ?`,
    )
      .bind(attemptId, sendingExpiresAt, row.id, attemptNow)
      .run();

    if ((claim.meta.changes ?? 0) !== 1) {
      continue;
    }

    const result = await sendOwnerTelegramMessage(env, row.message_html, fetchImpl);
    const finishNow = nowMs();

    await env.DB.prepare(
      `INSERT INTO notification_deliveries
       (queue_id, attempted_at, outcome, http_status, telegram_message_id, error_detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.id,
        finishNow,
        result.outcome,
        result.httpStatus,
        result.messageId,
        result.errorDetail,
      )
      .run();

    if (result.outcome === 'sent') {
      await env.DB.prepare(
        `UPDATE notification_queue
         SET status = 'sent',
             is_permanent_error = 0,
             sent_at = ?,
             telegram_message_id = ?,
             last_error = NULL,
             attempt_id = NULL,
             sending_expires_at = NULL
         WHERE id = ? AND status = 'sending' AND attempt_id = ?`,
      )
        .bind(finishNow, result.messageId, row.id, attemptId)
        .run();
      sent++;
    } else {
      const nextAttempts = row.attempts + 1;
      const nextUncertain =
        result.outcome === 'network_uncertain'
          ? row.uncertain_attempts + 1
          : row.uncertain_attempts;
      const nextRetryAt = result.isPermanent
        ? finishNow + PERMANENT_RECHECK_DELAY_MS
        : finishNow + computeNextRetryDelayMs(nextAttempts, result.retryAfterSeconds);

      await env.DB.prepare(
        `UPDATE notification_queue
         SET status = 'failed',
             uncertain_attempts = ?,
             is_permanent_error = ?,
             next_retry_at = ?,
             last_error = ?,
             attempt_id = NULL,
             sending_expires_at = NULL
         WHERE id = ? AND status = 'sending' AND attempt_id = ?`,
      )
        .bind(
          nextUncertain,
          result.isPermanent ? 1 : 0,
          nextRetryAt,
          result.errorDetail,
          row.id,
          attemptId,
        )
        .run();
      failed++;
    }
  }

  return { sent, failed, recovered };
}

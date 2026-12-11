import type { FetchLike } from './checker';
import {
  handleHelpCommand,
  handleHistoryCommand,
  handleStatusCommand,
  handleUptimeCommand,
} from './commands';
import {
  computeNextRetryDelayMs,
  PERMANENT_RECHECK_DELAY_MS,
  sendOwnerTelegramMessage,
} from './notifications';
import type { Env, TelegramUpdate, TelegramUpdateRow } from './types';

const COMMAND_LOCK_TTL_MS = 30_000;

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

function extractCommand(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const firstToken = trimmed.split(/\s+/)[0] ?? '';
  const cmd = firstToken.split('@')[0]?.toLowerCase() ?? '';
  return cmd || null;
}

async function computeReplyHtml(env: Env, command: string | null, now: number): Promise<string> {
  switch (command) {
    case '/status':
      return handleStatusCommand(env, now);
    case '/uptime':
      return handleUptimeCommand(env, now);
    case '/history':
      return handleHistoryCommand(env, now);
    case '/help':
    case '/start':
      return handleHelpCommand(env);
    default:
      return 'Неизвестная команда. Используйте /help для списка доступных команд.';
  }
}

async function deliverCommandReply(
  env: Env,
  updateId: number,
  lockOwner: string,
  replyHtml: string,
  attempts: number,
  now: number,
  fetchImpl: FetchLike,
): Promise<boolean> {
  const res = await sendOwnerTelegramMessage(env, replyHtml, fetchImpl);
  if (res.outcome === 'sent') {
    await env.DB.prepare(
      `UPDATE telegram_updates
       SET status = 'done',
           last_error = NULL,
           next_retry_at = NULL,
           lock_owner = NULL,
           lock_expires_at = NULL
       WHERE update_id = ? AND lock_owner = ?`,
    )
      .bind(updateId, lockOwner)
      .run();
    return true;
  }

  const nextAttempts = attempts + 1;
  const nextStatus = res.isPermanent ? 'permanent_error' : 'failed';
  const nextRetryAt = res.isPermanent
    ? now + PERMANENT_RECHECK_DELAY_MS
    : now + computeNextRetryDelayMs(nextAttempts, res.retryAfterSeconds);

  await env.DB.prepare(
    `UPDATE telegram_updates
     SET status = ?,
         attempts = ?,
         next_retry_at = ?,
         last_error = ?,
         lock_owner = NULL,
         lock_expires_at = NULL
     WHERE update_id = ? AND lock_owner = ?`,
  )
    .bind(nextStatus, nextAttempts, nextRetryAt, res.errorDetail, updateId, lockOwner)
    .run();

  return false;
}

export async function retryPendingTelegramReplies(
  env: Env,
  nowMs: () => number = Date.now,
  fetchImpl: FetchLike = fetch,
): Promise<number> {
  const now = nowMs();
  const { results } = await env.DB.prepare(
    `SELECT * FROM telegram_updates
     WHERE (
       (status IN ('failed', 'permanent_error') AND (next_retry_at IS NULL OR next_retry_at <= ?))
       OR (status = 'processing' AND (lock_expires_at IS NULL OR lock_expires_at < ?))
     )
     ORDER BY received_at ASC
     LIMIT 5`,
  )
    .bind(now, now)
    .all<TelegramUpdateRow>();

  let delivered = 0;
  for (const row of results) {
    const attemptNow = nowMs();
    const lockOwner = crypto.randomUUID();
    const lockExpiresAt = attemptNow + COMMAND_LOCK_TTL_MS;

    const claim = await env.DB.prepare(
      `UPDATE telegram_updates
       SET status = 'processing',
           lock_owner = ?,
           lock_expires_at = ?
       WHERE update_id = ?
         AND status != 'done'
         AND (lock_expires_at IS NULL OR lock_expires_at < ?)
         AND (status = 'processing' OR next_retry_at IS NULL OR next_retry_at <= ?)`,
    )
      .bind(lockOwner, lockExpiresAt, row.update_id, attemptNow, attemptNow)
      .run();

    if ((claim.meta.changes ?? 0) !== 1) {
      continue;
    }

    let replyHtml = row.reply_html;
    if (!replyHtml) {
      replyHtml = await computeReplyHtml(env, row.command, attemptNow);
      await env.DB.prepare(
        'UPDATE telegram_updates SET reply_html = ? WHERE update_id = ? AND lock_owner = ?',
      )
        .bind(replyHtml, row.update_id, lockOwner)
        .run();
    }

    const ok = await deliverCommandReply(
      env,
      row.update_id,
      lockOwner,
      replyHtml,
      row.attempts,
      nowMs(),
      fetchImpl,
    );
    if (ok) delivered++;
  }
  return delivered;
}

export async function handleTelegramWebhook(
  request: Request,
  env: Env,
  nowMs: () => number = Date.now,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const secretHeader = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!env.TELEGRAM_WEBHOOK_SECRET || !timingSafeEqual(secretHeader, env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response('Forbidden', { status: 403 });
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  if (typeof update?.update_id !== 'number') {
    return new Response('Bad Request', { status: 400 });
  }

  const msg = update.message;
  if (!msg) {
    return new Response('OK', { status: 200 });
  }

  // F11: Strict personal authorization before any DB write or command processing
  const allowedUserId = Number(env.ALLOWED_TELEGRAM_USER_ID);
  const isAllowedOwner =
    Number.isFinite(allowedUserId) &&
    msg.chat.type === 'private' &&
    msg.from?.id === allowedUserId &&
    msg.chat.id === allowedUserId;

  if (!isAllowedOwner) {
    return new Response('OK', { status: 200 });
  }

  const command = msg.text ? extractCommand(msg.text) : null;
  if (!command) {
    return new Response('OK', { status: 200 });
  }

  const now = nowMs();
  const lockOwner = crypto.randomUUID();
  const lockExpiresAt = now + COMMAND_LOCK_TTL_MS;

  // F13: Atomic capture of incoming update_id with lock_owner and lock_expires_at
  const insertRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO telegram_updates
     (update_id, received_at, status, chat_id, command, lock_owner, lock_expires_at, attempts)
     VALUES (?, ?, 'processing', ?, ?, ?, ?, 0)`,
  )
    .bind(update.update_id, now, allowedUserId, command, lockOwner, lockExpiresAt)
    .run();

  if ((insertRes.meta.changes ?? 0) !== 1) {
    const takeoverRes = await env.DB.prepare(
      `UPDATE telegram_updates
       SET status = 'processing',
           lock_owner = ?,
           lock_expires_at = ?
       WHERE update_id = ?
         AND status != 'done'
         AND (lock_expires_at IS NULL OR lock_expires_at < ?)
         AND (status = 'processing' OR next_retry_at IS NULL OR next_retry_at <= ?)`,
    )
      .bind(lockOwner, lockExpiresAt, update.update_id, now, now)
      .run();

    if ((takeoverRes.meta.changes ?? 0) !== 1) {
      return new Response('OK', { status: 200 });
    }
  }

  try {
    const row = await env.DB.prepare(
      'SELECT * FROM telegram_updates WHERE update_id = ? AND lock_owner = ?',
    )
      .bind(update.update_id, lockOwner)
      .first<TelegramUpdateRow>();

    if (!row) {
      return new Response('OK', { status: 200 });
    }

    let replyHtml = row.reply_html;
    if (!replyHtml) {
      replyHtml = await computeReplyHtml(env, command, now);
      await env.DB.prepare(
        'UPDATE telegram_updates SET reply_html = ? WHERE update_id = ? AND lock_owner = ?',
      )
        .bind(replyHtml, update.update_id, lockOwner)
        .run();
    }

    await deliverCommandReply(
      env,
      update.update_id,
      lockOwner,
      replyHtml,
      row.attempts,
      nowMs(),
      fetchImpl,
    );
  } finally {
    const fallbackRetryAt = nowMs() + 60_000;
    await env.DB.prepare(
      `UPDATE telegram_updates
       SET status = 'failed',
           next_retry_at = COALESCE(next_retry_at, ?),
           lock_owner = NULL,
           lock_expires_at = NULL
       WHERE update_id = ? AND lock_owner = ? AND status = 'processing'`,
    )
      .bind(fallbackRetryAt, update.update_id, lockOwner)
      .run();
  }

  return new Response('OK', { status: 200 });
}

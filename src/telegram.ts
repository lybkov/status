import type { FetchLike } from './checker';
import {
  handleHelpCommand,
  handleHistoryCommand,
  handleStatusCommand,
  handleUptimeCommand,
} from './commands';
import { computeNextRetryDelayMs, sendTelegramMessage } from './notifications';
import type { Env, TelegramUpdate, TelegramUpdateRow } from './types';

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

async function deliverCommandReply(
  env: Env,
  updateId: number,
  chatId: string,
  replyHtml: string,
  attempts: number,
  now: number,
  fetchImpl: FetchLike,
): Promise<boolean> {
  const res = await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, replyHtml, fetchImpl);
  if (res.outcome === 'sent') {
    await env.DB.prepare(
      `UPDATE telegram_updates
       SET status = 'done', last_error = NULL, next_retry_at = NULL
       WHERE update_id = ?`,
    )
      .bind(updateId)
      .run();
    return true;
  }

  const nextAttempts = attempts + 1;
  const nextRetryAt = res.isPermanent
    ? null
    : now + computeNextRetryDelayMs(nextAttempts, res.retryAfterSeconds);

  await env.DB.prepare(
    `UPDATE telegram_updates
     SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?
     WHERE update_id = ?`,
  )
    .bind(
      res.isPermanent ? 'done' : 'failed',
      nextAttempts,
      nextRetryAt,
      res.errorDetail,
      updateId,
    )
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
     WHERE status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= ?
       AND chat_id IS NOT NULL AND reply_html IS NOT NULL
     ORDER BY received_at ASC
     LIMIT 5`,
  )
    .bind(now)
    .all<TelegramUpdateRow>();

  let delivered = 0;
  for (const row of results) {
    if (row.chat_id === null || row.reply_html === null) continue;
    const ok = await deliverCommandReply(
      env,
      row.update_id,
      String(row.chat_id),
      row.reply_html,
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

  const now = nowMs();
  const allowedUserId = Number(env.ALLOWED_TELEGRAM_USER_ID);
  const isPrivate = msg.chat.type === 'private';
  const isAllowedOwner =
    Number.isFinite(allowedUserId) &&
    isPrivate &&
    msg.from?.id === allowedUserId &&
    msg.chat.id === allowedUserId;

  // F06: Check authorization BEFORE processing any command
  if (!isAllowedOwner) {
    if (isPrivate) {
      const insertAlien = await env.DB.prepare(
        `INSERT OR IGNORE INTO telegram_updates (update_id, received_at, status, chat_id, command)
         VALUES (?, ?, 'processing', ?, 'unauthorized')`,
      )
        .bind(update.update_id, now, msg.chat.id)
        .run();

      if ((insertAlien.meta.changes ?? 0) === 1) {
        await deliverCommandReply(
          env,
          update.update_id,
          String(msg.chat.id),
          'Пожалуйста уходи, ты мне не нравишься.',
          0,
          now,
          fetchImpl,
        );
      }
    }
    return new Response('OK', { status: 200 });
  }

  const existing = await env.DB.prepare('SELECT * FROM telegram_updates WHERE update_id = ?')
    .bind(update.update_id)
    .first<TelegramUpdateRow>();

  if (existing) {
    if (existing.status === 'done') {
      return new Response('OK', { status: 200 });
    }
    if (existing.status === 'failed' && existing.reply_html && existing.chat_id !== null) {
      await deliverCommandReply(
        env,
        existing.update_id,
        String(existing.chat_id),
        existing.reply_html,
        existing.attempts,
        now,
        fetchImpl,
      );
      return new Response('OK', { status: 200 });
    }
  }

  const command = msg.text ? extractCommand(msg.text) : null;
  if (!command) {
    return new Response('OK', { status: 200 });
  }

  let replyHtml: string;
  switch (command) {
    case '/status':
      replyHtml = await handleStatusCommand(env, now);
      break;
    case '/uptime':
      replyHtml = await handleUptimeCommand(env, now);
      break;
    case '/history':
      replyHtml = await handleHistoryCommand(env, now);
      break;
    case '/help':
    case '/start':
      replyHtml = handleHelpCommand(env);
      break;
    default:
      replyHtml = 'Неизвестная команда. Используйте /help для списка доступных команд.';
      break;
  }

  await env.DB.prepare(
    `INSERT OR IGNORE INTO telegram_updates
     (update_id, received_at, status, chat_id, command, reply_html, attempts)
     VALUES (?, ?, 'processing', ?, ?, ?, 0)`,
  )
    .bind(update.update_id, now, allowedUserId, command, replyHtml)
    .run();

  await deliverCommandReply(
    env,
    update.update_id,
    String(allowedUserId),
    replyHtml,
    0,
    now,
    fetchImpl,
  );

  return new Response('OK', { status: 200 });
}

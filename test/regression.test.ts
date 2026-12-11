import { describe, expect, it } from 'vitest';
import { createTestD1 } from './mockD1';
import { calculateUptimeWindow } from '../src/commands';
import { cleanupOldRecords } from '../src/monitor';
import { processNotificationQueue, sendTelegramMessage } from '../src/notifications';
import { handleTelegramWebhook, retryPendingTelegramReplies } from '../src/telegram';
import type { FetchLike } from '../src/checker';
import type { Env } from '../src/types';

function createTestEnv(db: D1Database): Env {
  return {
    DB: db,
    MONITOR_URL: 'https://health.lybkov.ru/health',
    MONITOR_HOST: 'health.lybkov.ru',
    TIMEZONE: 'Asia/Yekaterinburg',
    CHECK_TIMEOUT_MS: '10000',
    FAILURE_THRESHOLD: '3',
    RECOVERY_THRESHOLD: '2',
    RETENTION_DAYS: '365',
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_WEBHOOK_SECRET: 'super-secret-token',
    ALLOWED_TELEGRAM_USER_ID: '343487078',
  };
}

describe('F16 Regression Tests T01-T17', () => {
  it('T01: ignores unauthorized user without reply and without D1 insert', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const sent: unknown[] = [];
    const tgFetch: FetchLike = async (_u, init) => {
      sent.push(init?.body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };

    const req = new Request('https://worker.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'super-secret-token' },
      body: JSON.stringify({
        update_id: 9001,
        message: {
          message_id: 1,
          from: { id: 999999 },
          chat: { id: 999999, type: 'private' },
          date: 1,
          text: '/start',
        },
      }),
    });

    const res = await handleTelegramWebhook(req, env, () => 1000, tgFetch);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const row = await db.prepare('SELECT * FROM telegram_updates WHERE update_id = 9001').first();
    expect(row).toBeNull();
  });

  it('T02: ignores owner command from group chat without reply and without D1 insert', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const sent: unknown[] = [];
    const tgFetch: FetchLike = async (_u, init) => {
      sent.push(init?.body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };

    const req = new Request('https://worker.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'super-secret-token' },
      body: JSON.stringify({
        update_id: 9002,
        message: {
          message_id: 1,
          from: { id: 343487078 },
          chat: { id: -100123456, type: 'supergroup' },
          date: 1,
          text: '/status',
        },
      }),
    });

    const res = await handleTelegramWebhook(req, env, () => 1000, tgFetch);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(0);
    const row = await db.prepare('SELECT * FROM telegram_updates WHERE update_id = 9002').first();
    expect(row).toBeNull();
  });

  it('T03: blocks centralized Telegram send to non-owner recipient', async () => {
    let called = false;
    const tgFetch: FetchLike = async () => {
      called = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const res = await sendTelegramMessage('test-token', '999999', 'leak', tgFetch, 10_000, '343487078');
    expect(called).toBe(false);
    expect(res.outcome).toBe('http_error');
    expect(res.isPermanent).toBe(true);
  });

  it('T04: calculates Uptime = available/(available+unavailable) excluding unknown missed checks inside incident', async () => {
    const { db } = createTestD1();
    const now = Date.UTC(2026, 11, 11, 16, 15, 0);
    const hourMs = 3_600_000;
    const firstCheckAt = now - hourMs;

    // 60-minute period: 30 min available (0..30), 10 min unavailable (30..40), 20 min unknown (40..60)
    for (let i = 0; i < 30; i++) {
      await db
        .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 100)')
        .bind(firstCheckAt + i * 60_000)
        .run();
    }
    for (let i = 30; i <= 40; i++) {
      await db
        .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 0, 502, 100)')
        .bind(firstCheckAt + i * 60_000)
        .run();
    }
    // Incident spans 30 minutes (30..59), but 20 checks (40..59) were missed!
    await db
      .prepare(
        `INSERT INTO incidents (started_at, confirmed_at, recovered_at, duration_ms, reason, status)
         VALUES (?, ?, ?, ?, 'HTTP 502', 'resolved')`,
      )
      .bind(firstCheckAt + 30 * 60_000, firstCheckAt + 32 * 60_000, now, 30 * 60_000)
      .run();

    const win = await calculateUptimeWindow(db, '1 час', hourMs, now, firstCheckAt);
    expect(win.uptimePct).toBeCloseTo(75.0, 2);
    expect(win.completenessPct).toBeCloseTo(66.67, 2);
  });

  it('T05 & T06: handles cross-boundary incident and empty observations', async () => {
    const { db } = createTestD1();
    const now = Date.UTC(2026, 11, 11, 16, 0, 0);
    const empty = await calculateUptimeWindow(db, '24 часа', 86_400_000, now, null);
    expect(empty.uptimePct).toBeNull();

    const now2 = Date.UTC(2026, 11, 11, 16, 15, 0);
    const windowStart = now2 - 3_600_000;
    const firstCheckAt = windowStart - 30 * 60_000;
    // 50 min available inside window (10..60), 10 min unavailable inside incident (0..10) + 10 outside (before windowStart)
    for (let i = -10; i <= 60; i++) {
      const ts = windowStart + i * 60_000;
      const ok = i < 10 ? 0 : 1;
      await db
        .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, ?, 200, 50)')
        .bind(ts, ok)
        .run();
    }
    await db
      .prepare(
        `INSERT INTO incidents (started_at, confirmed_at, recovered_at, duration_ms, reason, status)
         VALUES (?, ?, ?, ?, 'HTTP 502', 'resolved')`,
      )
      .bind(windowStart - 10 * 60_000, windowStart - 8 * 60_000, windowStart + 10 * 60_000, 20 * 60_000)
      .run();

    const win = await calculateUptimeWindow(db, '1 час', 3_600_000, now2, firstCheckAt);
    // 50 available, 10 unavailable inside window -> 50/60 = 83.33%
    expect(win.uptimePct).toBeCloseTo(83.33, 2);
  });

  it('T07, T08, T09, T10: parallel webhook dedup, crashed processing recovery, temp retry, and permanent error not done', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    let now = Date.UTC(2026, 11, 11, 16, 0, 0);

    let mode: '403' | '500' | 'ok' = 'ok';
    let tgCalls = 0;
    const slowOkFetch: FetchLike = async () => {
      tgCalls++;
      await new Promise((r) => setTimeout(r, 15));
      if (mode === '403') return new Response(JSON.stringify({ ok: false, description: 'Forbidden' }), { status: 403 });
      if (mode === '500') return new Response(JSON.stringify({ ok: false, description: 'Server err' }), { status: 500 });
      return new Response(JSON.stringify({ ok: true, result: { message_id: tgCalls } }), { status: 200 });
    };

    const makeReq = (updateId: number, text = '/help') =>
      new Request('https://worker.example/telegram/webhook', {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 'super-secret-token' },
        body: JSON.stringify({
          update_id: updateId,
          message: {
            message_id: updateId,
            from: { id: 343487078 },
            chat: { id: 343487078, type: 'private' },
            date: 1,
            text,
          },
        }),
      });

    // T07: parallel identical webhook events -> processed once
    await Promise.all([
      handleTelegramWebhook(makeReq(7001), env, () => now, slowOkFetch),
      handleTelegramWebhook(makeReq(7001), env, () => now, slowOkFetch),
    ]);
    expect(tgCalls).toBe(1);

    // T08: crashed processing row -> recovered by scheduler
    await db
      .prepare(
        `INSERT INTO telegram_updates (update_id, received_at, status, chat_id, command, reply_html, lock_owner, lock_expires_at, attempts)
         VALUES (7002, ?, 'processing', 343487078, '/help', 'Saved reply', 'dead-owner', ?, 0)`,
      )
      .bind(now, now - 1000)
      .run();
    const recoveredCount = await retryPendingTelegramReplies(env, () => now, slowOkFetch);
    expect(recoveredCount).toBe(1);

    // T09 & T10: permanent 403 -> NOT marked 'done'; temp 500 -> retried and succeeds
    mode = '403';
    await handleTelegramWebhook(makeReq(7003), env, () => now, slowOkFetch);
    const permRow = await db
      .prepare('SELECT status FROM telegram_updates WHERE update_id = 7003')
      .first<{ status: string }>();
    expect(permRow?.status).not.toBe('done');

    mode = '500';
    await handleTelegramWebhook(makeReq(7004), env, () => now, slowOkFetch);
    const tempRow = await db
      .prepare('SELECT status FROM telegram_updates WHERE update_id = 7004')
      .first<{ status: string }>();
    expect(tempRow?.status).toBe('failed');

    mode = 'ok';
    now += 120_000;
    const retried = await retryPendingTelegramReplies(env, () => now, slowOkFetch);
    expect(retried).toBe(1);
    const doneRow = await db
      .prepare('SELECT status FROM telegram_updates WHERE update_id = 7004')
      .first<{ status: string }>();
    expect(doneRow?.status).toBe('done');
  });

  it('T11, T12, T13: respects next_retry_at in claim, retry_after > 30m, and resumes after permanent error', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    let now = Date.UTC(2026, 11, 11, 16, 0, 0);

    await db
      .prepare(
        `INSERT INTO notification_queue
         (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at)
         VALUES ('outage:11', 11, 'outage', 'Alert 11', 'pending', 0, 0, 0, ?, ?)`,
      )
      .bind(now + 10_000, now)
      .run();

    let mode: '429_long' | '403' | 'ok' = 'ok';
    const sent: string[] = [];
    const tgFetch: FetchLike = async (_u, init) => {
      if (mode === '429_long') {
        return new Response(
          JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 3600 } }),
          { status: 429 },
        );
      }
      if (mode === '403') {
        return new Response(JSON.stringify({ ok: false, description: 'Forbidden' }), { status: 403 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      sent.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    };

    // T11: before next_retry_at -> not sent
    await processNotificationQueue(env, () => now, tgFetch);
    expect(sent).toHaveLength(0);

    // T12: retry_after = 3600s (60 min > 30 min cap!) -> fully respected
    now += 10_000;
    mode = '429_long';
    await processNotificationQueue(env, () => now, tgFetch);
    const qAfter429 = await db
      .prepare('SELECT next_retry_at FROM notification_queue WHERE id = 1')
      .first<{ next_retry_at: number }>();
    expect(qAfter429?.next_retry_at).toBe(now + 3600_000);

    // T13: permanent 403 -> schedules future recheck, then resumes and delivers when fixed
    now += 3600_000;
    mode = '403';
    await processNotificationQueue(env, () => now, tgFetch);
    const qAfter403 = await db
      .prepare('SELECT is_permanent_error, next_retry_at FROM notification_queue WHERE id = 1')
      .first<{ is_permanent_error: number; next_retry_at: number }>();
    expect(qAfter403?.is_permanent_error).toBe(1);
    expect(qAfter403?.next_retry_at).toBeGreaterThan(now);

    now = qAfter403!.next_retry_at;
    mode = 'ok';
    await processNotificationQueue(env, () => now, tgFetch);
    expect(sent).toEqual(['Alert 11']);
  });

  it('T14, T15, T16, T17: retention cleanup by recovered_at and hourly_stats boundary', async () => {
    const { db } = createTestD1();
    const dayMs = 86_400_000;
    const hourMs = 3_600_000;
    const now = Date.UTC(2026, 11, 11, 16, 30, 0);
    const cutoff = now - 365 * dayMs;

    // T14: Long active incident started 400d ago -> NOT deleted
    await db
      .prepare("INSERT INTO incidents (id, started_at, confirmed_at, reason, status) VALUES (1, ?, ?, 'down', 'open')")
      .bind(now - 400 * dayMs, now - 400 * dayMs)
      .run();

    // T15: Old incident started 400d ago, recovered 10d ago -> NOT deleted
    await db
      .prepare(
        "INSERT INTO incidents (id, started_at, confirmed_at, recovered_at, duration_ms, reason, status) VALUES (2, ?, ?, ?, ?, 'down', 'resolved')",
      )
      .bind(now - 400 * dayMs, now - 400 * dayMs, now - 10 * dayMs, 390 * dayMs)
      .run();

    // T16: Incident recovered 370d ago -> deleted
    await db
      .prepare(
        "INSERT INTO incidents (id, started_at, confirmed_at, recovered_at, duration_ms, reason, status) VALUES (3, ?, ?, ?, ?, 'down', 'resolved')",
      )
      .bind(now - 371 * dayMs, now - 371 * dayMs, now - 370 * dayMs, dayMs)
      .run();

    // T17: hourly_stats boundary hour containing cutoff -> preserved
    const boundaryHour = Math.floor(cutoff / hourMs) * hourMs;
    const oldHour = boundaryHour - hourMs;
    await db
      .prepare('INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms) VALUES (?, 60, 60, 0, 1000)')
      .bind(oldHour)
      .run();
    await db
      .prepare('INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms) VALUES (?, 60, 60, 0, 1000)')
      .bind(boundaryHour)
      .run();

    await cleanupOldRecords(db, now, 365);

    const remainingIncidents = await db.prepare('SELECT id FROM incidents ORDER BY id').all<{ id: number }>();
    expect(remainingIncidents.results.map((r) => r.id)).toEqual([1, 2]);

    const remainingHours = await db.prepare('SELECT hour_start FROM hourly_stats ORDER BY hour_start').all<{ hour_start: number }>();
    expect(remainingHours.results.map((r) => r.hour_start)).toEqual([boundaryHour]);
  });
});

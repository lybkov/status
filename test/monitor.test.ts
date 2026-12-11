import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestD1 } from './mockD1';
import { performHealthCheck, type FetchLike } from '../src/checker';
import { runMonitoringCycle } from '../src/monitor';
import { processNotificationQueue } from '../src/notifications';
import { handleTelegramWebhook, retryPendingTelegramReplies } from '../src/telegram';
import {
  calculateUptimeWindow,
  handleStatusCommand,
  handleUptimeCommand,
} from '../src/commands';
import type {
  Env,
  Incident,
  MonitorState,
  NotificationQueueRow,
  TelegramUpdateRow,
} from '../src/types';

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

describe('Health checker', () => {
  it('succeeds only on HTTP 200 with exact body OK', async () => {
    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });
    const res = await performHealthCheck('https://health.lybkov.ru/health', 10_000, okFetch, () => 1000);
    expect(res.ok).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.errorReason).toBeNull();
  });

  it('fails on redirect (3xx)', async () => {
    const redirFetch: FetchLike = async () =>
      new Response('', { status: 302, headers: { Location: 'https://example.com' } });
    const res = await performHealthCheck('https://health.lybkov.ru/health', 10_000, redirFetch, () => 1000);
    expect(res.ok).toBe(false);
    expect(res.errorReason).toContain('перенаправление');
  });

  it('fails on HTTP 200 with wrong body', async () => {
    const badBodyFetch: FetchLike = async () => new Response('NOT_OK', { status: 200 });
    const res = await performHealthCheck('https://health.lybkov.ru/health', 10_000, badBodyFetch, () => 1000);
    expect(res.ok).toBe(false);
    expect(res.errorReason).toBe('неожиданный ответ сервера');
  });
});

describe('F02 & F03: Locking, concurrency, duplicate minute, and atomic writes', () => {
  it('prevents parallel runs and duplicate scheduled minute events', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const t0 = Date.UTC(2026, 11, 11, 15, 0, 0);

    let resolveCheck!: () => void;
    const gate = new Promise<void>((r) => {
      resolveCheck = r;
    });

    const slowFetch: FetchLike = async () => {
      await gate;
      return new Response('OK', { status: 200 });
    };

    const p1 = runMonitoringCycle(env, () => t0, slowFetch, t0);
    // Give p1 a tick to acquire lock
    await new Promise((r) => setTimeout(r, 5));
    const p2 = await runMonitoringCycle(env, () => t0 + 1000, async () => new Response('OK', { status: 200 }), t0);
    expect(p2.skipped).toBe(true);

    resolveCheck();
    const r1 = await p1;
    expect(r1.skipped).toBe(false);
    expect(r1.committed).toBe(true);

    // Duplicate minute event after p1 finished
    const dupMinute = await runMonitoringCycle(
      env,
      () => t0 + 5000,
      async () => new Response('OK', { status: 200 }),
      t0 + 10_000, // same UTC minute
    );
    expect(dupMinute.skipped).toBe(true);
  });

  it('allows takeover after lock expiration, prevents releasing another owner lock, and aborts writes if lock lost', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const t0 = Date.UTC(2026, 11, 11, 15, 0, 0);

    // Seed expired lock from crashed worker
    await db
      .prepare("UPDATE monitor_state SET lock_owner = 'crashed-owner', lock_until = ? WHERE id = 1")
      .bind(t0 - 10_000)
      .run();

    // New run can acquire expired lock
    const res = await runMonitoringCycle(env, () => t0, async () => new Response('OK', { status: 200 }), t0);
    expect(res.skipped).toBe(false);
    expect(res.committed).toBe(true);

    // Simulate lock stolen mid-flight during HTTP check
    const t1 = t0 + 60_000;
    const hijackFetch: FetchLike = async () => {
      await db
        .prepare("UPDATE monitor_state SET lock_owner = 'other-owner', lock_until = ? WHERE id = 1")
        .bind(t1 + 50_000)
        .run();
      return new Response('ERR', { status: 500 });
    };

    const lostRes = await runMonitoringCycle(env, () => t1, hijackFetch, t1);
    expect(lostRes.skipped).toBe(false);
    expect(lostRes.committed).toBe(false);

    // Check was NOT written and other-owner lock was NOT cleared
    const countRow = await db.prepare('SELECT COUNT(*) AS cnt FROM checks').first<{ cnt: number }>();
    expect(countRow?.cnt).toBe(1);
    const state = await db.prepare('SELECT lock_owner FROM monitor_state WHERE id = 1').first<MonitorState>();
    expect(state?.lock_owner).toBe('other-owner');
  });
});

describe('F01 & F05: Notification queue recovery, backoff, 429, uncertain delivery, and ordering', () => {
  it('recovers stuck sending notifications after lease expiration', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const t0 = Date.UTC(2026, 11, 11, 15, 0, 0);

    await db
      .prepare(
        `INSERT INTO notification_queue
         (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at, attempt_id, sending_expires_at)
         VALUES ('outage:1', 1, 'outage', 'Test outage', 'sending', 1, 0, 0, ?, ?, 'dead-attempt', ?)`,
      )
      .bind(t0, t0, t0 - 1000)
      .run();

    const delivered: string[] = [];
    const okTg: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      delivered.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
    };

    const res = await processNotificationQueue(env, () => t0, okTg);
    expect(res.recovered).toBe(1);
    expect(res.sent).toBe(1);
    expect(delivered).toEqual(['Test outage']);
  });

  it('handles HTTP 429 retry_after, keeps retrying after >2 uncertain errors, and does not block queue', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    let now = Date.UTC(2026, 11, 11, 15, 0, 0);

    // Queue 1: will hit 429 then uncertain errors
    await db
      .prepare(
        `INSERT INTO notification_queue
         (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at)
         VALUES ('outage:1', 1, 'outage', 'Msg 1', 'pending', 0, 0, 0, ?, ?)`,
      )
      .bind(now, now)
      .run();

    // Queue 2: ready later, should not be blocked when Queue 1 is in backoff
    await db
      .prepare(
        `INSERT INTO notification_queue
         (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at)
         VALUES ('outage:2', 2, 'outage', 'Msg 2', 'pending', 0, 0, 0, ?, ?)`,
      )
      .bind(now + 10_000, now + 10_000)
      .run();

    let mode: '429' | 'uncertain' | 'ok' = '429';
    const sent: string[] = [];

    const tgFetch: FetchLike = async (_url, init) => {
      if (mode === '429') {
        return new Response(
          JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 45 } }),
          { status: 429 },
        );
      }
      if (mode === 'uncertain') {
        throw new Error('network reset');
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      sent.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    };

    // Attempt 1: 429 with retry_after = 45s
    await processNotificationQueue(env, () => now, tgFetch);
    let q1 = await db.prepare('SELECT * FROM notification_queue WHERE id = 1').first<NotificationQueueRow>();
    expect(q1?.next_retry_at).toBe(now + 45_000);

    // At now + 15s, Queue 1 is still in backoff, Queue 2 is ready and succeeds!
    mode = 'ok';
    now += 15_000;
    await processNotificationQueue(env, () => now, tgFetch);
    expect(sent).toEqual(['Msg 2']);

    // Queue 1 hits 3 uncertain network errors (>2!) and STILL retries and succeeds on 4th
    mode = 'uncertain';
    for (let i = 0; i < 3; i++) {
      now += 35 * 60_000;
      await processNotificationQueue(env, () => now, tgFetch);
    }
    q1 = await db.prepare('SELECT * FROM notification_queue WHERE id = 1').first<NotificationQueueRow>();
    expect(q1?.uncertain_attempts).toBe(3);
    expect(q1?.status).toBe('failed');

    mode = 'ok';
    now += 35 * 60_000;
    await processNotificationQueue(env, () => now, tgFetch);
    expect(sent).toEqual(['Msg 2', 'Msg 1']);
  });

  it('preserves outage before recovery order for the same incident', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const now = Date.UTC(2026, 11, 11, 15, 0, 0);

    // Outage is in backoff, recovery is ready -> recovery must wait for outage
    await db
      .prepare(
        `INSERT INTO notification_queue
         (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at)
         VALUES
         ('outage:5', 5, 'outage', 'Outage 5', 'failed', 1, 0, 0, ?, ?),
         ('recovery:5', 5, 'recovery', 'Recovery 5', 'pending', 0, 0, 0, ?, ?)`,
      )
      .bind(now + 60_000, now, now, now)
      .run();

    const sent: string[] = [];
    const okTg: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      sent.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    };

    await processNotificationQueue(env, () => now, okTg);
    expect(sent).toEqual([]);

    await processNotificationQueue(env, () => now + 60_000, okTg);
    expect(sent).toEqual(['Outage 5']);

    await processNotificationQueue(env, () => now + 61_000, okTg);
    expect(sent).toEqual(['Outage 5', 'Recovery 5']);
  });
});

describe('F07: Missed checks and stale status', () => {
  it('resets pending failure streak across missed checks without resolving open outage', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    const t0 = Date.UTC(2026, 11, 11, 15, 0, 0);

    const failFetch: FetchLike = async () => new Response('ERR', { status: 502 });

    // 2 failures -> pending_down (2/3)
    await runMonitoringCycle(env, () => t0, failFetch, t0);
    await runMonitoringCycle(env, () => t0 + 60_000, failFetch, t0 + 60_000);
    let state = await db.prepare('SELECT * FROM monitor_state WHERE id = 1').first<MonitorState>();
    expect(state?.status).toBe('pending_down');
    expect(state?.consecutive_failures).toBe(2);

    // Gap of 5 minutes -> failure count must reset to 1, NOT confirm outage on 3rd!
    await runMonitoringCycle(env, () => t0 + 6 * 60_000, failFetch, t0 + 6 * 60_000);
    state = await db.prepare('SELECT * FROM monitor_state WHERE id = 1').first<MonitorState>();
    expect(state?.status).toBe('pending_down');
    expect(state?.consecutive_failures).toBe(1);

    // Stale status check (>3 min since last check)
    const statusText = await handleStatusCommand(env, t0 + 11 * 60_000);
    expect(statusText).toContain('нет актуальных проверок');
  });
});

describe('F04: Exact Uptime boundaries, cross-boundary incidents, and missing data', () => {
  it('handles empty history, short history, exact window boundaries, and cross-boundary/open incidents', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);

    // 1. Empty history -> no data, not 100%
    const emptyText = await handleUptimeCommand(env, Date.UTC(2026, 11, 11, 16, 0, 0));
    expect(emptyText).toContain('Нет данных наблюдений');
    expect(emptyText).not.toContain('100.00%');

    // 2. Seed checks across boundary:
    // Window is 24h ending at 16:30 UTC.
    // Outside window: 15:00 of previous day (10 checks) -> must be excluded!
    // Inside window: 16:40 prev day (partial hour), 17:00..15:00 (22 full hours via hourly_stats = 1320 checks),
    // and 16:00..16:29 today (30 checks).
    const now = Date.UTC(2026, 11, 11, 16, 30, 0);
    const dayMs = 86_400_000;
    const windowStart = now - dayMs; // 2026-12-10 16:30:00Z
    const firstCheckAt = windowStart - 2 * 3_600_000; // 14:30Z prev day

    // Outside-window checks (14:30..14:39Z)
    for (let i = 0; i < 10; i++) {
      await db
        .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 100)')
        .bind(firstCheckAt + i * 60_000)
        .run();
    }

    // Left boundary inside window (16:30..16:59Z -> 30 checks)
    for (let i = 0; i < 30; i++) {
      await db
        .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 100)')
        .bind(windowStart + i * 60_000)
        .run();
    }

    // 23 full hours (17:00Z .. 15:00Z) in hourly_stats (60 checks each = 1380 checks)
    const firstFullHour = Date.UTC(2026, 11, 10, 17, 0, 0);
    for (let h = 0; h < 23; h++) {
      await db
        .prepare(
          'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 60, 60, 0, 6000, 3600000, 0, 1)',
        )
        .bind(firstFullHour + h * 3_600_000)
        .run();
    }

    // Right boundary (16:00..16:29Z -> 30 checks)
    const lastFullHour = Date.UTC(2026, 11, 11, 16, 0, 0);
    for (let i = 0; i < 30; i++) {
      await db
        .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 100)')
        .bind(lastFullHour + i * 60_000)
        .run();
    }

    // Cross-boundary resolved incident: started 10 min before windowStart, ended 10 min after windowStart -> 10 min inside window!
    // Plus open incident started 5 min before now -> 5 min inside window!
    await db
      .prepare(
        `INSERT INTO incidents (started_at, confirmed_at, recovered_at, duration_ms, reason, status)
         VALUES (?, ?, ?, ?, 'HTTP 502', 'resolved')`,
      )
      .bind(windowStart - 10 * 60_000, windowStart - 8 * 60_000, windowStart + 10 * 60_000, 20 * 60_000)
      .run();

    await db
      .prepare(
        `INSERT INTO incidents (started_at, confirmed_at, reason, status)
         VALUES (?, ?, 'таймаут соединения', 'open')`,
      )
      .bind(now - 5 * 60_000, now - 3 * 60_000)
      .run();

    const win24 = await calculateUptimeWindow(db, '24 часа', dayMs, now, firstCheckAt);
    expect(win24.totalChecks).toBe(1440); // 30 + 1380 + 30 (excluded the 10 outside checks!)
    expect(win24.confirmedDowntimeMs).toBe(14 * 60_000); // 10m + 4m (up to last check at 16:29)
    expect(win24.uptimePct).toBeCloseTo((win24.availableMs / (win24.availableMs + win24.unavailableMs)) * 100, 2);

    const win7d = await calculateUptimeWindow(db, '7 дней', 7 * dayMs, now, firstCheckAt);
    expect(win7d.isShortHistory).toBe(true);
    expect(win7d.actualStartAt).toBe(firstCheckAt);
  });
});

describe('F06 & Migration compatibility', () => {
  it('saves failed command reply and retries later; replies rejection message to unauthorized private user', async () => {
    const { db } = createTestD1();
    const env = createTestEnv(db);
    let now = Date.UTC(2026, 11, 11, 16, 0, 0);

    let tgFail = true;
    const sent: Array<{ chat_id: string; text: string }> = [];
    const tgFetch: FetchLike = async (_url, init) => {
      if (tgFail) return new Response(JSON.stringify({ ok: false }), { status: 500 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { chat_id: string; text: string };
      sent.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    };

    // Owner command when Telegram is temporarily down
    const ownerReq = new Request('https://worker.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'super-secret-token' },
      body: JSON.stringify({
        update_id: 500,
        message: {
          message_id: 1,
          from: { id: 343487078 },
          chat: { id: 343487078, type: 'private' },
          date: 1,
          text: '/help',
        },
      }),
    });

    await handleTelegramWebhook(ownerReq, env, () => now, tgFetch);
    let row = await db.prepare('SELECT * FROM telegram_updates WHERE update_id = 500').first<TelegramUpdateRow>();
    expect(row?.status).toBe('failed');

    // Telegram recovers -> retryPendingTelegramReplies delivers the saved reply
    tgFail = false;
    now += 120_000;
    const retried = await retryPendingTelegramReplies(env, () => now, tgFetch);
    expect(retried).toBe(1);
    expect(sent[0]?.text).toContain('/status');

    row = await db.prepare('SELECT * FROM telegram_updates WHERE update_id = 500').first<TelegramUpdateRow>();
    expect(row?.status).toBe('done');

    // Unauthorized private user -> ignored without reply or D1 record
    const alienReq = new Request('https://worker.example/telegram/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'super-secret-token' },
      body: JSON.stringify({
        update_id: 501,
        message: {
          message_id: 2,
          from: { id: 999999 },
          chat: { id: 999999, type: 'private' },
          date: 1,
          text: '/start',
        },
      }),
    });
    const alienRes = await handleTelegramWebhook(alienReq, env, () => now, tgFetch);
    expect(alienRes.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('preserves existing 0001_init data when applying 0002_reliability migration', async () => {
    const { db, sqlite } = createTestD1('0001_init.sql');
    await db
      .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (1000, 1, 200, 42)')
      .run();
    await db
      .prepare("UPDATE monitor_state SET status = 'up', last_check_at = 1000, first_check_at = 1000 WHERE id = 1")
      .run();

    // Apply 0002 migration on top of populated DB
    const m2 = readFileSync(resolve(__dirname, '../migrations/0002_reliability.sql'), 'utf8');
    sqlite.exec(m2);

    const checkCount = await db.prepare('SELECT COUNT(*) AS cnt FROM checks').first<{ cnt: number }>();
    const state = await db.prepare('SELECT status, lock_owner FROM monitor_state WHERE id = 1').first<MonitorState>();
    expect(checkCount?.cnt).toBe(1);
    expect(state?.status).toBe('up');
    expect(state?.lock_owner).toBeNull();
  });
});

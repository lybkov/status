import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/checker';
import { calculateUptimeWindow } from '../src/commands';
import { runMonitoringCycle } from '../src/monitor';
import { processNotificationQueue } from '../src/notifications';
import { handleTelegramWebhook, retryPendingTelegramReplies } from '../src/telegram';
import type { Env, MonitorState, TelegramUpdateRow } from '../src/types';

function createEnv(db: D1Database): Env {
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

describe('F20 Real Cloudflare D1 Integration Tests (Wrangler getPlatformProxy / workerd)', () => {
  let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
  let db: D1Database;
  let env: Env;

  beforeAll(async () => {
    proxy = await getPlatformProxy<Env>({
      configPath: resolve(__dirname, '../wrangler.example.toml'),
      persist: false,
    });
    db = proxy.env.DB;
    env = createEnv(db);

    const migrationsDir = resolve(__dirname, '../migrations');
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const raw = readFileSync(resolve(migrationsDir, file), 'utf8');
      const cleaned = raw
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');
      const statements = cleaned
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const stmt of statements) {
        await db.prepare(stmt).run();
      }
    }
  });

  beforeEach(async () => {
    await db.batch([
      db.prepare('DELETE FROM checks'),
      db.prepare('DELETE FROM hourly_stats'),
      db.prepare('DELETE FROM incidents'),
      db.prepare('DELETE FROM notification_queue'),
      db.prepare('DELETE FROM notification_deliveries'),
      db.prepare('DELETE FROM telegram_updates'),
      db.prepare('DELETE FROM monitor_state'),
      db.prepare("INSERT INTO monitor_state (id, status) VALUES (1, 'unknown')"),
    ]);
  });

  afterAll(async () => {
    await proxy?.dispose();
  });

  const makeWebhookReq = (updateId: number, text = '/status') =>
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

  it('T01 & T02 & T03 & T04: recovers processing commands with NULL or expired lock, blocks active lock, and prevents parallel capture', async () => {
    const now = Date.UTC(2026, 11, 11, 16, 0, 0);
    let calls = 0;
    const okTg: FetchLike = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls } }), { status: 200 });
    };

    // T01: processing with lock_expires_at = NULL -> must recover
    await db
      .prepare(
        `INSERT INTO telegram_updates (update_id, received_at, status, chat_id, command, reply_html, lock_owner, lock_expires_at, attempts)
         VALUES (101, ?, 'processing', 343487078, '/help', 'Saved 101', NULL, NULL, 0)`,
      )
      .bind(now)
      .run();

    // T02: processing with expired lock -> must recover
    await db
      .prepare(
        `INSERT INTO telegram_updates (update_id, received_at, status, chat_id, command, reply_html, lock_owner, lock_expires_at, attempts)
         VALUES (102, ?, 'processing', 343487078, '/help', 'Saved 102', 'dead', ?, 0)`,
      )
      .bind(now, now - 1000)
      .run();

    // T03: processing with active lock -> must NOT be captured
    await db
      .prepare(
        `INSERT INTO telegram_updates (update_id, received_at, status, chat_id, command, reply_html, lock_owner, lock_expires_at, attempts)
         VALUES (103, ?, 'processing', 343487078, '/help', 'Saved 103', 'active-owner', ?, 0)`,
      )
      .bind(now, now + 20_000)
      .run();

    const recovered = await retryPendingTelegramReplies(env, () => now, okTg);
    expect(recovered).toBe(2);

    const row103 = await db
      .prepare('SELECT status, lock_owner FROM telegram_updates WHERE update_id = 103')
      .first<TelegramUpdateRow>();
    expect(row103?.status).toBe('processing');
    expect(row103?.lock_owner).toBe('active-owner');

    // T04: parallel webhook capture -> only one owner sends
    calls = 0;
    await Promise.all([
      handleTelegramWebhook(makeWebhookReq(104), env, () => now, okTg),
      handleTelegramWebhook(makeWebhookReq(104), env, () => now, okTg),
    ]);
    expect(calls).toBe(1);
  });

  it('T05, T06, T07, T08, T09: enforces next_retry_at in both webhook and scheduler, respects retry_after > 30m, and recovers crashed processing', async () => {
    let now = Date.UTC(2026, 11, 11, 16, 0, 0);
    let mode: '429' | 'throw' | 'ok' = '429';
    let tgCalls = 0;

    const tgFetch: FetchLike = async () => {
      tgCalls++;
      if (mode === '429') {
        return new Response(
          JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 3600 } }),
          { status: 429 },
        );
      }
      if (mode === 'throw') {
        throw new Error('simulated crash');
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: tgCalls } }), { status: 200 });
    };

    // Initial webhook hits 429 retry_after = 3600s
    await handleTelegramWebhook(makeWebhookReq(201), env, () => now, tgFetch);
    expect(tgCalls).toBe(1);

    const rowAfter429 = await db
      .prepare('SELECT status, next_retry_at FROM telegram_updates WHERE update_id = 201')
      .first<TelegramUpdateRow>();
    expect(rowAfter429?.status).toBe('failed');
    // T08: retry_after > 30m respected
    expect(rowAfter429?.next_retry_at).toBe(now + 3600_000);

    // T05: duplicate webhook before next_retry_at -> must NOT send
    mode = 'ok';
    await handleTelegramWebhook(makeWebhookReq(201), env, () => now + 60_000, tgFetch);
    expect(tgCalls).toBe(1);

    // T06: scheduler before next_retry_at -> must NOT send
    const sentBefore = await retryPendingTelegramReplies(env, () => now + 60_000, tgFetch);
    expect(sentBefore).toBe(0);
    expect(tgCalls).toBe(1);

    // T07: after next_retry_at expires -> resumes and succeeds
    const sentAfter = await retryPendingTelegramReplies(env, () => now + 3600_000, tgFetch);
    expect(sentAfter).toBe(1);
    expect(tgCalls).toBe(2);

    // T09: exception during delivery does not leave command unrecoverable
    mode = 'throw';
    await handleTelegramWebhook(makeWebhookReq(202), env, () => now, tgFetch);
    mode = 'ok';
    const recovered202 = await retryPendingTelegramReplies(env, () => now + 120_000, tgFetch);
    expect(recovered202).toBe(1);
  });

  it('T10, T11, T12, T13, T14: exact sub-minute, partial hour, missed checks inside incident, cross-boundary, and 30d incident via hourly_stats', async () => {
    // T10: sub-minute observation (30s interval between checks)
    const t0 = Date.UTC(2026, 11, 11, 16, 0, 0);
    await db
      .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50), (?, 1, 200, 50)')
      .bind(t0, t0 + 30_000)
      .run();

    const subMin = await calculateUptimeWindow(db, '1 мин', 60_000, t0 + 30_000, t0);
    expect(subMin.uptimePct).toBeCloseTo(100, 2);
    expect(subMin.completenessPct).toBeCloseTo(100, 2);

    // T11, T12, T13, T14: 30-day active incident using hourly_stats (NO full checks scan!)
    await db.prepare('DELETE FROM checks').run();
    const now = Date.UTC(2026, 11, 11, 16, 20, 0); // partial hour 16:00..16:20
    const dayMs = 86_400_000;
    const windowStart = now - 30 * dayMs; // 30d ago at 16:20Z

    // Full hours in hourly_stats: 719 full hours (15 days up, 15 days down)
    const firstFullHour = Math.ceil(windowStart / 3_600_000) * 3_600_000;
    const lastFullHour = Math.floor(now / 3_600_000) * 3_600_000;
    const stmts: D1PreparedStatement[] = [];
    let hourIdx = 0;
    for (let h = firstFullHour; h < lastFullHour; h += 3_600_000) {
      const isDown = hourIdx >= 360;
      stmts.push(
        db
          .prepare(
            'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 60, ?, ?, 3000, ?, ?, 1)',
          )
          .bind(h, isDown ? 0 : 60, isDown ? 60 : 0, isDown ? 0 : 3_600_000, isDown ? 3_600_000 : 0),
      );
      hourIdx++;
    }
    await db.batch(stmts);

    // Left boundary checks (16:20..16:59 -> 40 checks OK) and right boundary checks (16:00..16:20 -> 20 checks FAIL)
    const bStmts: D1PreparedStatement[] = [];
    for (let m = 0; m < 40; m++) {
      bStmts.push(
        db
          .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50)')
          .bind(windowStart + m * 60_000),
      );
    }
    for (let m = 0; m <= 20; m++) {
      bStmts.push(
        db
          .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 0, 502, 50)')
          .bind(lastFullHour + m * 60_000),
      );
    }
    await db.batch(bStmts);

    await db
      .prepare("INSERT INTO incidents (started_at, confirmed_at, reason, status) VALUES (?, ?, 'HTTP 502', 'open')")
      .bind(firstFullHour + 360 * 3_600_000, firstFullHour + 360 * 3_600_000 + 120_000)
      .run();

    const win30d = await calculateUptimeWindow(db, '30 дней', 30 * dayMs, now, windowStart - 3_600_000);
    expect(win30d.uptimePct).not.toBeNull();
    expect(win30d.uptimePct!).toBeGreaterThan(49);
    expect(win30d.uptimePct!).toBeLessThan(52);
  });

  it('T15 & T16: parallel monitoring runs do not duplicate checks and D1 atomic batch rolls back on constraint error', async () => {
    const t0 = Date.UTC(2026, 11, 11, 16, 0, 0);
    const slowOk: FetchLike = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return new Response('OK', { status: 200 });
    };

    const [r1, r2] = await Promise.all([
      runMonitoringCycle(env, () => t0, slowOk, t0),
      runMonitoringCycle(env, () => t0 + 1000, slowOk, t0),
    ]);

    expect([r1.skipped, r2.skipped].filter(Boolean)).toHaveLength(1);
    const cnt = await db.prepare('SELECT COUNT(*) AS cnt FROM checks').first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(1);

    // T16: batch rollback on constraint failure leaves 0 partial rows
    await expect(
      db.batch([
        db.prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 10)').bind(t0 + 60_000),
        db.prepare('INSERT INTO monitor_state (id, status) VALUES (1, "up")'), // PK violation
      ]),
    ).rejects.toThrow();

    const cntAfter = await db.prepare('SELECT COUNT(*) AS cnt FROM checks').first<{ cnt: number }>();
    expect(cntAfter?.cnt).toBe(1);
  });
});

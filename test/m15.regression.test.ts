import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/checker';
import { handleUptimeCommand } from '../src/commands';
import { runMonitoringCycle } from '../src/monitor';
import { runScheduledTasks } from '../src/index';
import type { Env } from '../src/types';
import {
  calculateUptimeFromEngine,
  recomputeHourlyStatsBatch,
} from '../src/uptime';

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

describe('M1.5 Regression Tests T01-T20 (F25-F28)', () => {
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

  it('T01, T02, T03: isolates backfill, cleanup, and notification queue errors so monitoring and other stages still run', async () => {
    const t0 = Date.UTC(2026, 11, 11, 16, 0, 0);
    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });

    const result = await runScheduledTasks(env, t0, {
      nowMs: () => t0,
      fetchImpl: okFetch,
      recomputeHook: async () => {
        throw new Error('simulated backfill failure');
      },
      cleanupHook: async () => {
        throw new Error('simulated cleanup failure');
      },
      notifyHook: async () => {
        throw new Error('simulated notification failure');
      },
    });

    expect(result.monitoringOk).toBe(true);
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
    const cnt = await db.prepare('SELECT COUNT(*) AS cnt FROM checks').first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(1);
  });

  it('T04, T05, T06, T07, T08, T19: concurrent backfill lock, stale write rejection, monitoring during backfill, and idempotency', async () => {
    const t0 = Date.UTC(2026, 11, 11, 14, 0, 0);
    // Seed 2 legacy hours (14:00, 15:00) with engine_version = 0
    const stmts: D1PreparedStatement[] = [];
    for (let m = 0; m < 120; m++) {
      stmts.push(
        db
          .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50)')
          .bind(t0 + m * 60_000),
      );
    }
    stmts.push(
      db
        .prepare(
          'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 60, 60, 0, 3000, 0, 0, 0)',
        )
        .bind(t0),
      db
        .prepare(
          'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 60, 60, 0, 3000, 0, 0, 0)',
        )
        .bind(t0 + 3_600_000),
    );
    await db.batch(stmts);

    // T05: Two parallel backfill calls -> only one acquires lock
    const [b1, b2] = await Promise.all([
      recomputeHourlyStatsBatch(db, t0 + 7_200_000, 1),
      recomputeHourlyStatsBatch(db, t0 + 7_200_000, 1),
    ]);
    expect([b1.skippedDueToLock, b2.skippedDueToLock].filter(Boolean)).toHaveLength(1);

    // T19: Simulate crashed backfill lock (expired) -> safely recovered
    await db
      .prepare("UPDATE monitor_state SET backfill_lock_owner = 'crashed', backfill_lock_until = ? WHERE id = 1")
      .bind(t0)
      .run();
    const b3 = await recomputeHourlyStatsBatch(db, t0 + 7_200_000, 5);
    expect(b3.skippedDueToLock).toBe(false);
    expect(b3.completed).toBe(true);

    // T06 & T07: Simulate monitoring check arriving mid-backfill -> stale backfill write is rejected, new check is NOT lost!
    const h2 = t0 + 2 * 3_600_000;
    await db
      .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50)')
      .bind(h2)
      .run();
    await db
      .prepare(
        'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 1, 1, 0, 50, 0, 0, 0)',
      )
      .bind(h2)
      .run();
    await db
      .prepare('UPDATE monitor_state SET last_check_at = ?, last_ok = 1, first_check_at = ? WHERE id = 1')
      .bind(h2, t0)
      .run();

    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });
    const midBackfill = await recomputeHourlyStatsBatch(db, h2 + 120_000, 1, async () => {
      // While backfill is computing h2 (1 check), monitoring adds check #2 at h2 + 60_000!
      await runMonitoringCycle(env, () => h2 + 60_000, okFetch, h2 + 60_000);
    });

    expect(midBackfill.staleRejectedHours).toBe(1);
    const h2Row = await db
      .prepare('SELECT total_checks, available_ms FROM hourly_stats WHERE hour_start = ?')
      .bind(h2)
      .first<{ total_checks: number; available_ms: number }>();
    expect(h2Row?.total_checks).toBe(2);
    expect(h2Row?.available_ms).toBe(60_000);
  });

  it('T09 & T10: /uptime is strictly read-only and never modifies D1 even when backfill is pending', async () => {
    const t0 = Date.UTC(2026, 11, 11, 15, 0, 0);
    await db
      .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50)')
      .bind(t0)
      .run();
    await db
      .prepare(
        'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 1, 1, 0, 50, 0, 0, 0)',
      )
      .bind(t0)
      .run();
    await db
      .prepare('UPDATE monitor_state SET first_check_at = ?, last_check_at = ? WHERE id = 1')
      .bind(t0, t0)
      .run();

    const msg = await handleUptimeCommand(env, t0 + 3_600_000);
    expect(msg).toContain('Выполняется пересчёт');

    // T10: Verify D1 was NOT modified by /uptime
    const row = await db
      .prepare('SELECT engine_version FROM hourly_stats WHERE hour_start = ?')
      .bind(t0)
      .first<{ engine_version: number }>();
    expect(row?.engine_version).toBe(0);
  });

  it('T11, T12, T13, T14, T15, T16, T17, T18, T20: half-open [start, end) boundaries, boundary checks, and exact consistency', async () => {
    // Check exactly at 15:00:00 (start), 15:30:00, and 16:00:00 (end)
    const hStart = Date.UTC(2026, 11, 11, 15, 0, 0);
    const hEnd = Date.UTC(2026, 11, 11, 16, 0, 0);
    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });

    // 61 checks from 15:00:00 to 16:00:00 inclusive (check #61 is at 16:00:00 = hEnd)
    for (let m = 0; m <= 60; m++) {
      const ts = hStart + m * 60_000;
      await runMonitoringCycle(env, () => ts, okFetch, ts);
    }

    // T11 & T12: In [15:00:00, 16:00:00), check at 16:00:00 belongs to hour 16:00, NOT 15:00!
    const h15 = await db
      .prepare('SELECT total_checks, available_ms FROM hourly_stats WHERE hour_start = ?')
      .bind(hStart)
      .first<{ total_checks: number; available_ms: number }>();
    const h16 = await db
      .prepare('SELECT total_checks, available_ms FROM hourly_stats WHERE hour_start = ?')
      .bind(hEnd)
      .first<{ total_checks: number; available_ms: number }>();

    expect(h15?.total_checks).toBe(60);
    expect(h15?.available_ms).toBe(3_600_000);
    expect(h16?.total_checks).toBe(1);
    expect(h16?.available_ms).toBe(0);

    const win = await calculateUptimeFromEngine(db, '1 час', 3_600_000, hEnd, hStart);
    expect(win.totalChecks).toBe(60); // check at hEnd excluded!
    expect(win.availableMs).toBe(3_600_000);
    expect(win.unavailableMs).toBe(0);
    expect(win.unknownMs).toBe(0);
    expect(win.availableMs + win.unavailableMs + win.unknownMs).toBe(3_600_000);

    // T18: Raw vs aggregate match
    const winRaw = await calculateUptimeFromEngine(db, '1 час', 3_600_000, hEnd, hStart, true);
    expect(win.availableMs).toBe(winRaw.availableMs);
    expect(win.unavailableMs).toBe(winRaw.unavailableMs);
    expect(win.totalChecks).toBe(winRaw.totalChecks);
  });
});

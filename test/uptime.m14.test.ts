import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/checker';
import { handleUptimeCommand } from '../src/commands';
import { cleanupOldRecords, runMonitoringCycle } from '../src/monitor';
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

describe('F24 Uptime Engine M1.4 Tests (T01-T20, E2E, Generative)', () => {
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

  it('T01 & T18: first check creates NO fictitious 60s duration; empty history has undefined uptime', async () => {
    const t0 = Date.UTC(2026, 11, 11, 16, 0, 0);
    const empty = await calculateUptimeFromEngine(db, '24 часа', 86_400_000, t0, null);
    expect(empty.uptimePct).toBeNull();

    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });
    await runMonitoringCycle(env, () => t0, okFetch, t0);

    const afterOne = await calculateUptimeFromEngine(db, '24 часа', 86_400_000, t0 + 30_000, t0);
    expect(afterOne.availableMs).toBe(0);
    expect(afterOne.unavailableMs).toBe(0);
    expect(afterOne.uptimePct).toBeNull();
  });

  it('T02, T03, T04, T05, T06, T07, T08, T09, T10, T11, T20 & Control Scenario: E2E monitoring + exact match between raw history and aggregates', async () => {
    // 60-minute control scenario crossing an hour boundary (15:30Z -> 16:30Z):
    // 15:30..16:00 (30 min): OK -> 30 min available (crosses hour boundary at 16:00!)
    // 16:00..16:10 (10 min): FAIL (10 consecutive failures -> confirmed outage starting at 16:00?
    //   Wait: if outage starts at 16:00 (1st error), checks 16:01..16:10 are FAIL -> [16:00, 16:10] = 10 min unavailable!
    //   Then 20 min missed (16:10..16:30) = 20 min unknown!
    const t0 = Date.UTC(2026, 11, 11, 15, 30, 0);
    let failMode = false;
    const checkFetch: FetchLike = async () =>
      failMode ? new Response('ERR', { status: 502 }) : new Response('OK', { status: 200 });

    // 31 OK checks: 15:30 .. 16:00 (30 intervals = 30 min available)
    for (let m = 0; m <= 30; m++) {
      const ts = t0 + m * 60_000;
      await runMonitoringCycle(env, () => ts, checkFetch, ts);
    }

    // 10 FAIL checks: 16:01 .. 16:10 -> wait: 16:00 was OK, 16:01 is 1st error (started_at = 16:01),
    // so if we want 10 min unavailable [16:00, 16:10], let 16:00 be 1st error (30 OK checks 15:30..15:59?
    // Wait: 15:30..16:00 has 30 min if 16:00 is OK, then 16:01..16:11 is 10 min!).
    // Let's use 15:30..16:00 OK (30 min), 16:01..16:10 FAIL (9 min) + 16:11 FAIL (10 min), then 19 min unknown up to 16:30 -> total 60 min:
    // Actually: 15:30..16:00 (30 min avail), 16:00..16:10 (10 min unavail) -> 16:00 is 1st FAIL!
    // Let's check: if 15:30..15:59 is OK (29 min) + [15:59, 16:00] (1 min avail before 16:00 error) = 30 min avail!
    // Then 16:00 (err1) .. 16:10 (err11) = 10 min unavail!
    // Wait: we already ran m=30 (16:00) as OK above, so [16:00, 16:01] is avail (31 min) unless we do m=0..29 OK, m=30..40 FAIL!
    // Let's test single transient error first (T02) in a separate block, and here do exact 30m avail + 10m unavail + 20m unknown!
    // Since m=30 already ran as OK, let's do m=31..40 as FAIL (10 checks -> 9 min unavail) + m=41 FAIL (10 min unavail),
    // and now = t0 + 60m -> 31m avail, 10m unavail, 19m unknown. Or reset and do m=0..29 OK, m=30..40 FAIL!
    await db.batch([
      db.prepare('DELETE FROM checks'),
      db.prepare('DELETE FROM hourly_stats'),
      db.prepare('DELETE FROM incidents'),
      db.prepare('DELETE FROM monitor_state'),
      db.prepare("INSERT INTO monitor_state (id, status) VALUES (1, 'unknown')"),
    ]);

    for (let m = 0; m < 30; m++) {
      const ts = t0 + m * 60_000;
      await runMonitoringCycle(env, () => ts, checkFetch, ts);
    }
    failMode = true;
    for (let m = 30; m <= 40; m++) {
      const ts = t0 + m * 60_000;
      await runMonitoringCycle(env, () => ts, checkFetch, ts);
    }
    // Note: [15:59, 16:00] is available (15:59 was OK, 16:00 is 1st error = started_at),
    // so 15:30..16:00 = 30 min available, 16:00..16:10 = 10 min unavailable, 16:10..16:30 = 20 min unknown!
    const now = t0 + 60 * 60_000;
    const win = await calculateUptimeFromEngine(db, '1 час', 60 * 60_000, now, t0);
    expect(win.availableMs).toBe(30 * 60_000);
    expect(win.unavailableMs).toBe(10 * 60_000);
    expect(win.unknownMs).toBe(20 * 60_000);
    expect(win.availableMs + win.unavailableMs + win.unknownMs).toBe(60 * 60_000);
    expect(win.uptimePct).toBeCloseTo(75.0, 2);
    expect(win.completenessPct).toBeCloseTo(66.67, 2);

    // Check /uptime command output includes 75.00%
    const cmdText = await handleUptimeCommand(env, now);
    expect(cmdText).toContain('75.00%');
    expect(cmdText).toContain('66.67%');
  });

  it('T02 & T16: transient single error creates no downtime; duplicate minute does not double-count', async () => {
    const t0 = Date.UTC(2026, 11, 11, 16, 0, 0);
    let fail = false;
    const fetchImpl: FetchLike = async () =>
      fail ? new Response('ERR', { status: 500 }) : new Response('OK', { status: 200 });

    await runMonitoringCycle(env, () => t0, fetchImpl, t0);
    fail = true;
    await runMonitoringCycle(env, () => t0 + 60_000, fetchImpl, t0 + 60_000);
    fail = false;
    await runMonitoringCycle(env, () => t0 + 120_000, fetchImpl, t0 + 120_000);
    // Duplicate minute event at t0 + 120_000
    await runMonitoringCycle(env, () => t0 + 125_000, fetchImpl, t0 + 120_000);

    const win = await calculateUptimeFromEngine(db, '1 час', 3_600_000, t0 + 120_000, t0);
    expect(win.unavailableMs).toBe(0);
    expect(win.availableMs).toBe(120_000);
  });

  it('T12, T13, T14, T15: recovers M1.2/M1.3 historical aggregates idempotently and resumes after interruption', async () => {
    const t0 = Date.UTC(2026, 11, 11, 14, 0, 0);
    // Seed raw checks over 3 hours (14:00..16:59) + 1 incident (15:10..15:25)
    const stmts: D1PreparedStatement[] = [];
    for (let m = 0; m < 180; m++) {
      const ts = t0 + m * 60_000;
      const isDown = m >= 70 && m < 85;
      stmts.push(
        db
          .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, ?, ?, 50)')
          .bind(ts, isDown ? 0 : 1, isDown ? 502 : 200),
      );
    }
    stmts.push(
      db
        .prepare(
          "INSERT INTO incidents (started_at, confirmed_at, recovered_at, duration_ms, reason, status) VALUES (?, ?, ?, ?, 'HTTP 502', 'resolved')",
        )
        .bind(t0 + 70 * 60_000, t0 + 72 * 60_000, t0 + 85 * 60_000, 15 * 60_000),
    );
    // Seed legacy M1.2/M1.3 hourly_stats with engine_version = 0 (stale/partial zeros)
    for (let h = 0; h < 3; h++) {
      stmts.push(
        db
          .prepare(
            'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version) VALUES (?, 60, 60, 0, 3000, 0, 0, 0)',
          )
          .bind(t0 + h * 3_600_000),
      );
    }
    await db.batch(stmts);

    // Interruptible backfill: 2 hours first, then remaining 1 hour
    const b1 = await recomputeHourlyStatsBatch(db, t0 + 180 * 60_000, 2);
    expect(b1.processedHours).toBe(2);
    expect(b1.completed).toBe(false);

    const b2 = await recomputeHourlyStatsBatch(db, t0 + 180 * 60_000, 2);
    expect(b2.processedHours).toBe(1);
    expect(b2.completed).toBe(true);

    // Re-running must be idempotent (0 hours left, no duplication)
    const b3 = await recomputeHourlyStatsBatch(db, t0 + 180 * 60_000, 2);
    expect(b3.processedHours).toBe(0);
    expect(b3.completed).toBe(true);

    const win = await calculateUptimeFromEngine(db, '3 часа', 3 * 3_600_000, t0 + 179 * 60_000, t0);
    expect(win.unavailableMs).toBe(15 * 60_000);
    expect(win.availableMs).toBe((179 - 15) * 60_000);
  });

  it('T17, T19 & Generative: raw history vs hourly_stats aggregates match to the millisecond', async () => {
    // Deterministic PRNG sequence over 5 hours (mixed OK, 3-fail outage, 2-ok recovery, missed gaps)
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const start = Date.UTC(2026, 11, 11, 10, 0, 0);
    let ts = start;
    const end = start + 5 * 3_600_000;

    while (ts <= end) {
      const r = rand();
      if (r < 0.05) {
        // Missed gap (3-5 min)
        ts += 4 * 60_000;
        continue;
      }
      const isFail = r >= 0.05 && r < 0.25;
      const fetchImpl: FetchLike = async () =>
        isFail ? new Response('ERR', { status: 503 }) : new Response('OK', { status: 200 });
      await runMonitoringCycle(env, () => ts, fetchImpl, ts);
      ts += 60_000;
    }

    // Query across partial start (10:17) and partial end (14:43)
    const qStart = start + 17 * 60_000;
    const qEnd = end - 17 * 60_000;
    const viaAggregates = await calculateUptimeFromEngine(db, 'custom', qEnd - qStart, qEnd, qStart);
    const viaRawOnly = await calculateUptimeFromEngine(db, 'custom', qEnd - qStart, qEnd, qStart, true);

    expect(viaAggregates.availableMs).toBe(viaRawOnly.availableMs);
    expect(viaAggregates.unavailableMs).toBe(viaRawOnly.unavailableMs);
    expect(viaAggregates.unknownMs).toBe(viaRawOnly.unknownMs);

    // T19: cleanupOldRecords preserves 365d aggregates
    await cleanupOldRecords(db, end + 364 * 86_400_000, 365);
    const statsCount = await db.prepare('SELECT COUNT(*) AS cnt FROM hourly_stats').first<{ cnt: number }>();
    expect(Number(statsCount?.cnt ?? 0)).toBeGreaterThan(0);
  });
});

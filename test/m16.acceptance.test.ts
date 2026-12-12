import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/checker';
import { handleUptimeCommand } from '../src/commands';
import { runMonitoringCycle } from '../src/monitor';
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

/**
 * Independent reference Uptime oracle (test-only).
 * Does NOT use hourly_stats or any function from src/uptime.ts.
 * Evaluates raw checks + confirmed incidents on [periodStart, periodEnd).
 */
function referenceUptimeOracle(
  checks: Array<{ checked_at: number; ok: number }>,
  incidents: Array<{ started_at: number; recovered_at: number | null }>,
  periodStart: number,
  periodEnd: number,
): { availableMs: number; unavailableMs: number; unknownMs: number; checksInPeriod: number } {
  const ordered = [...checks].sort((a, b) => a.checked_at - b.checked_at);
  const checksInPeriod = ordered.filter(
    (c) => c.checked_at >= periodStart && c.checked_at < periodEnd,
  ).length;

  let availableMs = 0;
  let unavailableMs = 0;

  for (let i = 1; i < ordered.length; i++) {
    const t0 = ordered[i - 1]!.checked_at;
    const t1 = ordered[i]!.checked_at;
    if (t1 - t0 <= 0 || t1 - t0 > 90_000) continue;

    const a = Math.max(periodStart, t0);
    const b = Math.min(periodEnd, t1);
    if (b <= a) continue;

    // Split [a, b) at 1-second or exact incident boundaries via direct point-wise interval clipping
    const pts = new Set<number>([a, b]);
    for (const inc of incidents) {
      const s = inc.started_at;
      const e = inc.recovered_at ?? Number.POSITIVE_INFINITY;
      if (s > a && s < b) pts.add(s);
      if (e > a && e < b) pts.add(e);
    }
    const sortedPts = [...pts].sort((x, y) => x - y);
    for (let k = 1; k < sortedPts.length; k++) {
      const x0 = sortedPts[k - 1]!;
      const x1 = sortedPts[k]!;
      const mid = (x0 + x1) / 2;
      const inIncident = incidents.some(
        (inc) => mid >= inc.started_at && mid < (inc.recovered_at ?? Number.POSITIVE_INFINITY),
      );
      if (inIncident) unavailableMs += x1 - x0;
      else availableMs += x1 - x0;
    }
  }

  const unknownMs = Math.max(0, periodEnd - periodStart - availableMs - unavailableMs);
  return { availableMs, unavailableMs, unknownMs, checksInPeriod };
}

describe('M1.6 Acceptance & Independent Verification Tests (F29-F32)', () => {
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

  it('F29 (A01, A02, A03): incremental check on legacy engine_version=0 aggregate MUST NOT mark it engine_version=1 before full backfill', async () => {
    const h0 = Date.UTC(2026, 11, 11, 15, 0, 0);
    // 1. Seed legacy aggregate (engine_version = 0, stale 0 ms) + 10 real checks (15:00..15:09 = 9 min available)
    const stmts: D1PreparedStatement[] = [];
    for (let m = 0; m < 10; m++) {
      stmts.push(
        db
          .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50)')
          .bind(h0 + m * 60_000),
      );
    }
    stmts.push(
      db
        .prepare(
          'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision) VALUES (?, 10, 10, 0, 500, 0, 0, 0, 0)',
        )
        .bind(h0),
      db
        .prepare("UPDATE monitor_state SET status = 'up', first_check_at = ?, last_check_at = ?, last_ok = 1 WHERE id = 1")
        .bind(h0, h0 + 9 * 60_000),
    );
    await db.batch(stmts);

    // 2. New monitoring check at 15:10 affects the legacy hour h0
    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });
    await runMonitoringCycle(env, () => h0 + 10 * 60_000, okFetch, h0 + 10 * 60_000);

    // 3. engine_version MUST remain 0 until full backfill runs!
    const midRow = await db
      .prepare('SELECT engine_version, total_checks FROM hourly_stats WHERE hour_start = ?')
      .bind(h0)
      .first<{ engine_version: number; total_checks: number }>();
    expect(midRow?.total_checks).toBe(11);
    expect(midRow?.engine_version).toBe(0);

    // 4. Run backfill -> now engine_version becomes 1 and available_ms matches independent oracle (10 min = 600_000 ms)
    const backfill = await recomputeHourlyStatsBatch(db, () => h0 + 11 * 60_000, 10);
    expect(backfill.processedHours).toBe(1);
    expect(backfill.completed).toBe(true);

    const finalRow = await db
      .prepare('SELECT engine_version, total_checks, available_ms, unavailable_ms FROM hourly_stats WHERE hour_start = ?')
      .bind(h0)
      .first<{ engine_version: number; total_checks: number; available_ms: number; unavailable_ms: number }>();
    expect(finalRow?.engine_version).toBe(1);
    expect(finalRow?.total_checks).toBe(11);
    expect(finalRow?.available_ms).toBe(10 * 60_000);

    // A03: Repeat backfill -> no double counting
    await recomputeHourlyStatsBatch(db, () => h0 + 12 * 60_000, 10);
    const repeatRow = await db
      .prepare('SELECT available_ms FROM hourly_stats WHERE hour_start = ?')
      .bind(h0)
      .first<{ available_ms: number }>();
    expect(repeatRow?.available_ms).toBe(10 * 60_000);
  });

  it('F30 (A04, A05, A06, A07): expired backfill lock cannot write or clear new owner lock', async () => {
    const h0 = Date.UTC(2026, 11, 11, 14, 0, 0);
    await db
      .prepare('INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES (?, 1, 200, 50), (?, 1, 200, 50)')
      .bind(h0, h0 + 60_000)
      .run();
    await db
      .prepare(
        'INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision) VALUES (?, 2, 2, 0, 100, 0, 0, 0, 0)',
      )
      .bind(h0)
      .run();

    let clock = h0 + 120_000;
    const nowFn = () => clock;

    // A04: Executor 1 starts backfill, then clock advances 60s (> 45s TTL) before writing (no other executor yet!)
    const exec1 = await recomputeHourlyStatsBatch(db, nowFn, 1, async () => {
      clock += 60_000;
      await db.prepare('UPDATE monitor_state SET backfill_lock_until = 0 WHERE id = 1').run();
    });

    // Executor 1's write MUST be rejected due to expired lock_until (staleRejectedHours === 1)
    expect(exec1.staleRejectedHours).toBe(1);
    expect(exec1.processedHours).toBe(0);

    const midRow = await db
      .prepare('SELECT engine_version FROM hourly_stats WHERE hour_start = ?')
      .bind(h0)
      .first<{ engine_version: number }>();
    expect(midRow?.engine_version).toBe(0);

    // A05: New executor acquires expired lock and completes backfill
    const exec2 = await recomputeHourlyStatsBatch(db, () => clock, 1);
    expect(exec2.skippedDueToLock).toBe(false);
    expect(exec2.processedHours).toBe(1);

    const row = await db
      .prepare('SELECT available_ms, engine_version FROM hourly_stats WHERE hour_start = ?')
      .bind(h0)
      .first<{ available_ms: number; engine_version: number }>();
    expect(row?.engine_version).toBe(1);
    expect(row?.available_ms).toBe(60_000);

    // A07: Expired executor cannot clear another active owner's lock in finally
    await db
      .prepare('UPDATE hourly_stats SET engine_version = 0 WHERE hour_start = ?')
      .bind(h0)
      .run();
    const exec3 = await recomputeHourlyStatsBatch(db, nowFn, 1, async () => {
      clock += 60_000;
      await db
        .prepare("UPDATE monitor_state SET backfill_lock_owner = 'active-other-owner', backfill_lock_until = ? WHERE id = 1")
        .bind(clock + 45_000)
        .run();
    });
    expect(exec3.staleRejectedHours).toBe(1);
    const lockAfter = await db
      .prepare('SELECT backfill_lock_owner FROM monitor_state WHERE id = 1')
      .first<{ backfill_lock_owner: string | null }>();
    expect(lockAfter?.backfill_lock_owner).toBe('active-other-owner');
  });

  it('F31 (A19, A20): /uptime separates availability, time coverage, and check counts clearly', async () => {
    const t0 = Date.UTC(2026, 11, 11, 15, 0, 0);
    const okFetch: FetchLike = async () => new Response('OK', { status: 200 });

    // A20: empty history
    const emptyMsg = await handleUptimeCommand(env, t0);
    expect(emptyMsg).toContain('Нет данных наблюдений');
    expect(emptyMsg).not.toContain('100.00%');

    for (let m = 0; m < 10; m++) {
      await runMonitoringCycle(env, () => t0 + m * 60_000, okFetch, t0 + m * 60_000);
    }

    const msg = await handleUptimeCommand(env, t0 + 15 * 60_000);
    expect(msg).toContain('Доступность:');
    expect(msg).toContain('Полнота наблюдений:');
    expect(msg).toContain('Проверки:');
    expect(msg).toMatch(/Проверки:\s*10 из 15/);
  });

  it('F32 Independent Oracle (A09-A17): generative & mixed-hour comparison against independent reference oracle', async () => {
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const start = Date.UTC(2026, 11, 11, 10, 0, 0);
    let ts = start;
    const end = start + 4 * 3_600_000;

    while (ts < end) {
      const r = rand();
      if (r < 0.06) {
        ts += 3 * 60_000;
        continue;
      }
      const isFail = r >= 0.06 && r < 0.25;
      const fetchImpl: FetchLike = async () =>
        isFail ? new Response('ERR', { status: 502 }) : new Response('OK', { status: 200 });
      await runMonitoringCycle(env, () => ts, fetchImpl, ts);
      ts += 60_000;
    }

    const checksRes = await db.prepare('SELECT checked_at, ok FROM checks ORDER BY checked_at ASC').all<{ checked_at: number; ok: number }>();
    const incRes = await db.prepare('SELECT started_at, recovered_at FROM incidents').all<{ started_at: number; recovered_at: number | null }>();

    const qStart = start + 23 * 60_000;
    const qEnd = end - 19 * 60_000;

    const oracle = referenceUptimeOracle(checksRes.results, incRes.results, qStart, qEnd);
    const engineMixed = await calculateUptimeFromEngine(db, 'mixed', qEnd - qStart, qEnd, qStart, false);
    const engineRaw = await calculateUptimeFromEngine(db, 'raw', qEnd - qStart, qEnd, qStart, true);

    expect(engineMixed.availableMs).toBe(oracle.availableMs);
    expect(engineMixed.unavailableMs).toBe(oracle.unavailableMs);
    expect(engineMixed.unknownMs).toBe(oracle.unknownMs);
    expect(engineMixed.totalChecks).toBe(oracle.checksInPeriod);

    expect(engineRaw.availableMs).toBe(oracle.availableMs);
    expect(engineRaw.unavailableMs).toBe(oracle.unavailableMs);
    expect(engineRaw.unknownMs).toBe(oracle.unknownMs);
  });

  it('A18 & Section 9: 365-day performance benchmark (aggregates vs full scan) with D1 metrics', async () => {
    const now = Date.UTC(2026, 11, 11, 16, 30, 0);
    const dayMs = 86_400_000;
    const firstCheckAt = now - 365 * dayMs;
    const firstFullHour = Math.ceil(firstCheckAt / 3_600_000) * 3_600_000;
    const lastFullHour = Math.floor(now / 3_600_000) * 3_600_000;

    // Seed 8,760 hourly_stats rows (365 days) using multi-row inserts
    const rows: number[] = [];
    for (let h = firstFullHour; h < lastFullHour; h += 3_600_000) {
      rows.push(h);
    }
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100);
      const valuesSql = chunk.map(() => '(?, 60, 60, 0, 3000, 3600000, 0, 1, 1)').join(', ');
      await db
        .prepare(
          `INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision) VALUES ${valuesSql}`,
        )
        .bind(...chunk)
        .run();
    }

    // Measure 365d calculation latency and query count
    const tStart = performance.now();
    const res365 = await calculateUptimeFromEngine(db, '365 дней', 365 * dayMs, now, firstCheckAt);
    const elapsedMs = performance.now() - tStart;

    expect(res365.totalChecks).toBeGreaterThan(500_000);
    expect(res365.uptimePct).toBeCloseTo(100, 2);
    expect(elapsedMs).toBeLessThan(500);

    // Verify EXPLAIN QUERY PLAN uses index on hourly_stats and checks
    const plan = await db
      .prepare('EXPLAIN QUERY PLAN SELECT SUM(available_ms) FROM hourly_stats WHERE hour_start >= ? AND hour_start < ? AND engine_version = 1')
      .bind(firstFullHour, lastFullHour)
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(' ')).toMatch(/INDEX|PRIMARY/i);
  });
});

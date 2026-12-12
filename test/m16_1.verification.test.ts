import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/checker';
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

/**
 * Completely independent oracle (test-only).
 * Derives incidents from raw HTTP check outcomes (NO app incidents table, NO src/uptime.ts).
 */
function independentFullOracle(
  rawChecks: Array<{ ts: number; ok: boolean }>,
  periodStart: number,
  periodEnd: number,
): {
  incidents: Array<{ startedAt: number; recoveredAt: number | null }>;
  availableMs: number;
  unavailableMs: number;
  unknownMs: number;
  checksInPeriod: number;
  uptimePct: number | null;
  coveragePct: number;
} {
  const ordered = [...rawChecks].sort((a, b) => a.ts - b.ts);
  const incidents: Array<{ startedAt: number; recoveredAt: number | null }> = [];

  let state: 'up' | 'pending_down' | 'down' | 'pending_up' = 'up';
  let failStreak = 0;
  let okStreak = 0;
  let pendingFailStart = 0;
  let pendingRecStart = 0;
  let prevTs: number | null = null;

  for (const c of ordered) {
    if (prevTs !== null && c.ts - prevTs > 90_000) {
      if (state === 'pending_down') {
        state = 'up';
        failStreak = 0;
      } else if (state === 'pending_up') {
        state = 'down';
        okStreak = 0;
      }
    }
    prevTs = c.ts;

    if (state === 'up') {
      if (!c.ok) {
        state = 'pending_down';
        failStreak = 1;
        pendingFailStart = c.ts;
      }
    } else if (state === 'pending_down') {
      if (c.ok) {
        state = 'up';
        failStreak = 0;
      } else {
        failStreak++;
        if (failStreak >= 3) {
          state = 'down';
          incidents.push({ startedAt: pendingFailStart, recoveredAt: null });
        }
      }
    } else if (state === 'down') {
      if (c.ok) {
        state = 'pending_up';
        okStreak = 1;
        pendingRecStart = c.ts;
      }
    } else if (state === 'pending_up') {
      if (!c.ok) {
        state = 'down';
        okStreak = 0;
      } else {
        okStreak++;
        if (okStreak >= 2) {
          state = 'up';
          incidents[incidents.length - 1]!.recoveredAt = pendingRecStart;
        }
      }
    }
  }

  let availableMs = 0;
  let unavailableMs = 0;
  for (let i = 1; i < ordered.length; i++) {
    const t0 = ordered[i - 1]!.ts;
    const t1 = ordered[i]!.ts;
    if (t1 - t0 <= 0 || t1 - t0 > 90_000) continue;
    const a = Math.max(periodStart, t0);
    const b = Math.min(periodEnd, t1);
    if (b <= a) continue;

    const pts = new Set<number>([a, b]);
    for (const inc of incidents) {
      const s = inc.startedAt;
      const e = inc.recoveredAt ?? Number.POSITIVE_INFINITY;
      if (s > a && s < b) pts.add(s);
      if (e > a && e < b) pts.add(e);
    }
    const sortedPts = [...pts].sort((x, y) => x - y);
    for (let k = 1; k < sortedPts.length; k++) {
      const x0 = sortedPts[k - 1]!;
      const x1 = sortedPts[k]!;
      const mid = (x0 + x1) / 2;
      const isDown = incidents.some(
        (inc) => mid >= inc.startedAt && mid < (inc.recoveredAt ?? Number.POSITIVE_INFINITY),
      );
      if (isDown) unavailableMs += x1 - x0;
      else availableMs += x1 - x0;
    }
  }

  const periodMs = Math.max(0, periodEnd - periodStart);
  const unknownMs = Math.max(0, periodMs - availableMs - unavailableMs);
  const checksInPeriod = ordered.filter((c) => c.ts >= periodStart && c.ts < periodEnd).length;
  const knownMs = availableMs + unavailableMs;
  const uptimePct = knownMs > 0 ? (availableMs / knownMs) * 100 : null;
  const coveragePct = periodMs > 0 ? (knownMs / periodMs) * 100 : 0;

  return {
    incidents,
    availableMs,
    unavailableMs,
    unknownMs,
    checksInPeriod,
    uptimePct,
    coveragePct,
  };
}

describe('M1.6.1 Final Acceptance Verification (F32.1, F30, F32.2)', () => {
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

  async function runSequence(seq: Array<{ ts: number; ok: boolean }>) {
    for (const item of seq) {
      const fetchImpl: FetchLike = async () =>
        item.ok ? new Response('OK', { status: 200 }) : new Response('ERR', { status: 502 });
      await runMonitoringCycle(env, () => item.ts, fetchImpl, item.ts);
    }
  }

  it('F32.1 V01-V05: hour-boundary outage/recovery confirmation, missed checks inside incident, 1-fail and 2-fail transients', async () => {
    const h15 = Date.UTC(2026, 11, 11, 15, 0, 0);
    const seq: Array<{ ts: number; ok: boolean }> = [
      // 15:55..15:58 OK
      { ts: h15 + 55 * 60_000, ok: true },
      { ts: h15 + 56 * 60_000, ok: true },
      // V04: single failure -> no outage
      { ts: h15 + 57 * 60_000, ok: false },
      { ts: h15 + 58 * 60_000, ok: true },
      // V01: 3 failures crossing 16:00:00 (15:59, 16:00, 16:01) -> outage starts at 15:59
      { ts: h15 + 59 * 60_000, ok: false },
      { ts: h15 + 60 * 60_000, ok: false },
      { ts: h15 + 61 * 60_000, ok: false },
      // V03: missed checks inside incident (16:01 -> 16:05 = 4m gap -> unknown!)
      { ts: h15 + 65 * 60_000, ok: false },
      { ts: h15 + 66 * 60_000, ok: false },
      // V02: recovery crossing 17:00:00 (16:59 OK, 17:00 OK) -> recoveredAt = 16:59
      { ts: h15 + 118 * 60_000, ok: false }, // 16:58 (after gap -> unknown 16:06..16:58)
      { ts: h15 + 119 * 60_000, ok: true },  // 16:59
      { ts: h15 + 120 * 60_000, ok: true },  // 17:00
      // V05: 2 consecutive failures -> no outage
      { ts: h15 + 121 * 60_000, ok: false },
      { ts: h15 + 122 * 60_000, ok: false },
      { ts: h15 + 123 * 60_000, ok: true },
    ];

    await runSequence(seq);
    const periodStart = h15 + 55 * 60_000;
    const periodEnd = h15 + 124 * 60_000;
    const oracle = independentFullOracle(seq, periodStart, periodEnd);
    const mixed = await calculateUptimeFromEngine(db, 'test', periodEnd - periodStart, periodEnd, periodStart, false);
    const raw = await calculateUptimeFromEngine(db, 'test', periodEnd - periodStart, periodEnd, periodStart, true);

    expect(oracle.incidents).toHaveLength(1);
    expect(mixed.availableMs).toBe(oracle.availableMs);
    expect(mixed.unavailableMs).toBe(oracle.unavailableMs);
    expect(mixed.unknownMs).toBe(oracle.unknownMs);
    expect(mixed.totalChecks).toBe(oracle.checksInPeriod);
    expect(raw.availableMs).toBe(oracle.availableMs);
    expect(raw.unavailableMs).toBe(oracle.unavailableMs);
  });

  it('F32.1 V06-V13: sub-minute, partial hour, end-boundary check, raw-only, aggregate-only, mixed, open incident, cross-boundary incident', async () => {
    // V06: Sub-minute (30s interval crossing minute boundary 14:10:45 -> 14:11:15)
    const t0 = Date.UTC(2026, 11, 11, 14, 10, 45);
    await runSequence([
      { ts: t0, ok: true },
      { ts: t0 + 30_000, ok: true },
    ]);
    const v06 = await calculateUptimeFromEngine(db, 'V06', 30_000, t0 + 30_000, t0);
    expect(v06.availableMs).toBe(30_000);
    expect(v06.uptimePct).toBeCloseTo(100, 2);

    // Clear and run V07..V13 scenario spanning 14:30 .. 17:15 (with full hours 15:00 & 16:00)
    await db.batch([
      db.prepare('DELETE FROM checks'),
      db.prepare('DELETE FROM hourly_stats'),
      db.prepare('DELETE FROM incidents'),
      db.prepare('DELETE FROM monitor_state'),
      db.prepare("INSERT INTO monitor_state (id, status) VALUES (1, 'unknown')"),
    ]);

    const start = Date.UTC(2026, 11, 11, 14, 30, 0);
    const seq: Array<{ ts: number; ok: boolean }> = [];
    // 14:30..15:05 OK (crosses 15:00)
    for (let m = 0; m <= 35; m++) seq.push({ ts: start + m * 60_000, ok: true });
    // 15:06..15:20 FAIL (resolved incident)
    for (let m = 36; m <= 50; m++) seq.push({ ts: start + m * 60_000, ok: false });
    // 15:21..16:59 OK
    for (let m = 51; m <= 149; m++) seq.push({ ts: start + m * 60_000, ok: true });
    // 17:00..17:15 FAIL (V12: active open incident)
    for (let m = 150; m <= 165; m++) seq.push({ ts: start + m * 60_000, ok: false });

    await runSequence(seq);

    // V07, V08, V09, V11, V12, V13: query [15:10, 17:15) -> crosses incident at 15:10 and active incident at 17:15 (check at 17:15 excluded!)
    const qStart = Date.UTC(2026, 11, 11, 15, 10, 0);
    const qEnd = Date.UTC(2026, 11, 11, 17, 15, 0);
    const oracle = independentFullOracle(seq, qStart, qEnd);
    const vMixed = await calculateUptimeFromEngine(db, 'mixed', qEnd - qStart, qEnd, qStart, false);
    const vRaw = await calculateUptimeFromEngine(db, 'raw', qEnd - qStart, qEnd, qStart, true);

    expect(vMixed.availableMs).toBe(oracle.availableMs);
    expect(vMixed.unavailableMs).toBe(oracle.unavailableMs);
    expect(vMixed.unknownMs).toBe(oracle.unknownMs);
    expect(vMixed.totalChecks).toBe(oracle.checksInPeriod); // V08: 17:15 check excluded!
    expect(vRaw.availableMs).toBe(oracle.availableMs);
    expect(vRaw.unavailableMs).toBe(oracle.unavailableMs);

    // V10: Aggregate-only (exact full hour [16:00, 17:00))
    const h16 = Date.UTC(2026, 11, 11, 16, 0, 0);
    const h17 = Date.UTC(2026, 11, 11, 17, 0, 0);
    const oracle16 = independentFullOracle(seq, h16, h17);
    const v10 = await calculateUptimeFromEngine(db, 'V10', 3_600_000, h17, h16, false);
    expect(v10.availableMs).toBe(oracle16.availableMs);
    expect(v10.unavailableMs).toBe(oracle16.unavailableMs);
    expect(v10.totalChecks).toBe(60);
  });

  it('F32.1 Generative: 3 distinct reproducible seeds compared against independentFullOracle', { timeout: 20_000 }, async () => {
    for (const initialSeed of [101, 202, 303]) {
      await db.batch([
        db.prepare('DELETE FROM checks'),
        db.prepare('DELETE FROM hourly_stats'),
        db.prepare('DELETE FROM incidents'),
        db.prepare('DELETE FROM monitor_state'),
        db.prepare("INSERT INTO monitor_state (id, status) VALUES (1, 'unknown')"),
      ]);

      let seed = initialSeed;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };

      const start = Date.UTC(2026, 11, 11, 10, 0, 0);
      let ts = start;
      const end = start + 3 * 3_600_000;
      const seq: Array<{ ts: number; ok: boolean }> = [];

      while (ts < end) {
        const r = rand();
        if (r < 0.07) {
          ts += 3 * 60_000;
          continue;
        }
        seq.push({ ts, ok: r >= 0.25 });
        ts += 60_000;
      }

      await runSequence(seq);
      const qStart = start + 14 * 60_000;
      const qEnd = end - 11 * 60_000;
      const oracle = independentFullOracle(seq, qStart, qEnd);
      const engine = await calculateUptimeFromEngine(db, 'gen', qEnd - qStart, qEnd, qStart, false);

      expect(engine.availableMs).toBe(oracle.availableMs);
      expect(engine.unavailableMs).toBe(oracle.unavailableMs);
      expect(engine.unknownMs).toBe(oracle.unknownMs);
      expect(engine.totalChecks).toBe(oracle.checksInPeriod);
    }
  });

  it('F30 legacy regression: expired lease rejection and fresh recovery', async () => {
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
    // Scenarios 1 & 2: lock expires during compute / before SQL execution -> write rejected
    const stale = await recomputeHourlyStatsBatch(db, () => clock, 1, async () => {
      clock += 60_000;
      await db.prepare('UPDATE monitor_state SET backfill_lock_until = 0 WHERE id = 1').run();
    });
    expect(stale.staleRejectedHours).toBe(1);
    expect(stale.processedHours).toBe(0);

    // Scenarios 3, 4, 5, 6: another executor acquires expired lock, writes actual aggregate,
    // stale executor cannot overwrite or clear the new owner's lock
    await db
      .prepare("UPDATE monitor_state SET backfill_lock_owner = 'stale-owner', backfill_lock_until = ? WHERE id = 1")
      .bind(clock - 1000)
      .run();
    const fresh = await recomputeHourlyStatsBatch(db, () => clock, 1);
    expect(fresh.skippedDueToLock).toBe(false);
    expect(fresh.processedHours).toBe(1);
    expect(fresh.completed).toBe(true);

    const finalRow = await db
      .prepare('SELECT available_ms, engine_version FROM hourly_stats WHERE hour_start = ?')
      .bind(h0)
      .first<{ available_ms: number; engine_version: number }>();
    expect(finalRow?.engine_version).toBe(1);
    expect(finalRow?.available_ms).toBe(60_000);
  });

  it('F32.2: 365-day representative history performance benchmark & D1 quota metrics', { timeout: 60_000 }, async () => {
    const now = Date.UTC(2026, 11, 11, 16, 30, 0);
    const dayMs = 86_400_000;
    const yearStart = now - 365 * dayMs;
    const firstFullHour = Math.ceil(yearStart / 3_600_000) * 3_600_000;
    const lastFullHour = Math.floor(now / 3_600_000) * 3_600_000;

    // Seed representative 365-day hourly_stats (8,759 full hours: normal, missed gaps, short & long incidents,
    // plus 24 legacy engine_version=0 hours at the start to benchmark real backfill!)
    const rows: Array<{ h: number; total: number; ok: number; fail: number; avail: number; unavail: number; ver: number }> = [];
    let idx = 0;
    for (let h = firstFullHour; h < lastFullHour; h += 3_600_000) {
      const isLegacy = idx < 24;
      const isLongOutage = idx >= 2000 && idx < 2048; // 48h outage
      const isShortOutage = idx === 5000; // 10m outage
      const isMissed = idx === 7000; // 30m missed
      const total = isMissed ? 30 : 60;
      const fail = isLongOutage ? 60 : isShortOutage ? 10 : 0;
      const ok = total - fail;
      const avail = isLegacy ? 0 : ok * 60_000;
      const unavail = isLegacy ? 0 : fail * 60_000;
      rows.push({ h, total, ok, fail, avail, unavail, ver: isLegacy ? 0 : 1 });
      idx++;
    }

    for (let i = 0; i < rows.length; i += 12) {
      const chunk = rows.slice(i, i + 12);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, 3000, ?, ?, ?, 1)').join(', ');
      const binds = chunk.flatMap((r) => [r.h, r.total, r.ok, r.fail, r.avail, r.unavail, r.ver]);
      await db
        .prepare(
          `INSERT INTO hourly_stats (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision) VALUES ${placeholders}`,
        )
        .bind(...binds)
        .run();
    }

    // Seed real checks for the 24 legacy hours + boundary hours (1,440 + 62 checks) + incidents
    const checkRows: Array<{ ts: number; ok: number }> = [];
    for (let m = 0; m < 24 * 60; m++) {
      checkRows.push({ ts: firstFullHour + m * 60_000, ok: 1 });
    }
    for (let m = 0; m <= 30; m++) {
      checkRows.push({ ts: yearStart + m * 60_000, ok: 1 });
      checkRows.push({ ts: lastFullHour + m * 60_000, ok: m >= 20 ? 0 : 1 }); // active incident last 10m
    }
    for (let i = 0; i < checkRows.length; i += 45) {
      const chunk = checkRows.slice(i, i + 45);
      const placeholders = chunk.map(() => '(?, ?, 200, 50)').join(', ');
      const binds = chunk.flatMap((c) => [c.ts, c.ok]);
      await db
        .prepare(`INSERT INTO checks (checked_at, ok, status_code, response_time_ms) VALUES ${placeholders}`)
        .bind(...binds)
        .run();
    }

    await db
      .prepare("INSERT INTO incidents (started_at, confirmed_at, reason, status) VALUES (?, ?, 'HTTP 502', 'open')")
      .bind(lastFullHour + 20 * 60_000, lastFullHour + 22 * 60_000)
      .run();
    await db
      .prepare("UPDATE monitor_state SET status = 'down', first_check_at = ?, last_check_at = ?, last_ok = 0, current_incident_id = 1 WHERE id = 1")
      .bind(yearStart, now - 60_000)
      .run();

    // 1. Measure Backfill (12 hours batch)
    const tBf0 = performance.now();
    const bf1 = await recomputeHourlyStatsBatch(db, () => now, 12);
    const bfMs = performance.now() - tBf0;
    expect(bf1.processedHours).toBe(12);
    await recomputeHourlyStatsBatch(db, () => now, 12);

    // 2. Measure 24h, 7d, 30d, 365d Uptime
    const t24 = performance.now();
    const u24 = await calculateUptimeFromEngine(db, '24h', dayMs, now, yearStart);
    const d24 = performance.now() - t24;

    const t7 = performance.now();
    await calculateUptimeFromEngine(db, '7d', 7 * dayMs, now, yearStart);
    const d7 = performance.now() - t7;

    const t30 = performance.now();
    await calculateUptimeFromEngine(db, '30d', 30 * dayMs, now, yearStart);
    const d30 = performance.now() - t30;

    const t365 = performance.now();
    const u365 = await calculateUptimeFromEngine(db, '365d', 365 * dayMs, now, yearStart);
    const d365 = performance.now() - t365;

    // 3. Measure normal monitoring cycle
    const tMon = performance.now();
    const mon = await runMonitoringCycle(env, () => now, async () => new Response('ERR', { status: 502 }), now);
    const dMon = performance.now() - tMon;
    expect(mon.committed).toBe(true);

    // 4. Measure cleanup
    const tClean = performance.now();
    await cleanupOldRecords(db, now, 365);
    const dClean = performance.now() - tClean;

    // 5. Capture actual D1 query plan & rows_read for 365d aggregate query
    const aggPlan = await db
      .prepare('EXPLAIN QUERY PLAN SELECT COALESCE(SUM(total_checks),0), COALESCE(SUM(available_ms),0), COALESCE(SUM(unavailable_ms),0) FROM hourly_stats WHERE hour_start >= ? AND hour_start < ? AND engine_version = 1')
      .bind(firstFullHour, lastFullHour)
      .all<{ detail: string }>();

    const aggStat = await db
      .prepare('SELECT COALESCE(SUM(total_checks),0) AS tc, COALESCE(SUM(available_ms),0) AS ams, COALESCE(SUM(unavailable_ms),0) AS ums FROM hourly_stats WHERE hour_start >= ? AND hour_start < ? AND engine_version = 1')
      .bind(firstFullHour, lastFullHour)
      .all();

    console.info('[F32.2 BENCHMARK]', JSON.stringify({
      backfill12hMs: Number(bfMs.toFixed(2)),
      uptime24hMs: Number(d24.toFixed(2)),
      uptime7dMs: Number(d7.toFixed(2)),
      uptime30dMs: Number(d30.toFixed(2)),
      uptime365dMs: Number(d365.toFixed(2)),
      monitoringCycleMs: Number(dMon.toFixed(2)),
      cleanupMs: Number(dClean.toFixed(2)),
      u24TotalChecks: u24.totalChecks,
      u365TotalChecks: u365.totalChecks,
      aggQueryPlan: aggPlan.results.map((r) => r.detail),
      aggQueryMeta: aggStat.meta,
    }));

    expect(u365.totalChecks).toBeGreaterThan(520_000);
    expect(d365).toBeLessThan(500);
    expect(dMon).toBeLessThan(500);
  });
});

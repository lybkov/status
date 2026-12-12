export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const MISSED_CHECK_GAP_MS = 90_000;
export const UPTIME_ENGINE_VERSION = 1;
const BACKFILL_LOCK_TTL_MS = 45_000;
// SQLite evaluates 'now' when the statement executes, including queued batches.
const DATABASE_NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

export interface CheckRecord {
  checked_at: number;
  ok: number;
  response_time_ms?: number;
}

export interface IncidentInterval {
  started_at: number;
  recovered_at: number | null;
}

export interface IntervalDurations {
  availableMs: number;
  unavailableMs: number;
  unknownMs: number;
}

export interface UptimeWindowResult {
  label: string;
  uptimePct: number | null;
  availableMs: number;
  unavailableMs: number;
  unknownMs: number;
  totalChecks: number;
  expectedChecks: number;
  completenessPct: number;
  confirmedDowntimeMs: number;
  actualStartAt: number | null;
  isShortHistory: boolean;
}

export interface BackfillResult {
  processedHours: number;
  staleRejectedHours: number;
  completed: boolean;
  skippedDueToLock: boolean;
}

function mergeIncidents(incidents: IncidentInterval[]): Array<{ start: number; end: number }> {
  const sorted = incidents
    .map((i) => ({ start: i.started_at, end: i.recovered_at ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [];
  for (const cur of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Single source of truth for classifying consecutive observed check intervals
 * into available, unavailable, and unknown milliseconds within half-open [rangeStart, rangeEnd).
 */
export function classifyObservedIntervals(
  checks: CheckRecord[],
  incidents: IncidentInterval[],
  rangeStart: number,
  rangeEnd: number,
): IntervalDurations {
  if (rangeEnd <= rangeStart) {
    return { availableMs: 0, unavailableMs: 0, unknownMs: 0 };
  }

  const totalSpan = rangeEnd - rangeStart;
  const mergedIncidents = mergeIncidents(incidents);
  let availableMs = 0;
  let unavailableMs = 0;

  for (let i = 1; i < checks.length; i++) {
    const prev = checks[i - 1]!;
    const cur = checks[i]!;
    const gap = cur.checked_at - prev.checked_at;
    if (gap <= 0 || gap > MISSED_CHECK_GAP_MS) {
      continue;
    }

    const segStart = Math.max(rangeStart, prev.checked_at);
    const segEnd = Math.min(rangeEnd, cur.checked_at);
    if (segEnd <= segStart) {
      continue;
    }

    let cursor = segStart;
    for (const inc of mergedIncidents) {
      if (inc.end <= cursor) continue;
      if (inc.start >= segEnd) break;

      if (inc.start > cursor) {
        availableMs += Math.min(segEnd, inc.start) - cursor;
        cursor = Math.min(segEnd, inc.start);
      }
      if (cursor < segEnd && inc.end > cursor) {
        const unavailEnd = Math.min(segEnd, inc.end);
        unavailableMs += unavailEnd - cursor;
        cursor = unavailEnd;
      }
      if (cursor >= segEnd) break;
    }

    if (cursor < segEnd) {
      availableMs += segEnd - cursor;
    }
  }

  const unknownMs = Math.max(0, totalSpan - availableMs - unavailableMs);
  return { availableMs, unavailableMs, unknownMs };
}

/**
 * Builds atomic D1 statements for hourly_stats during a monitoring cycle,
 * using classifyObservedIntervals as the sole classification rule (F27).
 */
export async function buildHourlyStatsUpdatesForMonitoring(
  db: D1Database,
  params: {
    checkAt: number;
    okInt: number;
    responseTimeMs: number;
    prevCheckAt: number | null;
    prevOk: number | null;
    isCurrentlyDown: boolean;
    confirmOutageStartedAt: number | null;
    confirmRecoveryRecoveredAt: number | null;
    currentIncidentId: number | null;
    lockOwner: string;
    commitNow: number;
  },
): Promise<D1PreparedStatement[]> {
  const {
    checkAt,
    okInt,
    responseTimeMs,
    prevCheckAt,
    prevOk,
    isCurrentlyDown,
    confirmOutageStartedAt,
    confirmRecoveryRecoveredAt,
    currentIncidentId,
    lockOwner,
    commitNow,
  } = params;

  const hourStart = Math.floor(checkAt / HOUR_MS) * HOUR_MS;
  const failInt = okInt === 1 ? 0 : 1;
  const lockGuardSubquery =
    'SELECT 1 FROM monitor_state WHERE id = 1 AND lock_owner = ? AND lock_until >= ?';

  if (confirmOutageStartedAt !== null || (confirmRecoveryRecoveredAt !== null && currentIncidentId !== null)) {
    const affectedStart = confirmOutageStartedAt ?? confirmRecoveryRecoveredAt!;
    const startHour = Math.floor(affectedStart / HOUR_MS) * HOUR_MS;

    const [checksRes, incidentsRes] = await Promise.all([
      db
        .prepare(
          `SELECT checked_at, ok, response_time_ms FROM checks
           WHERE checked_at >= ? AND checked_at < ?
           ORDER BY checked_at ASC`,
        )
        .bind(startHour - MISSED_CHECK_GAP_MS, checkAt)
        .all<CheckRecord>(),
      db
        .prepare(
          `SELECT id, started_at, recovered_at FROM incidents
           WHERE started_at < ? AND (recovered_at IS NULL OR recovered_at > ?)`,
        )
        .bind(checkAt + 1, startHour)
        .all<{ id: number; started_at: number; recovered_at: number | null }>(),
    ]);

    const allChecks: CheckRecord[] = [
      ...checksRes.results,
      { checked_at: checkAt, ok: okInt, response_time_ms: responseTimeMs },
    ];
    const allIncidents: IncidentInterval[] = incidentsRes.results.map((inc) =>
      confirmRecoveryRecoveredAt !== null && currentIncidentId !== null && inc.id === currentIncidentId
        ? { started_at: inc.started_at, recovered_at: confirmRecoveryRecoveredAt }
        : { started_at: inc.started_at, recovered_at: inc.recovered_at },
    );
    if (confirmOutageStartedAt !== null) {
      allIncidents.push({ started_at: confirmOutageStartedAt, recovered_at: null });
    }

    const stmts: D1PreparedStatement[] = [];
    for (let h = startHour; h <= hourStart; h += HOUR_MS) {
      const hEnd = h + HOUR_MS;
      const dur = classifyObservedIntervals(allChecks, allIncidents, h, hEnd);
      let total = 0;
      let ok = 0;
      let failed = 0;
      let sumResp = 0;
      for (const c of allChecks) {
        if (c.checked_at >= h && c.checked_at < hEnd) {
          total++;
          if (c.ok === 1) ok++;
          else failed++;
          sumResp += c.response_time_ms ?? 0;
        }
      }
      stmts.push(
        db
          .prepare(
            `INSERT INTO hourly_stats
             (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1
             WHERE EXISTS (${lockGuardSubquery})
             ON CONFLICT(hour_start) DO UPDATE SET
               total_checks = excluded.total_checks,
               ok_checks = excluded.ok_checks,
               failed_checks = excluded.failed_checks,
               sum_response_ms = excluded.sum_response_ms,
               available_ms = excluded.available_ms,
               unavailable_ms = excluded.unavailable_ms,
               engine_version = excluded.engine_version,
               revision = hourly_stats.revision + 1`,
          )
          .bind(
            h,
            total,
            ok,
            failed,
            sumResp,
            dur.availableMs,
            dur.unavailableMs,
            UPTIME_ENGINE_VERSION,
            lockOwner,
            commitNow,
          ),
      );
    }
    return stmts;
  }

  // Incremental path: uses the exact same classifyObservedIntervals function
  const pairChecks: CheckRecord[] =
    prevCheckAt !== null
      ? [
          { checked_at: prevCheckAt, ok: prevOk ?? 1 },
          { checked_at: checkAt, ok: okInt },
        ]
      : [{ checked_at: checkAt, ok: okInt }];
  const pairIncidents: IncidentInterval[] =
    isCurrentlyDown && prevCheckAt !== null
      ? [{ started_at: prevCheckAt, recovered_at: null }]
      : [];

  const curDur = classifyObservedIntervals(pairChecks, pairIncidents, hourStart, hourStart + HOUR_MS);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO hourly_stats
         (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision)
         SELECT ?, 1, ?, ?, ?, ?, ?, ?, 1
         WHERE EXISTS (${lockGuardSubquery})
         ON CONFLICT(hour_start) DO UPDATE SET
           total_checks = total_checks + 1,
           ok_checks = ok_checks + excluded.ok_checks,
           failed_checks = failed_checks + excluded.failed_checks,
           sum_response_ms = sum_response_ms + excluded.sum_response_ms,
           available_ms = available_ms + excluded.available_ms,
           unavailable_ms = unavailable_ms + excluded.unavailable_ms,
           engine_version = CASE
             WHEN hourly_stats.engine_version < excluded.engine_version THEN hourly_stats.engine_version
             ELSE excluded.engine_version
           END,
           revision = hourly_stats.revision + 1`,
      )
      .bind(
        hourStart,
        okInt,
        failInt,
        responseTimeMs,
        curDur.availableMs,
        curDur.unavailableMs,
        UPTIME_ENGINE_VERSION,
        lockOwner,
        commitNow,
      ),
  ];

  if (prevCheckAt !== null) {
    const prevHourStart = Math.floor(prevCheckAt / HOUR_MS) * HOUR_MS;
    if (prevHourStart < hourStart) {
      const prevDur = classifyObservedIntervals(
        pairChecks,
        pairIncidents,
        prevHourStart,
        prevHourStart + HOUR_MS,
      );
      if (prevDur.availableMs > 0 || prevDur.unavailableMs > 0) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO hourly_stats
               (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version, revision)
               SELECT ?, 0, 0, 0, 0, ?, ?, ?, 1
               WHERE EXISTS (${lockGuardSubquery})
               ON CONFLICT(hour_start) DO UPDATE SET
                 available_ms = available_ms + excluded.available_ms,
                 unavailable_ms = unavailable_ms + excluded.unavailable_ms,
                 engine_version = CASE
                   WHEN hourly_stats.engine_version < excluded.engine_version THEN hourly_stats.engine_version
                   ELSE excluded.engine_version
                 END,
                 revision = hourly_stats.revision + 1`,
            )
            .bind(
              prevHourStart,
              prevDur.availableMs,
              prevDur.unavailableMs,
              UPTIME_ENGINE_VERSION,
              lockOwner,
              commitNow,
            ),
        );
      }
    }
  }

  return stmts;
}

export async function recomputeHourlyStatsBatch(
  db: D1Database,
  nowOrFn: number | (() => number),
  batchSizeHours = 12,
  beforeWriteHook?: () => Promise<void>,
): Promise<BackfillResult> {
  const getNow = typeof nowOrFn === 'function' ? nowOrFn : () => nowOrFn;
  const startNow = getNow();
  const lockOwner = crypto.randomUUID();

  await db.prepare("INSERT OR IGNORE INTO monitor_state (id, status) VALUES (1, 'unknown')").run();

  const lockRes = await db
    .prepare(
      `UPDATE monitor_state
       SET backfill_lock_owner = ?, backfill_lock_until = ${DATABASE_NOW_MS} + ?
       WHERE id = 1 AND (backfill_lock_until IS NULL OR backfill_lock_until <= ${DATABASE_NOW_MS})`,
    )
    .bind(lockOwner, BACKFILL_LOCK_TTL_MS)
    .run();

  if ((lockRes.meta.changes ?? 0) !== 1) {
    return {
      processedHours: 0,
      staleRejectedHours: 0,
      completed: false,
      skippedDueToLock: true,
    };
  }

  try {
    const { results: pendingHours } = await db
      .prepare(
        `SELECT hour_start, revision FROM hourly_stats INDEXED BY idx_hourly_stats_engine_version
         WHERE engine_version < ?
         ORDER BY engine_version ASC, hour_start ASC
         LIMIT ?`,
      )
      .bind(UPTIME_ENGINE_VERSION, batchSizeHours)
      .all<{ hour_start: number; revision: number }>();

    if (pendingHours.length === 0) {
      await db
        .prepare(
          `UPDATE monitor_state
           SET uptime_engine_version = ?, backfill_completed_at = COALESCE(backfill_completed_at, ?)
           WHERE id = 1 AND backfill_lock_owner = ? AND backfill_lock_until > ${DATABASE_NOW_MS}`,
        )
        .bind(UPTIME_ENGINE_VERSION, startNow, lockOwner)
        .run();
      return {
        processedHours: 0,
        staleRejectedHours: 0,
        completed: true,
        skippedDueToLock: false,
      };
    }

    const minHour = Math.min(...pendingHours.map(h => h.hour_start));
    const maxHour = Math.max(...pendingHours.map(h => h.hour_start)) + HOUR_MS;

    const [checksRes, incidentsRes] = await Promise.all([
      db
        .prepare(
          `SELECT checked_at, ok, response_time_ms FROM checks
           WHERE checked_at >= ? AND checked_at < ?
           ORDER BY checked_at ASC`,
        )
        .bind(minHour - MISSED_CHECK_GAP_MS, maxHour + MISSED_CHECK_GAP_MS)
        .all<CheckRecord>(),
      db
        .prepare(
          `SELECT started_at, recovered_at FROM incidents
           WHERE started_at < ? AND (recovered_at IS NULL OR recovered_at > ?)`,
        )
        .bind(maxHour, minHour)
        .all<IncidentInterval>(),
    ]);

    if (beforeWriteHook) {
      await beforeWriteHook();
    }

    const checks = checksRes.results;
    const incidents = incidentsRes.results;
    const updateStmts: D1PreparedStatement[] = [];

    for (const { hour_start: h, revision } of pendingHours) {
      const hEnd = h + HOUR_MS;
      const dur = classifyObservedIntervals(checks, incidents, h, hEnd);

      let total = 0;
      let ok = 0;
      let failed = 0;
      let sumResp = 0;
      let maxCheckedAt = -1;
      for (const c of checks) {
        if (c.checked_at >= h && c.checked_at < hEnd) {
          total++;
          if (c.ok === 1) ok++;
          else failed++;
          sumResp += c.response_time_ms ?? 0;
          if (c.checked_at > maxCheckedAt) maxCheckedAt = c.checked_at;
        }
      }

      // F26: Reject stale aggregate write if revision changed or newer check arrived in [h, hEnd)
      updateStmts.push(
        db
          .prepare(
            `UPDATE hourly_stats
             SET total_checks = ?,
                 ok_checks = ?,
                 failed_checks = ?,
                 sum_response_ms = ?,
                 available_ms = ?,
                 unavailable_ms = ?,
                 engine_version = ?,
                 revision = revision + 1
             WHERE hour_start = ?
               AND revision = ?
               AND EXISTS (SELECT 1 FROM monitor_state WHERE id = 1 AND backfill_lock_owner = ? AND backfill_lock_until > ${DATABASE_NOW_MS})
               AND NOT EXISTS (
                 SELECT 1 FROM checks
                 WHERE checked_at >= ? AND checked_at < ? AND checked_at > ?
               )`,
          )
          .bind(
            total,
            ok,
            failed,
            sumResp,
            dur.availableMs,
            dur.unavailableMs,
            UPTIME_ENGINE_VERSION,
            h,
            revision,
            lockOwner,
            h,
            hEnd,
            maxCheckedAt,
          ),
      );
    }

    const results = await db.batch(updateStmts);
    let processedHours = 0;
    let staleRejectedHours = 0;
    for (const r of results) {
      if ((r.meta.changes ?? 0) === 1) processedHours++;
      else staleRejectedHours++;
    }

    const remaining = await db
      .prepare('SELECT EXISTS(SELECT 1 FROM hourly_stats WHERE engine_version < ?) AS pending')
      .bind(UPTIME_ENGINE_VERSION)
      .first<{ pending: number }>();

    const completed = Number(remaining?.pending ?? 0) === 0;
    if (completed) {
      const doneNow = getNow();
      await db
        .prepare(
          `UPDATE monitor_state
           SET uptime_engine_version = ?, backfill_completed_at = ?
           WHERE id = 1 AND backfill_lock_owner = ? AND backfill_lock_until > ${DATABASE_NOW_MS}`,
        )
        .bind(UPTIME_ENGINE_VERSION, doneNow, lockOwner)
        .run();
    }

    return {
      processedHours,
      staleRejectedHours,
      completed,
      skippedDueToLock: false,
    };
  } finally {
    await db
      .prepare(
        `UPDATE monitor_state SET backfill_lock_owner = NULL, backfill_lock_until = NULL
         WHERE id = 1 AND backfill_lock_owner = ? AND backfill_lock_until > ${DATABASE_NOW_MS}`,
      )
      .bind(lockOwner)
      .run();
  }
}

export async function isBackfillPending(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare('SELECT EXISTS(SELECT 1 FROM hourly_stats WHERE engine_version < ?) AS pending')
    .bind(UPTIME_ENGINE_VERSION)
    .first<{ pending: number }>();
  return Number(row?.pending ?? 0) > 0;
}

async function computeBoundaryChecksDurations(
  db: D1Database,
  rangeStart: number,
  rangeEnd: number,
  incidents: IncidentInterval[],
): Promise<{ availableMs: number; unavailableMs: number; count: number }> {
  if (rangeEnd <= rangeStart) {
    return { availableMs: 0, unavailableMs: 0, count: 0 };
  }

  // Read neighboring checks outside [rangeStart, rangeEnd) only for interval classification,
  // while counting strictly within half-open [rangeStart, rangeEnd) (F28).
  const { results } = await db
    .prepare(
      `SELECT checked_at, ok FROM checks
       WHERE checked_at >= ? AND checked_at < ?
       ORDER BY checked_at ASC`,
    )
    .bind(rangeStart - MISSED_CHECK_GAP_MS, rangeEnd + MISSED_CHECK_GAP_MS)
    .all<CheckRecord>();

  const dur = classifyObservedIntervals(results, incidents, rangeStart, rangeEnd);
  let count = 0;
  for (const c of results) {
    if (c.checked_at >= rangeStart && c.checked_at < rangeEnd) {
      count++;
    }
  }

  return { availableMs: dur.availableMs, unavailableMs: dur.unavailableMs, count };
}

export async function calculateUptimeFromEngine(
  db: D1Database,
  label: string,
  windowMs: number,
  now: number,
  firstCheckAt: number | null,
  forceRawOnly = false,
): Promise<UptimeWindowResult> {
  if (firstCheckAt === null) {
    return {
      label,
      uptimePct: null,
      availableMs: 0,
      unavailableMs: 0,
      unknownMs: 0,
      totalChecks: 0,
      expectedChecks: 0,
      completenessPct: 0,
      confirmedDowntimeMs: 0,
      actualStartAt: null,
      isShortHistory: true,
    };
  }

  const windowStart = now - windowMs;
  const isShortHistory = firstCheckAt > windowStart;
  const obsStart = Math.max(windowStart, firstCheckAt);
  const obsSpanMs = Math.max(0, now - obsStart);

  const { results: overlappingIncidents } = await db
    .prepare(
      `SELECT started_at, recovered_at FROM incidents
       WHERE started_at < ? AND (recovered_at IS NULL OR recovered_at > ?)`,
    )
    .bind(now, obsStart)
    .all<IncidentInterval>();

  const firstFullHour = Math.ceil(obsStart / HOUR_MS) * HOUR_MS;
  const lastFullHour = Math.floor(now / HOUR_MS) * HOUR_MS;

  let availableMs = 0;
  let unavailableMs = 0;
  let totalChecks = 0;

  if (forceRawOnly || firstFullHour >= lastFullHour) {
    const res = await computeBoundaryChecksDurations(db, obsStart, now, overlappingIncidents);
    availableMs = res.availableMs;
    unavailableMs = res.unavailableMs;
    totalChecks = res.count;
  } else {
    const [leftRes, midRow, rightRes] = await Promise.all([
      computeBoundaryChecksDurations(db, obsStart, firstFullHour, overlappingIncidents),
      db
        .prepare(
          `SELECT
             COALESCE(SUM(total_checks), 0) AS total_checks,
             COALESCE(SUM(available_ms), 0) AS avail_ms,
             COALESCE(SUM(unavailable_ms), 0) AS unavail_ms
           FROM hourly_stats
           WHERE hour_start >= ? AND hour_start < ? AND engine_version = ?`,
        )
        .bind(firstFullHour, lastFullHour, UPTIME_ENGINE_VERSION)
        .first<{ total_checks: number; avail_ms: number; unavail_ms: number }>(),
      computeBoundaryChecksDurations(db, lastFullHour, now, overlappingIncidents),
    ]);

    availableMs = leftRes.availableMs + Number(midRow?.avail_ms ?? 0) + rightRes.availableMs;
    unavailableMs = leftRes.unavailableMs + Number(midRow?.unavail_ms ?? 0) + rightRes.unavailableMs;
    totalChecks = leftRes.count + Number(midRow?.total_checks ?? 0) + rightRes.count;
  }

  const unknownMs = Math.max(0, obsSpanMs - availableMs - unavailableMs);
  const knownMs = availableMs + unavailableMs;
  const expectedChecks =
    obsSpanMs < MINUTE_MS ? Math.max(1, totalChecks) : Math.max(totalChecks, Math.round(obsSpanMs / MINUTE_MS));

  if (knownMs === 0) {
    return {
      label,
      uptimePct: null,
      availableMs: 0,
      unavailableMs: 0,
      unknownMs,
      totalChecks,
      expectedChecks,
      completenessPct: 0,
      confirmedDowntimeMs: 0,
      actualStartAt: obsStart,
      isShortHistory,
    };
  }

  const uptimePct = Math.min(100, (availableMs / knownMs) * 100);
  const completenessPct = obsSpanMs > 0 ? Math.min(100, (knownMs / obsSpanMs) * 100) : 0;

  return {
    label,
    uptimePct,
    availableMs,
    unavailableMs,
    unknownMs,
    totalChecks,
    expectedChecks,
    completenessPct,
    confirmedDowntimeMs: unavailableMs,
    actualStartAt: obsStart,
    isShortHistory,
  };
}

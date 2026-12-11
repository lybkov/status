export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const MISSED_CHECK_GAP_MS = 90_000;
export const UPTIME_ENGINE_VERSION = 1;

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
 * into available, unavailable, and unknown milliseconds within [rangeStart, rangeEnd].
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

export async function recomputeHourlyStatsBatch(
  db: D1Database,
  now: number,
  batchSizeHours = 24,
): Promise<{ processedHours: number; completed: boolean }> {
  const { results: pendingHours } = await db
    .prepare(
      `SELECT hour_start FROM hourly_stats
       WHERE engine_version < ?
       ORDER BY hour_start ASC
       LIMIT ?`,
    )
    .bind(UPTIME_ENGINE_VERSION, batchSizeHours)
    .all<{ hour_start: number }>();

  if (pendingHours.length === 0) {
    await db
      .prepare(
        `UPDATE monitor_state
         SET uptime_engine_version = ?, backfill_completed_at = COALESCE(backfill_completed_at, ?)
         WHERE id = 1`,
      )
      .bind(UPTIME_ENGINE_VERSION, now)
      .run();
    return { processedHours: 0, completed: true };
  }

  const minHour = pendingHours[0]!.hour_start;
  const maxHour = pendingHours[pendingHours.length - 1]!.hour_start + HOUR_MS;

  const [checksRes, incidentsRes] = await Promise.all([
    db
      .prepare(
        `SELECT checked_at, ok, response_time_ms FROM checks
         WHERE checked_at >= ? AND checked_at <= ?
         ORDER BY checked_at ASC`,
      )
      .bind(minHour - MISSED_CHECK_GAP_MS, maxHour + MISSED_CHECK_GAP_MS)
      .all<CheckRecord>(),
    db
      .prepare(
        `SELECT started_at, recovered_at FROM incidents
         WHERE started_at <= ? AND (recovered_at IS NULL OR recovered_at >= ?)`,
      )
      .bind(maxHour, minHour)
      .all<IncidentInterval>(),
  ]);

  const checks = checksRes.results;
  const incidents = incidentsRes.results;
  const updateStmts: D1PreparedStatement[] = [];

  for (const { hour_start: h } of pendingHours) {
    const hEnd = h + HOUR_MS;
    const dur = classifyObservedIntervals(checks, incidents, h, hEnd);

    let total = 0;
    let ok = 0;
    let failed = 0;
    let sumResp = 0;
    for (const c of checks) {
      if (c.checked_at >= h && c.checked_at < hEnd) {
        total++;
        if (c.ok === 1) ok++;
        else failed++;
        sumResp += c.response_time_ms ?? 0;
      }
    }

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
               engine_version = ?
           WHERE hour_start = ?`,
        )
        .bind(total, ok, failed, sumResp, dur.availableMs, dur.unavailableMs, UPTIME_ENGINE_VERSION, h),
    );
  }

  await db.batch(updateStmts);

  const remaining = await db
    .prepare('SELECT COUNT(*) AS cnt FROM hourly_stats WHERE engine_version < ?')
    .bind(UPTIME_ENGINE_VERSION)
    .first<{ cnt: number }>();

  const completed = Number(remaining?.cnt ?? 0) === 0;
  if (completed) {
    await db
      .prepare(
        `UPDATE monitor_state
         SET uptime_engine_version = ?, backfill_completed_at = ?
         WHERE id = 1`,
      )
      .bind(UPTIME_ENGINE_VERSION, now)
      .run();
  }

  return { processedHours: pendingHours.length, completed };
}

export async function isBackfillPending(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare('SELECT COUNT(*) AS cnt FROM hourly_stats WHERE engine_version < ?')
    .bind(UPTIME_ENGINE_VERSION)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0) > 0;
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

  const { results } = await db
    .prepare(
      `SELECT checked_at, ok FROM checks
       WHERE checked_at >= ? AND checked_at <= ?
       ORDER BY checked_at ASC`,
    )
    .bind(rangeStart - MISSED_CHECK_GAP_MS, rangeEnd + MISSED_CHECK_GAP_MS)
    .all<CheckRecord>();

  const dur = classifyObservedIntervals(results, incidents, rangeStart, rangeEnd);
  let count = 0;
  for (const c of results) {
    if (c.checked_at >= rangeStart && c.checked_at <= rangeEnd) {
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
       WHERE started_at <= ? AND (recovered_at IS NULL OR recovered_at >= ?)`,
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

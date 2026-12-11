import { performHealthCheck, type FetchLike } from './checker';
import { buildOutageMessage, buildRecoveryMessage } from './notifications';
import type { CheckResult, Env, MonitorState, MonitorStatus } from './types';
import {
  classifyObservedIntervals,
  DAY_MS,
  HOUR_MS,
  MISSED_CHECK_GAP_MS,
  UPTIME_ENGINE_VERSION,
  type CheckRecord,
  type IncidentInterval,
} from './uptime';

const LOCK_TTL_MS = 55_000;
const CLEANUP_INTERVAL_MS = 6 * HOUR_MS;

export interface StateTransition {
  nextStatus: MonitorStatus;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  pendingFailureStartedAt: number | null;
  pendingFailureReason: string | null;
  pendingRecoveryStartedAt: number | null;
  lastUpSince: number | null;
  confirmOutage: { startedAt: number; confirmedAt: number; reason: string } | null;
  confirmRecovery: { recoveredAt: number } | null;
}

export function computeNextState(
  prev: MonitorState,
  check: CheckResult,
  failureThreshold = 3,
  recoveryThreshold = 2,
): StateTransition {
  const hasMissedGap =
    prev.last_check_at !== null && check.checkedAt - prev.last_check_at > MISSED_CHECK_GAP_MS;

  // F07: Do not combine failure/success streaks across missed checks,
  // and do not resolve an already confirmed 'down' incident due to a gap.
  let effectiveStatus: MonitorStatus = prev.status;
  let effectiveFailures = prev.consecutive_failures;
  let effectiveSuccesses = prev.consecutive_successes;
  let effectivePendingFailStart = prev.pending_failure_started_at;
  let effectivePendingFailReason = prev.pending_failure_reason;
  let effectivePendingRecStart = prev.pending_recovery_started_at;

  if (hasMissedGap) {
    if (prev.status === 'pending_down') {
      effectiveStatus = 'up';
      effectiveFailures = 0;
      effectiveSuccesses = 0;
      effectivePendingFailStart = null;
      effectivePendingFailReason = null;
    } else if (prev.status === 'pending_up') {
      effectiveStatus = 'down';
      effectiveSuccesses = 0;
      effectiveFailures = 0;
      effectivePendingRecStart = null;
    }
  }

  let nextStatus: MonitorStatus = effectiveStatus;
  let consecutiveFailures = effectiveFailures;
  let consecutiveSuccesses = effectiveSuccesses;
  let pendingFailureStartedAt = effectivePendingFailStart;
  let pendingFailureReason = effectivePendingFailReason;
  let pendingRecoveryStartedAt = effectivePendingRecStart;
  let lastUpSince = prev.last_up_since;
  let confirmOutage: StateTransition['confirmOutage'] = null;
  let confirmRecovery: StateTransition['confirmRecovery'] = null;

  if (effectiveStatus === 'unknown' || effectiveStatus === 'up') {
    if (check.ok) {
      nextStatus = 'up';
      consecutiveFailures = 0;
      consecutiveSuccesses = effectiveSuccesses + 1;
      pendingFailureStartedAt = null;
      pendingFailureReason = null;
      lastUpSince = prev.last_up_since ?? check.checkedAt;
    } else {
      consecutiveFailures = 1;
      consecutiveSuccesses = 0;
      pendingFailureStartedAt = check.checkedAt;
      pendingFailureReason = check.errorReason ?? 'неизвестная ошибка';
      if (failureThreshold <= 1) {
        nextStatus = 'down';
        confirmOutage = {
          startedAt: check.checkedAt,
          confirmedAt: check.checkedAt,
          reason: pendingFailureReason,
        };
      } else {
        nextStatus = 'pending_down';
      }
    }
  } else if (effectiveStatus === 'pending_down') {
    if (check.ok) {
      nextStatus = 'up';
      consecutiveFailures = 0;
      consecutiveSuccesses = 1;
      pendingFailureStartedAt = null;
      pendingFailureReason = null;
      lastUpSince = prev.last_up_since ?? check.checkedAt;
    } else {
      consecutiveFailures = effectiveFailures + 1;
      consecutiveSuccesses = 0;
      pendingFailureStartedAt = effectivePendingFailStart ?? check.checkedAt;
      pendingFailureReason = check.errorReason ?? effectivePendingFailReason ?? 'неизвестная ошибка';
      if (consecutiveFailures >= failureThreshold) {
        nextStatus = 'down';
        confirmOutage = {
          startedAt: pendingFailureStartedAt,
          confirmedAt: check.checkedAt,
          reason: pendingFailureReason,
        };
      } else {
        nextStatus = 'pending_down';
      }
    }
  } else if (effectiveStatus === 'down') {
    if (check.ok) {
      consecutiveSuccesses = 1;
      consecutiveFailures = 0;
      pendingRecoveryStartedAt = check.checkedAt;
      if (recoveryThreshold <= 1) {
        nextStatus = 'up';
        lastUpSince = check.checkedAt;
        confirmRecovery = { recoveredAt: check.checkedAt };
        pendingRecoveryStartedAt = null;
      } else {
        nextStatus = 'pending_up';
      }
    } else {
      nextStatus = 'down';
      consecutiveFailures = effectiveFailures + 1;
      consecutiveSuccesses = 0;
    }
  } else if (effectiveStatus === 'pending_up') {
    if (check.ok) {
      consecutiveSuccesses = effectiveSuccesses + 1;
      consecutiveFailures = 0;
      const recoveryStart = effectivePendingRecStart ?? check.checkedAt;
      if (consecutiveSuccesses >= recoveryThreshold) {
        nextStatus = 'up';
        lastUpSince = recoveryStart;
        pendingRecoveryStartedAt = null;
        pendingFailureStartedAt = null;
        pendingFailureReason = null;
        confirmRecovery = { recoveredAt: recoveryStart };
      } else {
        nextStatus = 'pending_up';
        pendingRecoveryStartedAt = recoveryStart;
      }
    } else {
      nextStatus = 'down';
      consecutiveSuccesses = 0;
      consecutiveFailures = 1;
      pendingRecoveryStartedAt = null;
    }
  }

  return {
    nextStatus,
    consecutiveFailures,
    consecutiveSuccesses,
    pendingFailureStartedAt,
    pendingFailureReason,
    pendingRecoveryStartedAt,
    lastUpSince,
    confirmOutage,
    confirmRecovery,
  };
}

export async function cleanupOldRecords(
  db: D1Database,
  now: number,
  retentionDays: number,
): Promise<void> {
  const cutoff = now - retentionDays * DAY_MS;
  const boundaryHour = Math.floor(cutoff / HOUR_MS) * HOUR_MS;
  const updatesCutoff = now - 7 * DAY_MS;

  await db.batch([
    db.prepare('DELETE FROM checks WHERE checked_at < ?').bind(cutoff),
    db.prepare('DELETE FROM hourly_stats WHERE hour_start < ?').bind(boundaryHour),
    db
      .prepare(
        "DELETE FROM incidents WHERE status = 'resolved' AND recovered_at IS NOT NULL AND recovered_at < ?",
      )
      .bind(cutoff),
    db
      .prepare("DELETE FROM notification_queue WHERE status = 'sent' AND created_at < ?")
      .bind(cutoff),
    db.prepare('DELETE FROM notification_deliveries WHERE attempted_at < ?').bind(cutoff),
    db
      .prepare("DELETE FROM telegram_updates WHERE status = 'done' AND received_at < ?")
      .bind(updatesCutoff),
    db.prepare('UPDATE monitor_state SET last_cleanup_at = ? WHERE id = 1').bind(now),
  ]);
}

export async function runMonitoringCycle(
  env: Env,
  nowMs: () => number = Date.now,
  fetchImpl: FetchLike = fetch,
  scheduledTimeMs?: number,
): Promise<{ skipped: boolean; committed: boolean; check?: CheckResult }> {
  const startNow = nowMs();
  const minuteBucket = Math.floor((scheduledTimeMs ?? startNow) / 60_000);
  const lockOwner = crypto.randomUUID();
  const lockUntil = startNow + LOCK_TTL_MS;

  await env.DB.prepare("INSERT OR IGNORE INTO monitor_state (id, status) VALUES (1, 'unknown')").run();

  const lockResult = await env.DB.prepare(
    `UPDATE monitor_state
     SET lock_owner = ?, lock_until = ?
     WHERE id = 1
       AND (lock_until IS NULL OR lock_until < ?)
       AND (last_scheduled_minute IS NULL OR last_scheduled_minute < ?)`,
  )
    .bind(lockOwner, lockUntil, startNow, minuteBucket)
    .run();

  if ((lockResult.meta.changes ?? 0) !== 1) {
    return { skipped: true, committed: false };
  }

  try {
    const state = await env.DB.prepare('SELECT * FROM monitor_state WHERE id = 1').first<MonitorState>();
    if (!state || state.lock_owner !== lockOwner) {
      return { skipped: true, committed: false };
    }

    const timeoutMs = Number(env.CHECK_TIMEOUT_MS || 10_000);
    const failureThreshold = Number(env.FAILURE_THRESHOLD || 3);
    const recoveryThreshold = Number(env.RECOVERY_THRESHOLD || 2);
    const retentionDays = Number(env.RETENTION_DAYS || 365);
    const timeZone = env.TIMEZONE || 'Asia/Yekaterinburg';

    const check = await performHealthCheck(env.MONITOR_URL, timeoutMs, fetchImpl, nowMs);
    const commitNow = nowMs();
    const transition = computeNextState(state, check, failureThreshold, recoveryThreshold);

    const hourStart = Math.floor(check.checkedAt / HOUR_MS) * HOUR_MS;
    const okInt = check.ok ? 1 : 0;
    const failInt = check.ok ? 0 : 1;
    const firstCheckAt = state.first_check_at ?? check.checkedAt;

    const lockGuardSubquery =
      'SELECT 1 FROM monitor_state WHERE id = 1 AND lock_owner = ? AND lock_until >= ?';

    const batchStatements: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO checks (checked_at, ok, status_code, response_time_ms, error_reason)
         SELECT ?, ?, ?, ?, ?
         WHERE EXISTS (${lockGuardSubquery})`,
      ).bind(
        check.checkedAt,
        okInt,
        check.statusCode,
        check.responseTimeMs,
        check.errorReason,
        lockOwner,
        commitNow,
      ),
    ];

    // F21 & F23: Recompute affected hours atomically on outage/recovery confirmation,
    // or apply exact consecutive interval duration (0 ms on first check or after missed gap).
    if (transition.confirmOutage || (transition.confirmRecovery && state.current_incident_id !== null)) {
      let affectedStart = check.checkedAt;
      let newIncidentForCalc: IncidentInterval | null = null;
      let resolvedIncidentId: number | null = null;
      let resolvedRecoveredAt: number | null = null;

      if (transition.confirmOutage) {
        affectedStart = transition.confirmOutage.startedAt;
        newIncidentForCalc = { started_at: affectedStart, recovered_at: null };
      } else if (transition.confirmRecovery && state.current_incident_id !== null) {
        affectedStart = transition.confirmRecovery.recoveredAt;
        resolvedIncidentId = state.current_incident_id;
        resolvedRecoveredAt = transition.confirmRecovery.recoveredAt;
      }

      const startHour = Math.floor(affectedStart / HOUR_MS) * HOUR_MS;
      const [checksRes, incidentsRes] = await Promise.all([
        env.DB.prepare(
          `SELECT checked_at, ok, response_time_ms FROM checks
           WHERE checked_at >= ? AND checked_at <= ?
           ORDER BY checked_at ASC`,
        )
          .bind(startHour - MISSED_CHECK_GAP_MS, check.checkedAt)
          .all<CheckRecord>(),
        env.DB.prepare(
          `SELECT id, started_at, recovered_at FROM incidents
           WHERE started_at <= ? AND (recovered_at IS NULL OR recovered_at >= ?)`,
        )
          .bind(check.checkedAt, startHour)
          .all<{ id: number; started_at: number; recovered_at: number | null }>(),
      ]);

      const allChecks: CheckRecord[] = [
        ...checksRes.results,
        { checked_at: check.checkedAt, ok: okInt, response_time_ms: check.responseTimeMs },
      ];
      const allIncidents: IncidentInterval[] = incidentsRes.results.map((inc) =>
        resolvedIncidentId !== null && inc.id === resolvedIncidentId
          ? { started_at: inc.started_at, recovered_at: resolvedRecoveredAt }
          : { started_at: inc.started_at, recovered_at: inc.recovered_at },
      );
      if (newIncidentForCalc) {
        allIncidents.push(newIncidentForCalc);
      }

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
        batchStatements.push(
          env.DB.prepare(
            `INSERT INTO hourly_stats
             (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (${lockGuardSubquery})
             ON CONFLICT(hour_start) DO UPDATE SET
               total_checks = excluded.total_checks,
               ok_checks = excluded.ok_checks,
               failed_checks = excluded.failed_checks,
               sum_response_ms = excluded.sum_response_ms,
               available_ms = excluded.available_ms,
               unavailable_ms = excluded.unavailable_ms,
               engine_version = excluded.engine_version`,
          ).bind(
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
    } else {
      const hasConsecutivePrev =
        state.last_check_at !== null && check.checkedAt - state.last_check_at <= MISSED_CHECK_GAP_MS;
      const intervalMs = hasConsecutivePrev
        ? Math.max(0, check.checkedAt - state.last_check_at!)
        : 0;
      const prevHourStart =
        hasConsecutivePrev && state.last_check_at !== null
          ? Math.floor(state.last_check_at / HOUR_MS) * HOUR_MS
          : hourStart;
      const crossesHour = hasConsecutivePrev && prevHourStart < hourStart;
      const part1Ms = crossesHour && state.last_check_at !== null ? hourStart - state.last_check_at : 0;
      const part2Ms = crossesHour ? check.checkedAt - hourStart : intervalMs;

      const isCurrentlyDown = state.status === 'down' || state.status === 'pending_up';
      const availPart2 = isCurrentlyDown ? 0 : part2Ms;
      const unavailPart2 = isCurrentlyDown ? part2Ms : 0;

      batchStatements.push(
        env.DB.prepare(
          `INSERT INTO hourly_stats
           (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version)
           SELECT ?, 1, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (${lockGuardSubquery})
           ON CONFLICT(hour_start) DO UPDATE SET
             total_checks = total_checks + 1,
             ok_checks = ok_checks + excluded.ok_checks,
             failed_checks = failed_checks + excluded.failed_checks,
             sum_response_ms = sum_response_ms + excluded.sum_response_ms,
             available_ms = available_ms + excluded.available_ms,
             unavailable_ms = unavailable_ms + excluded.unavailable_ms,
             engine_version = excluded.engine_version`,
        ).bind(
          hourStart,
          okInt,
          failInt,
          check.responseTimeMs,
          availPart2,
          unavailPart2,
          UPTIME_ENGINE_VERSION,
          lockOwner,
          commitNow,
        ),
      );

      if (crossesHour && part1Ms > 0) {
        batchStatements.push(
          env.DB.prepare(
            `INSERT INTO hourly_stats
             (hour_start, total_checks, ok_checks, failed_checks, sum_response_ms, available_ms, unavailable_ms, engine_version)
             SELECT ?, 0, 0, 0, 0, ?, ?, ?
             WHERE EXISTS (${lockGuardSubquery})
             ON CONFLICT(hour_start) DO UPDATE SET
               available_ms = available_ms + excluded.available_ms,
               unavailable_ms = unavailable_ms + excluded.unavailable_ms,
               engine_version = excluded.engine_version`,
          ).bind(
            prevHourStart,
            isCurrentlyDown ? 0 : part1Ms,
            isCurrentlyDown ? part1Ms : 0,
            UPTIME_ENGINE_VERSION,
            lockOwner,
            commitNow,
          ),
        );
      }
    }

    let incidentIdExpr: string | number | null = state.current_incident_id;

    if (transition.confirmOutage) {
      const outageMsg = buildOutageMessage(
        env.MONITOR_HOST,
        transition.confirmOutage.startedAt,
        transition.confirmOutage.reason,
        timeZone,
      );

      batchStatements.push(
        env.DB.prepare(
          `INSERT INTO incidents (started_at, confirmed_at, reason, status)
           SELECT ?, ?, ?, 'open'
           WHERE EXISTS (${lockGuardSubquery})`,
        ).bind(
          transition.confirmOutage.startedAt,
          transition.confirmOutage.confirmedAt,
          transition.confirmOutage.reason,
          lockOwner,
          commitNow,
        ),
        env.DB.prepare(
          `INSERT OR IGNORE INTO notification_queue
           (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at)
           SELECT 'outage:' || (SELECT MAX(id) FROM incidents), (SELECT MAX(id) FROM incidents), 'outage', ?, 'pending', 0, 0, 0, ?, ?
           WHERE EXISTS (${lockGuardSubquery})`,
        ).bind(outageMsg, check.checkedAt, check.checkedAt, lockOwner, commitNow),
      );

      incidentIdExpr = 'MAX_OPEN_INCIDENT';
    } else if (transition.confirmRecovery && state.current_incident_id !== null) {
      const openIncident = await env.DB.prepare(
        'SELECT started_at FROM incidents WHERE id = ?',
      )
        .bind(state.current_incident_id)
        .first<{ started_at: number }>();

      const startedAt = openIncident?.started_at ?? check.checkedAt;
      const recoveredAt = transition.confirmRecovery.recoveredAt;
      const durationMs = Math.max(0, recoveredAt - startedAt);
      const recoveryMsg = buildRecoveryMessage(startedAt, recoveredAt, timeZone);

      batchStatements.push(
        env.DB.prepare(
          `UPDATE incidents
           SET recovered_at = ?, duration_ms = ?, status = 'resolved'
           WHERE id = ? AND EXISTS (${lockGuardSubquery})`,
        ).bind(recoveredAt, durationMs, state.current_incident_id, lockOwner, commitNow),
        env.DB.prepare(
          `INSERT OR IGNORE INTO notification_queue
           (idempotency_key, incident_id, event_type, message_html, status, attempts, uncertain_attempts, is_permanent_error, next_retry_at, created_at)
           SELECT ?, ?, 'recovery', ?, 'pending', 0, 0, 0, ?, ?
           WHERE EXISTS (${lockGuardSubquery})`,
        ).bind(
          `recovery:${state.current_incident_id}`,
          state.current_incident_id,
          recoveryMsg,
          check.checkedAt,
          check.checkedAt,
          lockOwner,
          commitNow,
        ),
      );

      incidentIdExpr = null;
    }

    if (incidentIdExpr === 'MAX_OPEN_INCIDENT') {
      batchStatements.push(
        env.DB.prepare(
          `UPDATE monitor_state SET
            status = ?,
            consecutive_failures = ?,
            consecutive_successes = ?,
            pending_failure_started_at = ?,
            pending_failure_reason = ?,
            pending_recovery_started_at = ?,
            current_incident_id = (SELECT MAX(id) FROM incidents WHERE status = 'open'),
            last_up_since = ?,
            last_check_at = ?,
            last_ok = ?,
            last_status_code = ?,
            last_response_time_ms = ?,
            last_error_reason = ?,
            first_check_at = ?,
            last_scheduled_minute = ?,
            lock_owner = NULL,
            lock_until = NULL
           WHERE id = 1 AND lock_owner = ? AND lock_until >= ?`,
        ).bind(
          transition.nextStatus,
          transition.consecutiveFailures,
          transition.consecutiveSuccesses,
          transition.pendingFailureStartedAt,
          transition.pendingFailureReason,
          transition.pendingRecoveryStartedAt,
          transition.lastUpSince,
          check.checkedAt,
          okInt,
          check.statusCode,
          check.responseTimeMs,
          check.errorReason,
          firstCheckAt,
          minuteBucket,
          lockOwner,
          commitNow,
        ),
      );
    } else {
      batchStatements.push(
        env.DB.prepare(
          `UPDATE monitor_state SET
            status = ?,
            consecutive_failures = ?,
            consecutive_successes = ?,
            pending_failure_started_at = ?,
            pending_failure_reason = ?,
            pending_recovery_started_at = ?,
            current_incident_id = ?,
            last_up_since = ?,
            last_check_at = ?,
            last_ok = ?,
            last_status_code = ?,
            last_response_time_ms = ?,
            last_error_reason = ?,
            first_check_at = ?,
            last_scheduled_minute = ?,
            lock_owner = NULL,
            lock_until = NULL
           WHERE id = 1 AND lock_owner = ? AND lock_until >= ?`,
        ).bind(
          transition.nextStatus,
          transition.consecutiveFailures,
          transition.consecutiveSuccesses,
          transition.pendingFailureStartedAt,
          transition.pendingFailureReason,
          transition.pendingRecoveryStartedAt,
          incidentIdExpr,
          transition.lastUpSince,
          check.checkedAt,
          okInt,
          check.statusCode,
          check.responseTimeMs,
          check.errorReason,
          firstCheckAt,
          minuteBucket,
          lockOwner,
          commitNow,
        ),
      );
    }

    const batchResults = await env.DB.batch(batchStatements);
    const stateUpdateResult = batchResults[batchResults.length - 1];
    const committed = (stateUpdateResult?.meta.changes ?? 0) === 1;

    if (committed && (!state.last_cleanup_at || commitNow - state.last_cleanup_at >= CLEANUP_INTERVAL_MS)) {
      await cleanupOldRecords(env.DB, commitNow, retentionDays);
    }

    return { skipped: false, committed, check };
  } finally {
    await env.DB.prepare(
      'UPDATE monitor_state SET lock_owner = NULL, lock_until = NULL WHERE id = 1 AND lock_owner = ?',
    )
      .bind(lockOwner)
      .run();
  }
}

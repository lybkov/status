import { escapeHtml, formatDateTime, formatDuration, formatShortDateTime } from './time';
import type { Env, Incident, MonitorState } from './types';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const STALE_CHECK_MS = 3 * MINUTE_MS;
const MISSED_CHECK_GAP_MS = 90_000;

function formatStatusLabel(state: MonitorState, now: number): string {
  if (!state.last_check_at || state.status === 'unknown') {
    return '⚪️ Нет данных (проверки ещё не выполнялись)';
  }
  const isStale = now - state.last_check_at > STALE_CHECK_MS;
  const staleNote = isStale ? ' (нет актуальных проверок)' : '';

  switch (state.status) {
    case 'up':
      return isStale
        ? '🟡 Нет актуальных проверок'
        : '🟢 Работает штатно';
    case 'pending_down':
      return `🟡 Ожидание подтверждения сбоя (${state.consecutive_failures}/3)${staleNote}`;
    case 'down':
      return `🔴 Сбой (подтверждён)${staleNote}`;
    case 'pending_up':
      return `🟡 Ожидание подтверждения восстановления (${state.consecutive_successes}/2)${staleNote}`;
  }
}

export async function handleStatusCommand(env: Env, now = Date.now()): Promise<string> {
  const timeZone = env.TIMEZONE || 'Asia/Yekaterinburg';
  const state = await env.DB.prepare('SELECT * FROM monitor_state WHERE id = 1').first<MonitorState>();

  if (!state || !state.last_check_at) {
    return [
      '📊 <b>Состояние инфраструктуры</b>',
      '',
      'Статус: ⚪️ Нет актуальных проверок',
      `Адрес: ${escapeHtml(env.MONITOR_HOST)}`,
      'Последний HTTP-код: —',
      'Время ответа: —',
      'Последняя проверка: ещё не выполнялась',
    ].join('\n');
  }

  let openIncident: Incident | null = null;
  if (state.current_incident_id !== null) {
    openIncident = await env.DB.prepare('SELECT * FROM incidents WHERE id = ?')
      .bind(state.current_incident_id)
      .first<Incident>();
  }

  const lines: string[] = [
    '📊 <b>Состояние инфраструктуры</b>',
    '',
    `Статус: ${formatStatusLabel(state, now)}`,
    `Адрес: ${escapeHtml(env.MONITOR_HOST)}`,
    `Последний HTTP-код: ${state.last_status_code !== null ? String(state.last_status_code) : 'нет ответа'}`,
    `Время ответа: ${state.last_response_time_ms !== null ? `${state.last_response_time_ms} мс` : '—'}`,
    `Последняя проверка: ${formatDateTime(state.last_check_at, timeZone)}`,
  ];

  if (state.status === 'up' && state.last_up_since !== null) {
    lines.push(`Без сбоев: ${formatDuration(now - state.last_up_since)}`);
  }

  if (openIncident && openIncident.status === 'open') {
    lines.push(`Текущий сбой длится: ${formatDuration(now - openIncident.started_at)}`);
    lines.push(`Причина сбоя: ${escapeHtml(openIncident.reason)}`);
  } else if (state.last_error_reason) {
    lines.push(`Последняя ошибка: ${escapeHtml(state.last_error_reason)}`);
  }

  return lines.join('\n');
}

export interface UptimeWindowResult {
  label: string;
  uptimePct: number | null;
  totalChecks: number;
  expectedChecks: number;
  completenessPct: number;
  confirmedDowntimeMs: number;
  actualStartAt: number | null;
  isShortHistory: boolean;
}

interface CheckPoint {
  checked_at: number;
  ok: number;
}

interface IncidentRange {
  start: number;
  end: number;
  isOpen: boolean;
}

function isInsideIncident(ts: number, incidents: IncidentRange[]): boolean {
  for (const inc of incidents) {
    if (ts >= inc.start && (inc.isOpen ? ts <= inc.end : ts < inc.end)) {
      return true;
    }
  }
  return false;
}

async function measureChecksRangeDurations(
  db: D1Database,
  rangeStart: number,
  rangeEnd: number,
  incidents: IncidentRange[],
): Promise<{ availableMs: number; unavailableMs: number; count: number }> {
  if (rangeEnd <= rangeStart) {
    const row = await db
      .prepare('SELECT COUNT(*) AS cnt FROM checks WHERE checked_at >= ? AND checked_at <= ?')
      .bind(rangeStart, rangeEnd)
      .first<{ cnt: number }>();
    return { availableMs: 0, unavailableMs: 0, count: Number(row?.cnt ?? 0) };
  }

  const { results } = await db
    .prepare(
      `SELECT checked_at, ok FROM checks
       WHERE checked_at >= ? AND checked_at <= ?
       ORDER BY checked_at ASC`,
    )
    .bind(rangeStart - MISSED_CHECK_GAP_MS, rangeEnd)
    .all<CheckPoint>();

  let count = 0;
  let availableMs = 0;
  let unavailableMs = 0;

  for (let i = 0; i < results.length; i++) {
    const cur = results[i]!;
    if (cur.checked_at >= rangeStart && cur.checked_at <= rangeEnd) {
      count++;
    }

    const next = results[i + 1];
    const hasConsecutiveNext = next !== undefined && next.checked_at - cur.checked_at <= MISSED_CHECK_GAP_MS;
    const rawEnd = hasConsecutiveNext ? next.checked_at : cur.checked_at + MINUTE_MS;

    const segStart = Math.max(rangeStart, cur.checked_at);
    const segEnd = Math.min(rangeEnd, rawEnd);
    if (segEnd <= segStart) continue;

    const dur = segEnd - segStart;
    const isUnavail =
      incidents.length > 0 ? isInsideIncident(cur.checked_at, incidents) : cur.ok === 0;

    if (isUnavail) {
      unavailableMs += dur;
    } else {
      availableMs += dur;
    }
  }

  return { availableMs, unavailableMs, count };
}

export async function calculateUptimeWindow(
  db: D1Database,
  label: string,
  windowMs: number,
  now: number,
  firstCheckAt: number | null,
): Promise<UptimeWindowResult> {
  if (firstCheckAt === null) {
    return {
      label,
      uptimePct: null,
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
    .all<{ started_at: number; recovered_at: number | null }>();

  const incidents: IncidentRange[] = overlappingIncidents.map((inc) => ({
    start: Math.max(obsStart, inc.started_at),
    end: Math.min(now, inc.recovered_at ?? now),
    isOpen: inc.recovered_at === null,
  }));

  const firstFullHour = Math.ceil(obsStart / HOUR_MS) * HOUR_MS;
  const lastFullHour = Math.floor(now / HOUR_MS) * HOUR_MS;

  let availableMs = 0;
  let unavailableMs = 0;
  let totalChecks = 0;

  if (firstFullHour >= lastFullHour) {
    const res = await measureChecksRangeDurations(db, obsStart, now, incidents);
    availableMs = res.availableMs;
    unavailableMs = res.unavailableMs;
    totalChecks = res.count;
  } else {
    const [leftRes, midRow, rightRes] = await Promise.all([
      measureChecksRangeDurations(db, obsStart, firstFullHour, incidents),
      db
        .prepare(
          `SELECT
             COALESCE(SUM(total_checks), 0) AS total_checks,
             COALESCE(SUM(CASE WHEN available_ms + unavailable_ms > 0 THEN available_ms ELSE ok_checks * 60000 END), 0) AS avail_ms,
             COALESCE(SUM(CASE WHEN available_ms + unavailable_ms > 0 THEN unavailable_ms ELSE failed_checks * 60000 END), 0) AS unavail_ms
           FROM hourly_stats
           WHERE hour_start >= ? AND hour_start < ?`,
        )
        .bind(firstFullHour, lastFullHour)
        .first<{ total_checks: number; avail_ms: number; unavail_ms: number }>(),
      measureChecksRangeDurations(db, lastFullHour, now, incidents),
    ]);

    availableMs = leftRes.availableMs + Number(midRow?.avail_ms ?? 0) + rightRes.availableMs;
    unavailableMs = leftRes.unavailableMs + Number(midRow?.unavail_ms ?? 0) + rightRes.unavailableMs;
    totalChecks = leftRes.count + Number(midRow?.total_checks ?? 0) + rightRes.count;
  }

  const expectedFromSpan =
    obsSpanMs < MINUTE_MS ? Math.max(1, totalChecks) : Math.round(obsSpanMs / MINUTE_MS);
  const expectedChecks = Math.max(totalChecks, expectedFromSpan);

  if (totalChecks === 0) {
    return {
      label,
      uptimePct: null,
      totalChecks: 0,
      expectedChecks,
      completenessPct: 0,
      confirmedDowntimeMs: 0,
      actualStartAt: obsStart,
      isShortHistory,
    };
  }

  const knownMs = availableMs + unavailableMs;
  const uptimePct = knownMs > 0 ? Math.min(100, (availableMs / knownMs) * 100) : null;
  const completenessPct =
    obsSpanMs > 0 && knownMs > 0
      ? Math.min(100, (knownMs / obsSpanMs) * 100)
      : Math.min(100, (totalChecks / expectedChecks) * 100);

  return {
    label,
    uptimePct,
    totalChecks,
    expectedChecks,
    completenessPct,
    confirmedDowntimeMs: unavailableMs,
    actualStartAt: obsStart,
    isShortHistory,
  };
}

export async function handleUptimeCommand(env: Env, now = Date.now()): Promise<string> {
  const timeZone = env.TIMEZONE || 'Asia/Yekaterinburg';
  const state = await env.DB.prepare('SELECT first_check_at FROM monitor_state WHERE id = 1').first<{
    first_check_at: number | null;
  }>();
  const firstCheckAt = state?.first_check_at ?? null;

  if (firstCheckAt === null) {
    return [
      '📈 <b>Доступность инфраструктуры</b>',
      '',
      'Нет данных наблюдений. Проверки ещё не выполнялись.',
    ].join('\n');
  }

  const windows = [
    { label: '24 часа', ms: DAY_MS },
    { label: '7 дней', ms: 7 * DAY_MS },
    { label: '30 дней', ms: 30 * DAY_MS },
    { label: '365 дней', ms: 365 * DAY_MS },
  ];

  const lines: string[] = [
    '📈 <b>Доступность инфраструктуры</b>',
    `Адрес: ${escapeHtml(env.MONITOR_HOST)}`,
    '',
  ];

  for (const w of windows) {
    const res = await calculateUptimeWindow(env.DB, w.label, w.ms, now, firstCheckAt);
    const pctText = res.uptimePct !== null ? `${res.uptimePct.toFixed(2)}%` : 'нет данных';
    const completenessText = `${res.totalChecks}/${res.expectedChecks} (${res.completenessPct.toFixed(2)}%)`;
    const downtimeText =
      res.confirmedDowntimeMs > 0 ? `, простой: ${formatDuration(res.confirmedDowntimeMs)}` : '';
    const periodNote =
      res.isShortHistory && res.actualStartAt !== null
        ? `\n   <i>факт. период с ${formatShortDateTime(res.actualStartAt, timeZone)}</i>`
        : '';

    lines.push(
      `• <b>${w.label}</b>: ${pctText}\n   полнота: ${completenessText}${downtimeText}${periodNote}`,
    );
  }

  return lines.join('\n');
}

export async function handleHistoryCommand(env: Env, now = Date.now()): Promise<string> {
  const timeZone = env.TIMEZONE || 'Asia/Yekaterinburg';
  const { results } = await env.DB.prepare(
    `SELECT * FROM incidents
     ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, started_at DESC
     LIMIT 10`,
  ).all<Incident>();

  if (results.length === 0) {
    return [
      '📜 <b>История сбоев</b>',
      '',
      'Подтверждённых сбоев не зафиксировано.',
    ].join('\n');
  }

  const lines: string[] = ['📜 <b>Последние сбои (до 10)</b>', ''];

  results.forEach((inc, index) => {
    const isOpen = inc.status === 'open';
    const icon = isOpen ? '🔴' : '⚪️';
    const startStr = formatDateTime(inc.started_at, timeZone);
    const endStr = inc.recovered_at !== null
      ? formatDateTime(inc.recovered_at, timeZone)
      : 'не завершён (идёт сейчас)';
    const durationMs = inc.duration_ms ?? Math.max(0, now - inc.started_at);

    lines.push(
      `${index + 1}. ${icon} <b>Начало:</b> ${startStr}`,
      `   <b>Восстановление:</b> ${endStr}`,
      `   <b>Длительность:</b> ${formatDuration(durationMs)}`,
      `   <b>Причина:</b> ${escapeHtml(inc.reason)}`,
      '',
    );
  });

  return lines.join('\n').trimEnd();
}

export function handleHelpCommand(env: Env): string {
  return [
    'ℹ️ <b>Status — внешний мониторинг</b>',
    '',
    `Цель: <code>${escapeHtml(env.MONITOR_URL)}</code>`,
    'Интервал проверки: 60 секунд (таймаут 10 сек)',
    'Подтверждение сбоя: 3 ошибки подряд',
    'Подтверждение восстановления: 2 успеха подряд',
    `Часовой пояс: ${escapeHtml(env.TIMEZONE || 'Asia/Yekaterinburg')}`,
    '',
    '<b>Доступные команды:</b>',
    '/status — текущее состояние и последняя проверка',
    '/uptime — доступность за 24ч, 7д, 30д и 365д',
    '/history — последние 10 подтверждённых сбоев',
    '/help — справка по командам и мониторингу',
  ].join('\n');
}

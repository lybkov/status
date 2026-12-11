import { escapeHtml, formatDateTime, formatDuration, formatShortDateTime } from './time';
import type { Env, Incident, MonitorState } from './types';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const STALE_CHECK_MS = 3 * MINUTE_MS;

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

async function countChecksExactRange(
  db: D1Database,
  obsStart: number,
  now: number,
): Promise<number> {
  const firstFullHour = Math.ceil(obsStart / HOUR_MS) * HOUR_MS;
  const lastFullHour = Math.floor(now / HOUR_MS) * HOUR_MS;

  if (firstFullHour >= lastFullHour) {
    const row = await db
      .prepare('SELECT COUNT(*) AS cnt FROM checks WHERE checked_at >= ? AND checked_at <= ?')
      .bind(obsStart, now)
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }

  const [leftRow, midRow, rightRow] = await Promise.all([
    db
      .prepare('SELECT COUNT(*) AS cnt FROM checks WHERE checked_at >= ? AND checked_at < ?')
      .bind(obsStart, firstFullHour)
      .first<{ cnt: number }>(),
    db
      .prepare(
        'SELECT COALESCE(SUM(total_checks), 0) AS cnt FROM hourly_stats WHERE hour_start >= ? AND hour_start < ?',
      )
      .bind(firstFullHour, lastFullHour)
      .first<{ cnt: number }>(),
    db
      .prepare('SELECT COUNT(*) AS cnt FROM checks WHERE checked_at >= ? AND checked_at <= ?')
      .bind(lastFullHour, now)
      .first<{ cnt: number }>(),
  ]);

  return (
    Number(leftRow?.cnt ?? 0) +
    Number(midRow?.cnt ?? 0) +
    Number(rightRow?.cnt ?? 0)
  );
}

interface MergedInterval {
  start: number;
  end: number;
  inclusiveEnd: boolean;
}

function mergeIncidentIntervals(
  incidents: Array<{ started_at: number; recovered_at: number | null }>,
  obsStart: number,
  now: number,
): MergedInterval[] {
  const raw: MergedInterval[] = [];
  for (const inc of incidents) {
    const start = Math.max(obsStart, inc.started_at);
    const isOpen = inc.recovered_at === null;
    const end = Math.min(now, inc.recovered_at ?? now);
    if (end > start || (isOpen && end === start)) {
      raw.push({ start, end, inclusiveEnd: isOpen && end === now });
    }
  }
  raw.sort((a, b) => a.start - b.start);

  const merged: MergedInterval[] = [];
  for (const cur of raw) {
    const prev = merged[merged.length - 1];
    if (prev && cur.start <= prev.end) {
      if (cur.end > prev.end) {
        prev.end = cur.end;
        prev.inclusiveEnd = cur.inclusiveEnd;
      } else if (cur.end === prev.end) {
        prev.inclusiveEnd = prev.inclusiveEnd || cur.inclusiveEnd;
      }
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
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

  const totalChecks = await countChecksExactRange(db, obsStart, now);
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

  const { results: overlappingIncidents } = await db
    .prepare(
      `SELECT started_at, recovered_at FROM incidents
       WHERE started_at <= ? AND (recovered_at IS NULL OR recovered_at >= ?)`,
    )
    .bind(now, obsStart)
    .all<{ started_at: number; recovered_at: number | null }>();

  const intervals = mergeIncidentIntervals(overlappingIncidents, obsStart, now);
  let unavailableChecks = 0;
  for (const iv of intervals) {
    const sql = iv.inclusiveEnd
      ? 'SELECT COUNT(*) AS cnt FROM checks WHERE checked_at >= ? AND checked_at <= ?'
      : 'SELECT COUNT(*) AS cnt FROM checks WHERE checked_at >= ? AND checked_at < ?';
    const row = await db.prepare(sql).bind(iv.start, iv.end).first<{ cnt: number }>();
    unavailableChecks += Number(row?.cnt ?? 0);
  }

  unavailableChecks = Math.min(totalChecks, unavailableChecks);
  const availableChecks = Math.max(0, totalChecks - unavailableChecks);

  const availableMs = availableChecks * MINUTE_MS;
  const unavailableMs = unavailableChecks * MINUTE_MS;
  const knownMs = availableMs + unavailableMs;

  const uptimePct = knownMs > 0 ? Math.min(100, (availableMs / knownMs) * 100) : null;
  const completenessPct = Math.min(100, (totalChecks / expectedChecks) * 100);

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

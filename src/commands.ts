import { escapeHtml, formatDateTime, formatDuration, formatShortDateTime } from './time';
import type { Env, Incident, MonitorState } from './types';
import {
  calculateUptimeFromEngine,
  DAY_MS,
  isBackfillPending,
  MINUTE_MS,
  recomputeHourlyStatsBatch,
  type UptimeWindowResult,
} from './uptime';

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

export type { UptimeWindowResult };

export function calculateUptimeWindow(
  db: D1Database,
  label: string,
  windowMs: number,
  now: number,
  firstCheckAt: number | null,
): Promise<UptimeWindowResult> {
  return calculateUptimeFromEngine(db, label, windowMs, now, firstCheckAt);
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

  if (await isBackfillPending(env.DB)) {
    const res = await recomputeHourlyStatsBatch(env.DB, now, 24);
    if (!res.completed) {
      return [
        '📈 <b>Доступность инфраструктуры</b>',
        '',
        '⏳ Выполняется пересчёт исторических агрегатов Uptime. Повторите запрос через несколько секунд.',
      ].join('\n');
    }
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
    const res = await calculateUptimeFromEngine(env.DB, w.label, w.ms, now, firstCheckAt);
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

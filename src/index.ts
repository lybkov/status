import type { FetchLike } from './checker';
import { runMonitoringCycle, runScheduledCleanupIfDue } from './monitor';
import { processNotificationQueue } from './notifications';
import { handleTelegramWebhook, retryPendingTelegramReplies } from './telegram';
import type { Env } from './types';
import { isBackfillPending, recomputeHourlyStatsBatch } from './uptime';

export interface ScheduledDeps {
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  notifyHook?: () => Promise<unknown>;
  telegramRetryHook?: () => Promise<unknown>;
  recomputeHook?: () => Promise<unknown>;
  cleanupHook?: () => Promise<unknown>;
}

export interface ScheduledReport {
  monitoringOk: boolean;
  errors: string[];
}

export async function runScheduledTasks(
  env: Env,
  scheduledTimeMs: number,
  deps: ScheduledDeps = {},
): Promise<ScheduledReport> {
  const nowMs = deps.nowMs ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const errors: string[] = [];
  let monitoringOk = false;

  // Stage 1: Primary availability monitoring (highest priority, isolated)
  try {
    await runMonitoringCycle(env, nowMs, fetchImpl, scheduledTimeMs);
    monitoringOk = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[scheduled:monitor]', msg);
    errors.push(`monitor: ${msg}`);
  }

  // Stage 2: Notification queue delivery
  try {
    if (deps.notifyHook) {
      await deps.notifyHook();
    } else {
      await processNotificationQueue(env, nowMs, fetchImpl);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[scheduled:notify]', msg);
    errors.push(`notify: ${msg}`);
  }

  // Stage 3: Pending Telegram command replies
  try {
    if (deps.telegramRetryHook) {
      await deps.telegramRetryHook();
    } else {
      await retryPendingTelegramReplies(env, nowMs, fetchImpl);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[scheduled:telegram_retry]', msg);
    errors.push(`telegram_retry: ${msg}`);
  }

  // Stage 4: Bounded historical aggregate backfill
  try {
    if (deps.recomputeHook) {
      await deps.recomputeHook();
    } else if (await isBackfillPending(env.DB)) {
      await recomputeHourlyStatsBatch(env.DB, nowMs(), 12);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[scheduled:backfill]', msg);
    errors.push(`backfill: ${msg}`);
  }

  // Stage 5: Periodic retention cleanup (if due)
  try {
    if (deps.cleanupHook) {
      await deps.cleanupHook();
    } else {
      const retentionDays = Number(env.RETENTION_DAYS || 365);
      await runScheduledCleanupIfDue(env.DB, nowMs(), retentionDays);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[scheduled:cleanup]', msg);
    errors.push(`cleanup: ${msg}`);
  }

  return { monitoringOk, errors };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/telegram/webhook') {
      return handleTelegramWebhook(request, env);
    }
    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledTasks(env, controller.scheduledTime));
  },
};

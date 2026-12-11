import { runMonitoringCycle } from './monitor';
import { processNotificationQueue } from './notifications';
import { handleTelegramWebhook, retryPendingTelegramReplies } from './telegram';
import type { Env } from './types';
import { isBackfillPending, recomputeHourlyStatsBatch } from './uptime';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/telegram/webhook') {
      return handleTelegramWebhook(request, env);
    }
    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await runMonitoringCycle(env, Date.now, fetch, controller.scheduledTime);
        await processNotificationQueue(env, Date.now, fetch);
        await retryPendingTelegramReplies(env, Date.now, fetch);
        if (await isBackfillPending(env.DB)) {
          await recomputeHourlyStatsBatch(env.DB, Date.now(), 24);
        }
      })(),
    );
  },
};

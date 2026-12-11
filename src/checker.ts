import type { CheckResult } from './types';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function performHealthCheck(
  url: string,
  timeoutMs: number,
  fetchImpl: FetchLike = fetch,
  nowMs: () => number = Date.now,
): Promise<CheckResult> {
  const startedAt = nowMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
      },
      cf: {
        cacheTtl: 0,
        cacheEverything: false,
      },
    } as RequestInit);

    const responseTimeMs = Math.max(0, nowMs() - startedAt);

    if (
      (response.type as string) === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      const code = response.status > 0 ? response.status : 302;
      return {
        checkedAt: startedAt,
        ok: false,
        statusCode: code,
        responseTimeMs,
        errorReason: `перенаправление HTTP ${code}`,
      };
    }

    if (response.status !== 200) {
      return {
        checkedAt: startedAt,
        ok: false,
        statusCode: response.status,
        responseTimeMs,
        errorReason: `HTTP ${response.status}`,
      };
    }

    const body = await response.text();
    if (body !== 'OK') {
      return {
        checkedAt: startedAt,
        ok: false,
        statusCode: response.status,
        responseTimeMs,
        errorReason: 'неожиданный ответ сервера',
      };
    }

    return {
      checkedAt: startedAt,
      ok: true,
      statusCode: 200,
      responseTimeMs,
      errorReason: null,
    };
  } catch (err) {
    const responseTimeMs = Math.max(0, nowMs() - startedAt);
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') ||
      controller.signal.aborted;

    return {
      checkedAt: startedAt,
      ok: false,
      statusCode: null,
      responseTimeMs,
      errorReason: isAbort
        ? 'таймаут соединения'
        : `ошибка сети: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

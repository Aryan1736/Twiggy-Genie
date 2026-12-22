import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ProviderFailure } from './provider.ts';

const errorEnvelope = z.object({ error: z.object({ message: z.string().optional(), details: z.array(z.record(z.string(), z.unknown())).optional() }) });

export function geminiError(body: unknown) {
  const error = errorEnvelope.safeParse(body).data?.error;
  const quota = error?.details?.filter(detail => detail['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure') ?? [];
  const exhausted = /\b(?:daily|per day|per_day)\b|PerDay(?:Per|\b)|\b(?:limit|quota)\s*[:=]\s*0\b|billing (?:is )?(?:disabled|required)/i.test(
    `${error?.message ?? ''} ${JSON.stringify(quota)}`
  ) || quota.some(detail => Array.isArray(detail.violations) && detail.violations.some(violation =>
    violation && typeof violation === 'object' && ['0', 0].includes(violation.quotaValue ?? violation.quotaLimitValue)));
  const retry = error?.details?.find(detail => detail['@type'] === 'type.googleapis.com/google.rpc.RetryInfo');
  const seconds = typeof retry?.retryDelay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(retry.retryDelay)?.[1] : undefined;
  return { exhausted, retryMs: seconds === undefined ? 0 : Number(seconds) * 1000 };
}

export function retryAfterMs(header: string | null, now = Date.now()) {
  if (!header?.trim()) return 0;
  if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

export type RequestGate = (signal: AbortSignal, deadline: number) => Promise<boolean>;

// Retry only this Gemini HTTP generation. MCP and SDK turn state live outside this loop.
export function retryGemini(send: typeof fetch, signal: AbortSignal, deadline: number | (() => number),
  onRequest?: () => void, gate?: RequestGate): typeof fetch {
  const expires = typeof deadline === 'number' ? () => deadline : deadline;
  return async (input, init) => {
    const abort = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    let previous: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      abort.throwIfAborted();
      if (performance.now() >= expires()) {
        if (previous) return previous;
        throw new ProviderFailure('PROVIDER_TIMEOUT');
      }
      if (gate && !await gate(abort, expires())) {
        if (previous) return previous;
        throw new ProviderFailure('PROVIDER_TIMEOUT');
      }
      await previous?.body?.cancel().catch(() => undefined);
      abort.throwIfAborted();
      onRequest?.();
      const response = await send(input, { ...init, signal: abort });
      if (attempt >= 2 || (response.status !== 429 && response.status !== 503)) return response;
      const info = geminiError(await response.clone().json().catch(() => undefined));
      if (response.status === 429 && info.exhausted) return response;
      const backoff = 300 * 2 ** attempt + Math.random() * 150;
      const pause = Math.max(backoff, retryAfterMs(response.headers.get('retry-after')), info.retryMs);
      if (performance.now() + pause + 250 >= expires()) return response;
      previous = response;
      await delay(pause, undefined, { signal: abort });
    }
  };
}

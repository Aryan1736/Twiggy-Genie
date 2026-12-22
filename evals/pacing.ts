import { setTimeout as delay } from 'node:timers/promises';
import type { RequestGate } from '../server/genie/gemini-retry.ts';

export const providerSpacingMs = 7500;

export function evaluationPacer(spacing = providerSpacingMs, lastAttemptAt?: string) {
  const elapsed = lastAttemptAt ? Date.now() - Date.parse(lastAttemptAt) : Infinity;
  let lastAttempt = performance.now() - Math.max(0, elapsed);
  let waited = 0;
  const gate: RequestGate = async (signal, deadline) => {
    signal.throwIfAborted();
    let wait = lastAttempt + spacing - performance.now();
    if (wait <= 0) return true;
    if (performance.now() + wait + 250 >= deadline) return false;
    const started = performance.now();
    try {
      while (wait > 0) {
        await delay(Math.ceil(wait), undefined, { signal });
        wait = lastAttempt + spacing - performance.now();
      }
      return true;
    } finally { waited += performance.now() - started; }
  };
  return { gate, markAttempt: () => { lastAttempt = performance.now(); }, waited: () => waited };
}

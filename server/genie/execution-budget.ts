export function executionBudget(ms: number) {
  const controller = new AbortController();
  let end = performance.now() + ms;
  let remaining: number | undefined;
  let closed = false;
  const expire = () => controller.abort(new DOMException('Execution budget expired.', 'TimeoutError'));
  let timer = setTimeout(expire, Math.ceil(ms)).unref();
  return {
    signal: controller.signal,
    deadline: () => remaining === undefined ? end : performance.now() + remaining,
    pause() {
      controller.signal.throwIfAborted();
      if (performance.now() >= end) {
        expire();
        controller.signal.throwIfAborted();
      }
      remaining = end - performance.now();
      clearTimeout(timer);
    },
    resume() {
      if (remaining === undefined || closed) return;
      end = performance.now() + remaining;
      timer = setTimeout(expire, Math.ceil(remaining)).unref();
      remaining = undefined;
    },
    close() { closed = true; clearTimeout(timer); }
  };
}

export type ExecutionBudget = ReturnType<typeof executionBudget>;

export async function pauseForPacing(turn: ExecutionBudget, step: ExecutionBudget, wait: () => Promise<boolean>) {
  turn.pause();
  try {
    step.pause();
    try { return await wait(); }
    finally { step.resume(); }
  } finally { turn.resume(); }
}

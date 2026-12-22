import { groupStreamFrame, type GroupStreamFrame } from '../../../shared/group.ts';
import { ApiClientError, parseApiError } from './client.ts';

export type GroupStreamState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'paused';

export function parseGroupStreamRecord(block: string): GroupStreamFrame | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  let id: string | undefined;
  let event: string | undefined;

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const sep = line.indexOf(':');
    if (sep < 0) continue;
    const field = line.slice(0, sep);
    const value = line.slice(sep + 1).replace(/^ /, '');
    if (field === 'data') dataLines.push(value);
    if (field === 'id') id = value;
    if (field === 'event') event = value;
  }

  if (dataLines.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join('\n'));
  } catch {
    throw new Error('Malformed group SSE data.');
  }
  const result = groupStreamFrame.safeParse(parsed);
  if (!result.success || result.data.id !== id || result.data.event.type !== event) {
    throw new Error('Unexpected group SSE frame.');
  }
  return result.data;
}

export interface GroupStreamManagerOptions {
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  onFrame: (frame: GroupStreamFrame) => void;
  onStateChange: (state: GroupStreamState) => void;
  onAuthExpired: () => void;
  onAccessRevoked: () => void;
}

/**
 * Manages a single SSE connection for the currently open group workspace.
 * Resets retry budget on healthy stream open so normal 2-minute lifetime rollovers
 * reconnect seamlessly without exhausting retries.
 */
export class GroupStreamManager {
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly opts: GroupStreamManagerOptions;
  private activeGroupId: string | null = null;
  private controller: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private generation = 0;
  private lastKey = '';

  constructor(options: GroupStreamManagerOptions) {
    this.opts = options;
    this.maxRetries = options.maxRetries ?? 6;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 10_000;
  }

  connect(groupId: string) {
    if (this.activeGroupId === groupId && this.controller) return;
    this.reset();
    this.activeGroupId = groupId;
    this.opts.onStateChange('connecting');
    void this.open(groupId, this.generation);
  }

  reset() {
    this.generation++;
    this.activeGroupId = null;
    this.lastKey = '';
    this.retries = 0;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.controller?.abort();
    this.controller = null;
    this.opts.onStateChange('idle');
  }

  private async open(groupId: string, gen: number) {
    if (gen !== this.generation || this.activeGroupId !== groupId) return;
    const controller = new AbortController();
    this.controller = controller;

    try {
      const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/events`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });

      if (!response.ok) throw await parseApiError(response);
      const ct = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (ct !== 'text/event-stream' || !response.body) {
        throw new ApiClientError(response.status, 'INVALID_RESPONSE', 'Expected group SSE stream.');
      }

      if (gen !== this.generation) return;
      this.retries = 0;
      this.opts.onStateChange('live');

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let buffer = '';

      try {
        while (!controller.signal.aborted && gen === this.generation) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split(/\r?\n\r?\n/);
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            const frame = parseGroupStreamRecord(part);
            if (!frame || frame.group_id !== groupId) continue;
            const key = `${frame.revision}:${frame.status}:${frame.order_status ?? ''}`;
            if (key === this.lastKey) continue;
            this.lastKey = key;
            this.opts.onFrame(frame);
          }
        }
      } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }

      if (gen !== this.generation || controller.signal.aborted) return;
      // Normal lifetime rollover: reconnect cleanly with fresh retry budget.
      this.scheduleRetry(groupId, gen, 250);
    } catch (err) {
      if (gen !== this.generation || controller.signal.aborted) return;
      if (err instanceof ApiClientError) {
        if (err.status === 401) {
          this.reset();
          this.opts.onAuthExpired();
          return;
        }
        if (err.status === 403 || err.status === 404 || err.status === 400) {
          this.reset();
          this.opts.onAccessRevoked();
          return;
        }
        const hint = err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : undefined;
        this.scheduleRetry(groupId, gen, hint);
        return;
      }
      this.scheduleRetry(groupId, gen);
    }
  }

  private scheduleRetry(groupId: string, gen: number, minDelayMs?: number) {
    if (gen !== this.generation || this.activeGroupId !== groupId) return;
    if (this.retries >= this.maxRetries) {
      this.opts.onStateChange('paused');
      return;
    }
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** this.retries);
    const delay = Math.max(minDelayMs ?? 0, exp);
    this.retries++;
    this.opts.onStateChange('reconnecting');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.open(groupId, gen);
    }, delay);
  }
}

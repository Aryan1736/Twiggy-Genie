import {
  isTerminalOrderStatus,
  orderStreamFrame,
  type OrderDto,
  type OrderStatus,
  type OrderStreamFrame,
} from '../../../shared/orders.ts';
import { ApiClientError, parseApiError } from './client.ts';

export type OrderStreamState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'unavailable';

export const ORDER_STATUS_RANK: Record<OrderStatus, number> = {
  PLACED: 0,
  ACCEPTED: 1,
  PREPARING: 2,
  OUT_FOR_DELIVERY: 3,
  DELIVERED: 4,
  CANCELLED: 4,
};

export function isOrderUpdateNewer(incoming: OrderDto, current: OrderDto | undefined): boolean {
  if (!current) return true;
  if (incoming.id !== current.id) return false;
  // Once an order is in a terminal state, never regress or overwrite it with a different terminal status.
  if (isTerminalOrderStatus(current.status)) {
    return incoming.status === current.status && incoming.events.length > current.events.length;
  }
  if (isTerminalOrderStatus(incoming.status)) return true;
  if (ORDER_STATUS_RANK[incoming.status] > ORDER_STATUS_RANK[current.status]) return true;
  if (incoming.status === current.status && incoming.events.length > current.events.length) return true;
  return false;
}

export function mergeOrderUpdate(current: OrderDto | undefined, incoming: OrderDto): OrderDto {
  if (!current) return incoming;
  return isOrderUpdateNewer(incoming, current) ? incoming : current;
}

export function parseOrderStreamRecord(block: string): OrderStreamFrame | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  let id: string | undefined;
  let event: string | undefined;

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue; // ignore blank lines and heartbeat comments
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const field = line.slice(0, separator);
    const value = line.slice(separator + 1).replace(/^ /, '');
    if (field === 'data') dataLines.push(value);
    if (field === 'id') id = value;
    if (field === 'event') event = value;
  }

  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Received malformed order SSE data from server.');
  }
  const result = orderStreamFrame.safeParse(parsed);
  if (!result.success || result.data.id !== id || result.data.event.type !== event) {
    throw new Error('Received unexpected order SSE frame from server.');
  }
  return result.data;
}

export interface StreamOrderHandlers {
  onOpen?: () => void;
  onFrame: (frame: OrderStreamFrame) => void;
}

export async function streamOrderEvents(
  orderId: string,
  handlers: StreamOrderHandlers,
  signal?: AbortSignal
): Promise<{ endedNormally: boolean; lastOrder?: OrderDto }> {
  const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/events`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'text/event-stream' },
    signal,
  });

  if (!response.ok) {
    throw await parseApiError(response);
  }

  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'text/event-stream') {
    throw new ApiClientError(
      response.status,
      'INVALID_RESPONSE',
      'Expected an SSE event stream for order tracking.'
    );
  }

  if (!response.body) {
    throw new ApiClientError(
      response.status,
      'STREAM_UNAVAILABLE',
      'Response body stream is not available.'
    );
  }

  handlers.onOpen?.();

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let lastOrder: OrderDto | undefined;
  let lastRevision = -1;
  const seenIds = new Set<string>();

  const processBlock = (block: string) => {
    const frame = parseOrderStreamRecord(block);
    if (!frame) return;
    if (frame.order_id !== orderId || frame.event.order.id !== orderId) {
      throw new Error('Received an order SSE frame for a different order.');
    }
    if (seenIds.has(frame.id)) return;
    if (frame.revision < lastRevision) return;
    if (frame.revision === lastRevision && lastOrder && !isOrderUpdateNewer(frame.event.order, lastOrder)) {
      return;
    }
    seenIds.add(frame.id);
    lastRevision = frame.revision;
    lastOrder = frame.event.order;
    handlers.onFrame(frame);
  };

  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      if (buffer.length > 128 * 1024) {
        throw new Error('Incomplete order SSE record exceeds the stream limit.');
      }
      for (const part of parts) {
        processBlock(part);
      }
    }
    return { endedNormally: !signal?.aborted, lastOrder };
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export interface OrderStreamManagerOptions {
  maxActiveStreams?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  onOrder: (order: OrderDto) => void;
  onStateChange: (orderId: string, state: OrderStreamState) => void;
  onAuthExpired: () => void;
}

interface ActiveEntry {
  controller: AbortController | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retries: number;
  state: OrderStreamState;
  lastOrder?: OrderDto;
  stopped: boolean;
  generation: number;
}

/**
 * Coordinates at most one SSE connection per active order within the app instance.
 * Prevents redundant streams when the same order is visible in Chat and Orders,
 * bounds concurrency and reconnect attempts, and cleans up immediately on unmount,
 * account switch, logout, or terminal order status.
 */
export class OrderStreamManager {
  private readonly maxActiveStreams: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly onOrder: (order: OrderDto) => void;
  private readonly onStateChange: (orderId: string, state: OrderStreamState) => void;
  private readonly onAuthExpired: () => void;
  private readonly entries = new Map<string, ActiveEntry>();
  private generation = 0;

  constructor(options: OrderStreamManagerOptions) {
    this.maxActiveStreams = options.maxActiveStreams ?? 3;
    this.maxRetries = options.maxRetries ?? 6;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 10_000;
    this.onOrder = options.onOrder;
    this.onStateChange = options.onStateChange;
    this.onAuthExpired = options.onAuthExpired;
  }

  /**
   * Synchronizes active SSE subscriptions to the desired set of non-terminal displayed orders.
   * Terminal orders are never subscribed, and streams for orders no longer displayed are aborted.
   */
  sync(desiredOrders: OrderDto[]) {
    const activeTargets = desiredOrders
      .filter((order) => !isTerminalOrderStatus(order.status))
      .slice(0, this.maxActiveStreams);
    const wantedIds = new Set(activeTargets.map((o) => o.id));

    for (const [id] of [...this.entries]) {
      if (!wantedIds.has(id)) {
        this.stop(id);
      }
    }

    for (const order of activeTargets) {
      const existing = this.entries.get(order.id);
      if (existing) {
        if (isOrderUpdateNewer(order, existing.lastOrder)) {
          existing.lastOrder = order;
        }
        continue;
      }
      this.start(order);
    }
  }

  /**
   * Records an authoritative terminal or updated order (e.g. from cancellation or manual refresh)
   * so stale frames cannot regress state and terminal streams close immediately.
   */
  notifyOrder(order: OrderDto) {
    const entry = this.entries.get(order.id);
    if (!entry) return;
    if (isOrderUpdateNewer(order, entry.lastOrder)) {
      entry.lastOrder = order;
    }
    if (isTerminalOrderStatus(order.status)) {
      this.stop(order.id);
    }
  }

  /**
   * Forces a reconnect for a specific non-terminal order (e.g. after manual refresh).
   */
  reconnect(order: OrderDto) {
    if (isTerminalOrderStatus(order.status)) {
      this.stop(order.id);
      return;
    }
    this.stop(order.id);
    this.start(order);
  }

  /**
   * Aborts all active streams and clears all timers/state.
   * Call on unmount, logout, session expiry, or account change.
   */
  reset() {
    this.generation++;
    for (const [id] of [...this.entries]) {
      this.stop(id);
    }
  }

  private setState(orderId: string, entry: ActiveEntry, state: OrderStreamState) {
    if (entry.state === state) return;
    entry.state = state;
    this.onStateChange(orderId, state);
  }

  private stop(orderId: string) {
    const entry = this.entries.get(orderId);
    if (!entry) return;
    entry.stopped = true;
    if (entry.retryTimer !== null) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    entry.controller?.abort();
    entry.controller = null;
    this.entries.delete(orderId);
    this.onStateChange(orderId, 'idle');
  }

  private start(order: OrderDto) {
    const entry: ActiveEntry = {
      controller: null,
      retryTimer: null,
      retries: 0,
      state: 'connecting',
      lastOrder: order,
      stopped: false,
      generation: this.generation,
    };
    this.entries.set(order.id, entry);
    this.onStateChange(order.id, 'connecting');
    void this.connect(order.id, entry);
  }

  private async connect(orderId: string, entry: ActiveEntry) {
    if (entry.stopped || entry.generation !== this.generation) return;
    const controller = new AbortController();
    entry.controller = controller;
    let receivedTerminal = false;

    try {
      await streamOrderEvents(
        orderId,
        {
          onOpen: () => {
            if (entry.stopped || entry.generation !== this.generation) return;
            entry.retries = 0;
            this.setState(orderId, entry, 'live');
          },
          onFrame: (frame) => {
            if (entry.stopped || entry.generation !== this.generation) return;
            const incoming = frame.event.order;
            if (!isOrderUpdateNewer(incoming, entry.lastOrder)) {
              if (isTerminalOrderStatus(incoming.status)) {
                receivedTerminal = true;
                this.stop(orderId);
              }
              return;
            }
            entry.lastOrder = incoming;
            this.onOrder(incoming);
            if (isTerminalOrderStatus(incoming.status)) {
              receivedTerminal = true;
              this.stop(orderId);
            }
          },
        },
        controller.signal
      );

      if (entry.stopped || receivedTerminal || entry.generation !== this.generation) return;
      // Server closed stream before terminal state (e.g. lifetime cap); reconnect with snapshot.
      this.scheduleRetry(orderId, entry);
    } catch (error) {
      if (entry.stopped || controller.signal.aborted || entry.generation !== this.generation) return;
      if (error instanceof ApiClientError) {
        if (error.status === 401) {
          this.reset();
          this.onAuthExpired();
          return;
        }
        if (error.status === 404 || error.status === 400 || error.status === 403) {
          this.setState(orderId, entry, 'unavailable');
          return;
        }
        const retryHintMs = error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : undefined;
        this.scheduleRetry(orderId, entry, retryHintMs);
        return;
      }
      this.scheduleRetry(orderId, entry);
    }
  }

  private scheduleRetry(orderId: string, entry: ActiveEntry, minDelayMs?: number) {
    if (entry.stopped || entry.generation !== this.generation) return;
    if (entry.retries >= this.maxRetries) {
      this.setState(orderId, entry, 'unavailable');
      return;
    }
    const exponential = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** entry.retries);
    const delay = Math.max(minDelayMs ?? 0, exponential);
    entry.retries++;
    this.setState(orderId, entry, 'reconnecting');
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      void this.connect(orderId, entry);
    }, delay);
  }
}

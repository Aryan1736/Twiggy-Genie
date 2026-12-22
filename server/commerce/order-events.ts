import type { Request, Response } from 'express';
import { orderId } from '../../shared/checkout.ts';
import { isTerminalOrderStatus, orderStreamFrame, type OrderDto, type OrderStreamFrame } from '../../shared/orders.ts';
import type { createAuth } from '../auth.ts';
import { ApiError } from '../errors.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import type { Clock } from './lifecycle.ts';
import { onOrderChanged, trackOrderWithSchedule } from './orders.ts';

type Auth = ReturnType<typeof createAuth>;

export interface OrderEventsOptions {
  maxPerUser?: number;
  maxGlobal?: number;
  heartbeatIntervalMs?: number;
  streamLifetimeMs?: number;
  maxCheckIntervalMs?: number;
  minCheckIntervalMs?: number;
  maxBufferedBytes?: number;
}

const defaults = {
  maxPerUser: 4,
  maxGlobal: 64,
  heartbeatIntervalMs: 10_000,
  streamLifetimeMs: 120_000,
  maxCheckIntervalMs: 5_000,
  minCheckIntervalMs: 100,
  maxBufferedBytes: 64 * 1024
} as const;

function buildFrame(type: 'snapshot' | 'status', order: OrderDto): OrderStreamFrame {
  const revision = order.events.length;
  return orderStreamFrame.parse({
    id: `${order.id}:${revision}:${order.status}`,
    order_id: order.id,
    revision,
    event: { type, order }
  });
}

function serializeFrame(frame: OrderStreamFrame): string {
  return `id: ${frame.id}\nevent: ${frame.event.type}\ndata: ${JSON.stringify(frame)}\n\n`;
}

export function createOrderEvents(
  db: PrismaClient,
  auth: Auth,
  clock: Clock,
  options: OrderEventsOptions = {}
) {
  const maxPerUser = options.maxPerUser ?? defaults.maxPerUser;
  const maxGlobal = options.maxGlobal ?? defaults.maxGlobal;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? defaults.heartbeatIntervalMs;
  const streamLifetimeMs = options.streamLifetimeMs ?? defaults.streamLifetimeMs;
  const maxCheckIntervalMs = options.maxCheckIntervalMs ?? defaults.maxCheckIntervalMs;
  const minCheckIntervalMs = options.minCheckIntervalMs ?? defaults.minCheckIntervalMs;
  const maxBufferedBytes = options.maxBufferedBytes ?? defaults.maxBufferedBytes;

  const activeByUser = new Map<string, number>();
  const activeClosers = new Set<() => void>();
  let totalActive = 0;
  let draining = false;

  function checkAdmission(res: Response) {
    if (!draining) return;
    res.set('Retry-After', '2');
    throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Order tracking is temporarily unavailable.');
  }

  async function handler(req: Request, res: Response, appOrigin: string) {
    checkAdmission(res);
    const origin = req.get('origin');
    if (origin !== undefined && origin !== appOrigin) {
      throw new ApiError(403, 'CSRF_REJECTED', 'Request origin could not be verified.');
    }

    const { user, credential } = await auth.authenticateWithCredential(req);
    checkAdmission(res);
    const id = orderId.parse(req.params.id);

    // Reserve capacity synchronously before awaiting DB work so concurrent requests cannot exceed limits.
    const userCount = activeByUser.get(user.id) ?? 0;
    if (userCount >= maxPerUser) {
      throw new ApiError(429, 'RATE_LIMITED', 'Too many active order tracking streams.');
    }
    if (totalActive >= maxGlobal) {
      res.set('Retry-After', '2');
      throw new ApiError(503, 'STREAM_BUSY', 'Order tracking is at capacity. Try again shortly.');
    }

    let released = false;
    function releaseCapacity() {
      if (released) return;
      released = true;
      totalActive = Math.max(0, totalActive - 1);
      const count = (activeByUser.get(user.id) ?? 1) - 1;
      if (count <= 0) activeByUser.delete(user.id);
      else activeByUser.set(user.id, count);
    }

    totalActive++;
    activeByUser.set(user.id, userCount + 1);

    // Authorize and load the authoritative initial snapshot before opening SSE headers.
    let initial: Awaited<ReturnType<typeof trackOrderWithSchedule>>;
    try {
      initial = await trackOrderWithSchedule(db, user.id, id, clock);
      if (res.destroyed) {
        releaseCapacity();
        return;
      }
      checkAdmission(res);
    } catch (error) {
      releaseCapacity();
      throw error;
    }

    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();

    let closed = false;
    let checking = false;
    let recheckQueued = false;
    let lastRevision = initial.snapshot.events.length;
    let lastStatus = initial.snapshot.status;
    let checkTimer: NodeJS.Timeout | undefined;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let lifetimeTimer: NodeJS.Timeout | undefined;
    let unsubscribeOrder: (() => void) | undefined;

    function cleanup() {
      if (closed) return;
      closed = true;
      clearTimeout(checkTimer);
      clearInterval(heartbeatTimer);
      clearTimeout(lifetimeTimer);
      unsubscribeOrder?.();
      unsubscribeOrder = undefined;
      res.off('close', handleDisconnect);
      res.off('error', handleDisconnect);
      req.off('aborted', handleDisconnect);
      activeClosers.delete(closeStream);
      releaseCapacity();
    }

    function endResponse() {
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }

    function closeStream() {
      cleanup();
      endResponse();
    }

    function handleDisconnect() {
      cleanup();
    }

    function writeRaw(chunk: string): boolean {
      if (closed || res.destroyed || res.writableEnded) return false;
      if (res.writableLength + Buffer.byteLength(chunk) > maxBufferedBytes) {
        cleanup();
        res.destroy();
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        res.destroy();
        return false;
      }
    }

    function scheduleNext(nextDueAt: Date | null) {
      if (closed) return;
      clearTimeout(checkTimer);
      const nowMs = clock().getTime();
      const untilDue = nextDueAt ? Math.max(0, nextDueAt.getTime() - nowMs) : maxCheckIntervalMs;
      const delay = Math.min(maxCheckIntervalMs, Math.max(minCheckIntervalMs, untilDue));
      checkTimer = setTimeout(() => { void runCheck(); }, delay).unref();
    }

    async function runCheck() {
      if (closed) return;
      if (checking) {
        recheckQueued = true;
        return;
      }
      checking = true;
      recheckQueued = false;
      try {
        const active = await auth.isCredentialActive(credential, user.id);
        if (closed) return;
        if (!active) {
          closeStream();
          return;
        }
        const { snapshot, nextDueAt } = await trackOrderWithSchedule(db, user.id, id, clock);
        if (closed) return;
        const revision = snapshot.events.length;
        if (revision > lastRevision || snapshot.status !== lastStatus) {
          lastRevision = revision;
          lastStatus = snapshot.status;
          const sent = writeRaw(serializeFrame(buildFrame('status', snapshot)));
          if (!sent) return;
        }
        if (isTerminalOrderStatus(snapshot.status)) {
          closeStream();
          return;
        }
        scheduleNext(nextDueAt);
      } catch {
        // Close safely on database, auth or serialization errors without leaking internals.
        closeStream();
      } finally {
        checking = false;
        if (recheckQueued && !closed) {
          recheckQueued = false;
          scheduleNext(clock());
        }
      }
    }

    activeClosers.add(closeStream);
    res.once('close', handleDisconnect);
    res.once('error', handleDisconnect);
    req.once('aborted', handleDisconnect);

    try {
      const sent = writeRaw(serializeFrame(buildFrame('snapshot', initial.snapshot)));
      if (!sent) return;
    } catch {
      closeStream();
      return;
    }

    if (isTerminalOrderStatus(initial.snapshot.status)) {
      closeStream();
      return;
    }

    heartbeatTimer = setInterval(() => {
      writeRaw(': heartbeat\n\n');
    }, heartbeatIntervalMs).unref();

    lifetimeTimer = setTimeout(() => {
      closeStream();
    }, streamLifetimeMs).unref();

    unsubscribeOrder = onOrderChanged(id, () => {
      if (closed) return;
      if (checking) {
        recheckQueued = true;
      } else {
        clearTimeout(checkTimer);
        void runCheck();
      }
    });

    scheduleNext(initial.nextDueAt);
  }

  function closeAll() {
    for (const close of [...activeClosers]) close();
  }

  return {
    handler,
    closeAll,
    drain() {
      draining = true;
      closeAll();
    },
    activeCount: () => totalActive
  };
}

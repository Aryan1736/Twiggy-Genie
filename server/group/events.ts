import type { Request, Response } from 'express';
import { groupId as groupIdSchema, groupStreamFrame, type GroupStreamFrame } from '../../shared/group.ts';
import type { createAuth } from '../auth.ts';
import { dueEvents, type Clock } from '../commerce/lifecycle.ts';
import { onOrderChanged } from '../commerce/orders.ts';
import { ApiError } from '../errors.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { onGroupChanged } from './transaction.ts';

type Auth = ReturnType<typeof createAuth>;

export interface GroupEventsOptions {
  maxPerUser?: number;
  maxGlobal?: number;
  heartbeatIntervalMs?: number;
  streamLifetimeMs?: number;
  checkIntervalMs?: number;
  maxBufferedBytes?: number;
}

const defaults = {
  maxPerUser: 4,
  maxGlobal: 64,
  heartbeatIntervalMs: 10_000,
  streamLifetimeMs: 120_000,
  checkIntervalMs: 5_000,
  maxBufferedBytes: 64 * 1024
} as const;

type GroupStateProjection = {
  group_id: string;
  revision: number;
  status: 'OPEN' | 'PLACED' | 'CANCELLED' | 'EXPIRED';
  order_id?: string;
  order_status?: 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
};

function buildFrame(type: 'snapshot' | 'updated', state: GroupStateProjection, now: Date): GroupStreamFrame {
  const key = state.order_status ? `${state.revision}:${state.status}:${state.order_status}` : `${state.revision}:${state.status}`;
  return groupStreamFrame.parse({
    id: `${state.group_id}:${key}`,
    group_id: state.group_id,
    revision: state.revision,
    status: state.status,
    ...(state.order_status ? { order_status: state.order_status } : {}),
    event: { type, at: now.toISOString() }
  });
}

function serializeFrame(frame: GroupStreamFrame): string {
  return `id: ${frame.id}\nevent: ${frame.event.type}\ndata: ${JSON.stringify(frame)}\n\n`;
}

export function createGroupEvents(
  db: PrismaClient,
  auth: Auth,
  clock: Clock,
  options: GroupEventsOptions = {}
) {
  const maxPerUser = options.maxPerUser ?? defaults.maxPerUser;
  const maxGlobal = options.maxGlobal ?? defaults.maxGlobal;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? defaults.heartbeatIntervalMs;
  const streamLifetimeMs = options.streamLifetimeMs ?? defaults.streamLifetimeMs;
  const checkIntervalMs = options.checkIntervalMs ?? defaults.checkIntervalMs;
  const maxBufferedBytes = options.maxBufferedBytes ?? defaults.maxBufferedBytes;

  const activeByUser = new Map<string, number>();
  const activeClosers = new Set<() => void>();
  let totalActive = 0;
  let draining = false;

  function checkAdmission(res: Response) {
    if (!draining) return;
    res.set('Retry-After', '2');
    throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Group sync is temporarily unavailable.');
  }

  async function readAuthorizedState(groupId: string, userId: string, now: Date): Promise<GroupStateProjection> {
    const group = await db.groupOrderSession.findUnique({
      where: { id: groupId },
      select: {
        id: true,
        revision: true,
        status: true,
        expires_at: true,
        members: { where: { user_id: userId, status: 'ACTIVE' }, select: { role: true } },
        order: {
          select: {
            id: true,
            status: true,
            created_at: true,
            accepted_due_at: true,
            preparing_due_at: true,
            dispatch_due_at: true,
            estimated_delivery_at: true
          }
        }
      }
    });
    if (!group || group.members.length === 0) {
      throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
    }
    const status = group.status === 'OPEN' && group.expires_at <= now ? 'EXPIRED' : group.status;
    let orderStatus = group.order?.status;
    if (group.order) {
      const pending = dueEvents(group.order, now);
      if (pending.length > 0) orderStatus = pending.at(-1)!.status;
    }
    return {
      group_id: group.id,
      revision: group.revision,
      status,
      ...(group.order ? { order_id: group.order.id, order_status: orderStatus } : {})
    };
  }

  async function handler(req: Request, res: Response, appOrigin: string) {
    checkAdmission(res);
    const origin = req.get('origin');
    if (origin !== undefined && origin !== appOrigin) {
      throw new ApiError(403, 'CSRF_REJECTED', 'Request origin could not be verified.');
    }

    const { user, credential } = await auth.authenticateWithCredential(req);
    checkAdmission(res);
    if (user.kind !== 'account' || credential.kind !== 'session') {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication required.');
    }
    const id = groupIdSchema.parse(req.params.id);

    // Reserve capacity synchronously before awaiting DB work.
    const userCount = activeByUser.get(user.id) ?? 0;
    if (userCount >= maxPerUser) {
      throw new ApiError(429, 'RATE_LIMITED', 'Too many active group sync streams.');
    }
    if (totalActive >= maxGlobal) {
      res.set('Retry-After', '2');
      throw new ApiError(503, 'STREAM_BUSY', 'Group sync is at capacity. Try again shortly.');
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

    let initial: GroupStateProjection;
    try {
      initial = await readAuthorizedState(id, user.id, clock());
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
    let lastKey = `${initial.revision}:${initial.status}:${initial.order_status ?? ''}`;
    let checkTimer: NodeJS.Timeout | undefined;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let lifetimeTimer: NodeJS.Timeout | undefined;
    let unsubscribeGroup: (() => void) | undefined;
    let unsubscribeOrder: (() => void) | undefined;
    let subscribedOrderId: string | undefined;

    function syncOrderSubscription(orderId: string | undefined) {
      if (!orderId || orderId === subscribedOrderId || closed) return;
      unsubscribeOrder?.();
      subscribedOrderId = orderId;
      unsubscribeOrder = onOrderChanged(orderId, () => {
        if (closed) return;
        if (checking) recheckQueued = true;
        else {
          clearTimeout(checkTimer);
          void runCheck();
        }
      });
    }

    function cleanup() {
      if (closed) return;
      closed = true;
      clearTimeout(checkTimer);
      clearInterval(heartbeatTimer);
      clearTimeout(lifetimeTimer);
      unsubscribeGroup?.();
      unsubscribeGroup = undefined;
      unsubscribeOrder?.();
      unsubscribeOrder = undefined;
      res.off('close', handleDisconnect);
      res.off('error', handleDisconnect);
      req.off('aborted', handleDisconnect);
      activeClosers.delete(closeStream);
      releaseCapacity();
    }

    function endResponse() {
      if (!res.destroyed && !res.writableEnded) res.end();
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

    function scheduleNext() {
      if (closed) return;
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => { void runCheck(); }, checkIntervalMs).unref();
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
        const state = await readAuthorizedState(id, user.id, clock());
        if (closed) return;
        syncOrderSubscription(state.order_id);
        const key = `${state.revision}:${state.status}:${state.order_status ?? ''}`;
        if (key !== lastKey) {
          lastKey = key;
          if (!writeRaw(serializeFrame(buildFrame('updated', state, clock())))) return;
        }
        scheduleNext();
      } catch {
        closeStream();
      } finally {
        checking = false;
        if (recheckQueued && !closed) {
          recheckQueued = false;
          void runCheck();
        }
      }
    }

    activeClosers.add(closeStream);
    res.once('close', handleDisconnect);
    res.once('error', handleDisconnect);
    req.once('aborted', handleDisconnect);

    if (!writeRaw(serializeFrame(buildFrame('snapshot', initial, clock())))) return;

    heartbeatTimer = setInterval(() => {
      writeRaw(': heartbeat\n\n');
    }, heartbeatIntervalMs).unref();

    lifetimeTimer = setTimeout(() => {
      closeStream();
    }, streamLifetimeMs).unref();

    unsubscribeGroup = onGroupChanged(id, () => {
      if (closed) return;
      if (checking) recheckQueued = true;
      else {
        clearTimeout(checkTimer);
        void runCheck();
      }
    });
    syncOrderSubscription(initial.order_id);

    scheduleNext();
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

import { orderId } from '../../shared/checkout.ts';
import { ApiError } from '../errors.ts';
import { databaseSchema } from '../db.ts';
import { Prisma, type PrismaClient } from '../generated/prisma/client.ts';
import { dueEvents, nextTransitionAt, systemClock, type Clock } from './lifecycle.ts';
import { withUserWrite } from './user-transaction.ts';

const orderChangeListeners = new Map<string, Set<() => void>>();

export function onOrderChanged(id: string, listener: () => void) {
  let set = orderChangeListeners.get(id);
  if (!set) {
    set = new Set();
    orderChangeListeners.set(id, set);
  }
  set.add(listener);
  return () => {
    const current = orderChangeListeners.get(id);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) orderChangeListeners.delete(id);
  };
}

export function notifyOrderChanged(id: string) {
  const listeners = orderChangeListeners.get(id);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

export const orderDetails = {
  items: { orderBy: { dish_id: 'asc' } },
  events: { orderBy: { status: 'asc' } }
} as const;

export function orderSnapshot(order: Prisma.OrderGetPayload<{ include: typeof orderDetails }>) {
  return {
    id: order.id, status: order.status, simulated: true as const,
    restaurant_id: order.restaurant_id, restaurant_name: order.restaurant_name, city: order.city,
    address: order.address, total: Number(order.total), eta_minutes: order.eta_minutes,
    ...(order.budget === null ? {} : { budget: order.budget }),
    created_at: order.created_at.toISOString(), estimated_delivery_at: order.estimated_delivery_at.toISOString(),
    ...(order.cancelled_at ? { cancelled_at: order.cancelled_at.toISOString() } : {}),
    items: order.items.map(({ dish_id, name, quantity, unit_price }) => ({
      dish_id, name, quantity, unit_price, line_total: unit_price * quantity
    })),
    events: order.events.map(({ status, occurred_at }) => ({ status, occurred_at: occurred_at.toISOString() }))
  };
}

export async function advanceOrder<Include extends Prisma.OrderInclude>(
  db: PrismaClient, tx: Prisma.TransactionClient, ownerId: string, id: string, clock: Clock, include: Include
) {
  // Acquire this last, after authorization and any user/group advisory locks.
  const schema = Prisma.raw('"' + databaseSchema(db).replaceAll('"', '""') + '"');
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM ${schema}."Order"
    WHERE id = ${id}::uuid AND user_id = ${ownerId}::uuid
    FOR NO KEY UPDATE`;
  if (!locked) throw new ApiError(404, 'NOT_FOUND', 'Order not found.');
  const order = await tx.order.findUnique({ where: { id }, include });
  if (!order) throw new ApiError(404, 'NOT_FOUND', 'Order not found.');
  const now = clock();
  const pending = dueEvents(order, now);
  const last = pending.at(-1);
  if (!last) return { order, advanced: false, now };
  const updated = await tx.order.update({ where: { id }, data: {
    status: last.status, events: { createMany: { data: pending } }
  }, include });
  return { order: updated, advanced: true, now };
}

export async function trackOrderWithSchedule(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  const id = orderId.parse(input);
  const result = await withUserWrite(db, userId, async tx => {
    const { order, advanced } = await advanceOrder(db, tx, userId, id, clock, orderDetails);
    return { snapshot: orderSnapshot(order), nextDueAt: nextTransitionAt(order), advanced };
  });
  if (result.advanced) notifyOrderChanged(id);
  return { snapshot: result.snapshot, nextDueAt: result.nextDueAt };
}

export async function trackOrder(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  return (await trackOrderWithSchedule(db, userId, input, clock)).snapshot;
}

export async function cancelOrder(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  const id = orderId.parse(input);
  const result = await withUserWrite(db, userId, async tx => {
    const { order, advanced, now } = await advanceOrder(db, tx, userId, id, clock, orderDetails);
    if (order.status === 'CANCELLED') return { snapshot: orderSnapshot(order), changed: advanced };
    if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') {
      return { snapshot: null, changed: advanced };
    }
    const cancelled_at = new Date(Math.max(now.getTime(), order.events.at(-1)?.occurred_at.getTime() ?? 0));
    const cancelled = await tx.order.update({ where: { id }, data: {
      status: 'CANCELLED', cancelled_at, events: { create: { status: 'CANCELLED', occurred_at: cancelled_at } }
    }, include: orderDetails });
    return { snapshot: orderSnapshot(cancelled), changed: true };
  });
  if (result.changed) notifyOrderChanged(id);
  if (!result.snapshot) throw new ApiError(409, 'CANNOT_CANCEL', 'Cancellation is available before dispatch.');
  return result.snapshot;
}

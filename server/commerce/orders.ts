import { orderId } from '../../shared/checkout.ts';
import { ApiError } from '../errors.ts';
import type { Prisma, PrismaClient } from '../generated/prisma/client.ts';
import { dueEvents, systemClock, type Clock } from './lifecycle.ts';
import { withUserWrite } from './user-transaction.ts';

export const orderDetails = {
  items: { orderBy: { dish_id: 'asc' } },
  events: { orderBy: { status: 'asc' } }
} as const;

export function orderSnapshot(order: Prisma.OrderGetPayload<{ include: typeof orderDetails }>) {
  return {
    id: order.id, status: order.status, simulated: true,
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

async function advanceOrder(tx: Prisma.TransactionClient, userId: string, id: string, now: Date) {
  const order = await tx.order.findUnique({ where: { id, user_id: userId }, include: orderDetails });
  if (!order) throw new ApiError(404, 'NOT_FOUND', 'Order not found.');
  const pending = dueEvents(order, now);
  const last = pending.at(-1);
  if (!last) return order;
  return tx.order.update({ where: { id }, data: {
    status: last.status, events: { createMany: { data: pending } }
  }, include: orderDetails });
}

export function trackOrder(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  const id = orderId.parse(input);
  return withUserWrite(db, userId, async tx => orderSnapshot(await advanceOrder(tx, userId, id, clock())));
}

export async function cancelOrder(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  const id = orderId.parse(input);
  const result = await withUserWrite(db, userId, async tx => {
    const now = clock();
    const order = await advanceOrder(tx, userId, id, now);
    if (order.status === 'CANCELLED') return orderSnapshot(order);
    if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') return null;
    const cancelled_at = new Date(Math.max(now.getTime(), order.events.at(-1)?.occurred_at.getTime() ?? 0));
    return orderSnapshot(await tx.order.update({ where: { id }, data: {
      status: 'CANCELLED', cancelled_at, events: { create: { status: 'CANCELLED', occurred_at: cancelled_at } }
    }, include: orderDetails }));
  });
  if (!result) throw new ApiError(409, 'CANNOT_CANCEL', 'Cancellation is available before dispatch.');
  return result;
}

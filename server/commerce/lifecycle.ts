import type { Order, OrderStatus } from '../generated/prisma/client.ts';

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

// One simulated preparation or travel minute consumes one wall-clock second.
export function scheduleOrder(placed: Date, prepMinutes: number, etaMinutes: number) {
  const at = (seconds: number) => new Date(placed.getTime() + seconds * 1000);
  const dispatch = 5 + Math.max(1, prepMinutes);
  return {
    accepted_due_at: at(2),
    preparing_due_at: at(5),
    dispatch_due_at: at(dispatch),
    estimated_delivery_at: at(dispatch + Math.max(1, etaMinutes - prepMinutes))
  };
}

type Schedule = Pick<Order, 'status' | 'created_at' | keyof ReturnType<typeof scheduleOrder>>;
type Event = { status: OrderStatus, occurred_at: Date };

export function dueEvents(order: Schedule, now: Date): Event[] {
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return [];
  const schedule: Event[] = [
    { status: 'PLACED', occurred_at: order.created_at },
    { status: 'ACCEPTED', occurred_at: order.accepted_due_at },
    { status: 'PREPARING', occurred_at: order.preparing_due_at },
    { status: 'OUT_FOR_DELIVERY', occurred_at: order.dispatch_due_at },
    { status: 'DELIVERED', occurred_at: order.estimated_delivery_at }
  ];
  const current = schedule.findIndex(event => event.status === order.status);
  return schedule.slice(current + 1).filter(event => event.occurred_at <= now);
}

export function nextTransitionAt(order: Schedule): Date | null {
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return null;
  const schedule: Event[] = [
    { status: 'PLACED', occurred_at: order.created_at },
    { status: 'ACCEPTED', occurred_at: order.accepted_due_at },
    { status: 'PREPARING', occurred_at: order.preparing_due_at },
    { status: 'OUT_FOR_DELIVERY', occurred_at: order.dispatch_due_at },
    { status: 'DELIVERED', occurred_at: order.estimated_delivery_at }
  ];
  const current = schedule.findIndex(event => event.status === order.status);
  return schedule[current + 1]?.occurred_at ?? null;
}

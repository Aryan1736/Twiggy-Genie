import type { PrismaClient } from '../generated/prisma/client.ts';
import { normalized } from './language.ts';

const historyLimit = 30;
type Signal = { count: number; recent: number };
type Preferences = { dishes: Map<string, Signal>; cuisines: Map<string, Signal> };
type HistoryOrder = { created_at: Date; items: { dish_id: string }[]; cuisine?: string };

export function extractPreferences(orders: readonly HistoryOrder[]): Preferences {
  const dishes = new Map<string, Signal>();
  const cuisines = new Map<string, Signal>();
  function count(signals: Map<string, Signal>, key: string, recent: number) {
    const previous = signals.get(key);
    signals.set(key, { count: (previous?.count ?? 0) + 1, recent: Math.max(previous?.recent ?? recent, recent) });
  }
  for (const order of orders) {
    const recent = order.created_at.getTime();
    for (const id of new Set(order.items.map(item => item.dish_id))) count(dishes, id, recent);
    const cuisine = order.cuisine && normalized(order.cuisine);
    if (cuisine) count(cuisines, cuisine, recent);
  }
  return { dishes, cuisines };
}

export async function readPreferences(db: PrismaClient, userId: string, now: Date) {
  // Tracking materializes status lazily. A non-cancelled order whose delivery is due
  // is already complete in the simulator, even if tracking has never been opened.
  const orders = await db.order.findMany({
    where: {
      user_id: userId, group_id: null, cancelled_at: null, status: { not: 'CANCELLED' },
      OR: [{ status: 'DELIVERED' }, { estimated_delivery_at: { lte: now } }]
    },
    orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
    take: historyLimit,
    select: { created_at: true, restaurant_id: true, items: { select: { dish_id: true } } }
  });
  const restaurants = orders.length ? await db.restaurant.findMany({
    where: { id: { in: [...new Set(orders.map(order => order.restaurant_id))] } },
    select: { id: true, cuisine: true }
  }) : [];
  const cuisines = new Map(restaurants.map(restaurant => [restaurant.id, restaurant.cuisine]));
  return extractPreferences(orders.map(order => ({ ...order, cuisine: cuisines.get(order.restaurant_id) })));
}

function compare(left?: Signal, right?: Signal) {
  return (right?.count ?? 0) - (left?.count ?? 0) || (right?.recent ?? 0) - (left?.recent ?? 0);
}

export function rankByPreferences<T extends { id: string; cuisine: string }>(candidates: readonly T[], preferences: Preferences) {
  return candidates.map(dish => ({
    dish, exact: preferences.dishes.get(dish.id), cuisine: preferences.cuisines.get(normalized(dish.cuisine))
  })).sort((a, b) => compare(a.exact, b.exact) || compare(a.cuisine, b.cuisine));
}

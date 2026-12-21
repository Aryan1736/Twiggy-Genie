import { addCartItem, maxCartQuantity, replaceCartItem, setCartQuantity } from '../../shared/commerce.ts';
import type { CartGuard } from '../../shared/genie-cart.ts';
import { dishId } from '../../shared/http.ts';
import { blockReason, cartTaskConflict, etaMinutes, reviewTotal } from '../domain/policy.ts';
import { ApiError, unauthenticated } from '../errors.ts';
import type { Dish, Prisma, PrismaClient, Profile } from '../generated/prisma/client.ts';
import { dishDto, restaurantFields, type CommerceRestaurant } from './catalogue.ts';
import { withUserWrite } from './user-transaction.ts';

const policyErrors = {
  MENU_MISMATCH: 'Dish does not belong to that restaurant.',
  OUTSIDE_CITY: 'Restaurant is outside your city.',
  CLOSED: 'Restaurant is closed.',
  DIET_CONFLICT: 'Dish conflicts with your saved diet.',
  ALLERGEN_UNKNOWN: 'Dish or profile contains an unrecognized allergen label.',
  ALLERGEN_CONFLICT: 'Dish contains a listed allergen you avoid.',
  BUDGET_EXCEEDED: 'Cart exceeds the shopping budget. Reduce the quantity or supply an explicit budget.'
};

type CartLine = { dish: Dish, quantity: number };

function assessCart(profile: Profile, restaurant: CommerceRestaurant | null, lines: CartLine[], override: number | null) {
  const budget = override ?? profile.budget ?? undefined;
  const total = lines.reduce((sum, line) => sum + line.quantity * line.dish.price, 0);
  const warnings = lines.flatMap(({ dish }) => {
    const code = restaurant ? blockReason(profile, restaurant, dish) : 'MENU_MISMATCH';
    return code ? [{ code, dish_id: dish.id, message: policyErrors[code] }] : [];
  });
  return { total, budget, warnings, overBudget: reviewTotal(total, budget).overBudget };
}

export async function readCartState(tx: Prisma.TransactionClient, userId: string) {
  const profile = await tx.profile.findUnique({ where: { user_id: userId } });
  if (!profile) throw unauthenticated();
  const cart = await tx.cart.findUnique({
    where: { user_id: userId },
    include: { restaurant: { select: restaurantFields }, items: { include: { dish: true }, orderBy: { dish_id: 'asc' } } }
  });
  return { profile, cart };
}

export function cartSnapshot({ profile, cart }: Awaited<ReturnType<typeof readCartState>>) {
  const lines = cart?.items ?? [];
  const restaurant = cart?.restaurant ?? null;
  const { total, budget, warnings, overBudget } = assessCart(profile, restaurant, lines, cart?.budget_override ?? null);
  return {
    id: cart?.id ?? null,
    version: cart?.version ?? 0,
    ...(budget === undefined ? {} : { budget }),
    ...(restaurant ? { restaurant_id: restaurant.id,
      eta_minutes: etaMinutes(restaurant, profile, Math.max(...lines.map(line => line.dish.prep_minutes), 0)) } : {}),
    items: restaurant ? lines.map(({ dish, quantity }) => ({
      dish: dishDto(dish, restaurant, profile), quantity, line_total: dish.price * quantity
    })) : [],
    total,
    warnings: [...warnings, ...(overBudget ? [{ code: 'BUDGET_EXCEEDED' as const, message: policyErrors.BUDGET_EXCEEDED }] : [])]
  };
}

export function ensureOrderable(profile: Profile, restaurant: CommerceRestaurant, lines: CartLine[], override: number | null) {
  const { warnings, overBudget } = assessCart(profile, restaurant, lines, override);
  const warning = warnings[0];
  if (warning) throw new ApiError(warning.code === 'CLOSED' ? 409 : 422, warning.code, warning.message);
  if (overBudget) throw new ApiError(422, 'BUDGET_EXCEEDED', policyErrors.BUDGET_EXCEEDED);
}

function expectCart(state: Awaited<ReturnType<typeof readCartState>>, guard?: CartGuard) {
  if (guard && ((state.cart?.id ?? null) !== guard.cart_id || (state.cart?.version ?? 0) !== guard.cart_version ||
    state.profile.revision !== guard.profile_revision)) {
    throw new ApiError(409, 'CART_CHANGED', 'The cart or profile changed. Review it before retrying.');
  }
}

function enforceTask(lines: CartLine[], guard?: CartGuard) {
  const conflict = guard && cartTaskConflict(lines, guard);
  if (conflict) throw new ApiError(422, conflict, 'This cart conflicts with the current shopping constraints.');
}

export function viewCart(db: PrismaClient, userId: string) {
  return db.$transaction(async tx => cartSnapshot(await readCartState(tx, userId)), {
    isolationLevel: 'RepeatableRead', maxWait: 15_000, timeout: 10_000
  });
}

export function addItem(db: PrismaClient, userId: string, input: unknown, guard?: CartGuard) {
  const { dish_id, restaurant_id, quantity, budget } = addCartItem.parse(input);
  return withUserWrite(db, userId, async tx => {
    const state = await readCartState(tx, userId);
    expectCart(state, guard);
    const { profile, cart } = state;
    const dish = await tx.dish.findUnique({ where: { id: dish_id }, include: { restaurant: { select: restaurantFields } } });
    if (!dish) throw new ApiError(404, 'NOT_FOUND', 'Dish not found.');
    const restaurant = dish.restaurant;
    if (restaurant_id !== undefined && restaurant_id !== restaurant.id) {
      throw new ApiError(422, 'MENU_MISMATCH', policyErrors.MENU_MISMATCH);
    }
    if (cart?.restaurant_id && cart.restaurant_id !== restaurant.id) {
      throw new ApiError(409, 'CART_CONFLICT', 'Clear the current cart before adding dishes from another restaurant.');
    }
    const lines = cart?.items ?? [];
    const prior = lines.find(item => item.dish_id === dish_id);
    const nextQuantity = (prior?.quantity ?? 0) + quantity;
    if (nextQuantity > maxCartQuantity) {
      throw new ApiError(400, 'INVALID_INPUT', `Cart item quantity cannot exceed ${maxCartQuantity}.`);
    }
    const override = budget ?? cart?.budget_override ?? null;
    const next = [
      { dish, quantity: nextQuantity }, ...lines.filter(item => item.dish_id !== dish_id)
    ];
    ensureOrderable(profile, restaurant, next, override);
    enforceTask(next, guard);

    const updated = await tx.cart.upsert({
      where: { user_id: userId },
      create: { user_id: userId, restaurant_id: restaurant.id, budget_override: override, version: 1 },
      update: { restaurant_id: restaurant.id, budget_override: override, version: { increment: 1 } }
    });
    await tx.cartItem.upsert({
      where: { cart_id_dish_id: { cart_id: updated.id, dish_id } },
      create: { cart_id: updated.id, dish_id, restaurant_id: restaurant.id, quantity: nextQuantity },
      update: { quantity: nextQuantity }
    });
    return cartSnapshot(await readCartState(tx, userId));
  });
}

export function setItemQuantity(db: PrismaClient, userId: string, id: unknown, input: unknown, guard?: CartGuard) {
  const dish_id = dishId.parse(id);
  const { quantity, budget } = setCartQuantity.parse(input);
  return withUserWrite(db, userId, async tx => {
    const state = await readCartState(tx, userId);
    expectCart(state, guard);
    const { profile, cart } = state;
    const item = cart?.items.find(line => line.dish_id === dish_id);
    if (!cart?.restaurant || !item) throw new ApiError(404, 'NOT_FOUND', 'Cart item not found.');
    const where = { cart_id_dish_id: { cart_id: cart.id, dish_id } };
    const override = budget === undefined ? cart.budget_override : budget;
    if (quantity === item.quantity && override === cart.budget_override) return cartSnapshot(state);

    if (quantity === 0) {
      await tx.cartItem.delete({ where });
    } else {
      if (guard || quantity > item.quantity || override !== cart.budget_override) {
        const lines = cart.items.map(line => line.dish_id === dish_id ? { ...line, quantity } : line);
        ensureOrderable(profile, cart.restaurant, lines, override);
        enforceTask(lines, guard);
      }
      await tx.cartItem.update({ where, data: { quantity } });
    }
    const emptied = quantity === 0 && cart.items.length === 1;
    await tx.cart.update({ where: { id: cart.id }, data: {
      version: { increment: 1 }, budget_override: emptied ? null : override,
      ...(emptied ? { restaurant_id: null } : {})
    } });
    return cartSnapshot(await readCartState(tx, userId));
  });
}

export function replaceItem(db: PrismaClient, userId: string, input: unknown, guard?: CartGuard) {
  const { dish_id, replacement_dish_id, quantity } = replaceCartItem.parse(input);
  return withUserWrite(db, userId, async tx => {
    const state = await readCartState(tx, userId);
    expectCart(state, guard);
    const { profile, cart } = state;
    if (!cart?.restaurant || !cart.items.some(line => line.dish_id === dish_id)) {
      throw new ApiError(404, 'NOT_FOUND', 'Cart item not found.');
    }
    if (cart.items.some(line => line.dish_id === replacement_dish_id)) {
      throw new ApiError(409, 'CART_CONFLICT', 'Replacement dish is already in your cart. Edit its quantity separately.');
    }
    const dish = await tx.dish.findUnique({ where: { id: replacement_dish_id } });
    if (!dish) throw new ApiError(404, 'NOT_FOUND', 'Dish not found.');
    if (dish.restaurant_id !== cart.restaurant.id) {
      throw new ApiError(409, 'CART_CONFLICT', 'Replacement dish must be from the current restaurant.');
    }
    const next = [
      ...cart.items.filter(line => line.dish_id !== dish_id), { dish, quantity }
    ];
    const override = guard?.budget_override ?? cart.budget_override;
    ensureOrderable(profile, cart.restaurant, next, override);
    enforceTask(next, guard);

    await tx.cartItem.delete({ where: { cart_id_dish_id: { cart_id: cart.id, dish_id } } });
    await tx.cartItem.create({
      data: { cart_id: cart.id, dish_id: dish.id, restaurant_id: dish.restaurant_id, quantity }
    });
    await tx.cart.update({ where: { id: cart.id }, data: { budget_override: override, version: { increment: 1 } } });
    return cartSnapshot(await readCartState(tx, userId));
  });
}

export function clearCart(db: PrismaClient, userId: string, guard?: CartGuard) {
  return withUserWrite(db, userId, async tx => {
    const state = await readCartState(tx, userId);
    expectCart(state, guard);
    const { cart } = state;
    if (!cart?.items.length) return cartSnapshot(state);
    await emptyCart(tx, cart.id);
    return cartSnapshot(await readCartState(tx, userId));
  });
}

// The caller holds the user's write lock and has verified a nonempty owned cart.
export async function emptyCart(tx: Prisma.TransactionClient, cartId: string) {
  await tx.cartItem.deleteMany({ where: { cart_id: cartId } });
  await tx.cart.update({ where: { id: cartId }, data: {
    restaurant_id: null, budget_override: null, version: { increment: 1 }
  } });
}

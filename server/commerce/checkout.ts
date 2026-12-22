import { maxCartQuantity } from '../../shared/commerce.ts';
import { placeOrderInput, previewInput } from '../../shared/checkout.ts';
import { createCredential, digest } from '../credentials.ts';
import { databaseSchema } from '../db.ts';
import { reviewTotal } from '../domain/policy.ts';
import { ApiError } from '../errors.ts';
import { Prisma, type PrismaClient } from '../generated/prisma/client.ts';
import { cartSnapshot, emptyCart, ensureOrderable, readCartState } from './cart.ts';
import { scheduleOrder, systemClock, type Clock } from './lifecycle.ts';
import { orderDetails, orderSnapshot } from './orders.ts';
import { withUserWrite } from './user-transaction.ts';

export const confirmationTtl = 300;

type CatalogueVersion = { dish_id: string, dish_version: string, restaurant_version: string };

function lockCatalogue(db: PrismaClient, tx: Prisma.TransactionClient, userId: string) {
  // Raw queries need the same schema Prisma uses, including in isolated test schemas.
  const schema = Prisma.raw('"' + databaseSchema(db).replaceAll('"', '""') + '"');
  return tx.$queryRaw<CatalogueVersion[]>`
    SELECT d.id AS dish_id, d.xmin::text AS dish_version, r.xmin::text AS restaurant_version
    FROM ${schema}."Cart" c
    JOIN ${schema}."CartItem" i ON i.cart_id = c.id
    JOIN ${schema}."Dish" d ON d.id = i.dish_id
    JOIN ${schema}."Restaurant" r ON r.id = i.restaurant_id
    WHERE c.user_id = ${userId}::uuid
    ORDER BY d.id
    FOR SHARE OF r, d`;
}

export async function resolveDeliveryAddress(tx: Prisma.TransactionClient, profile: {
  user_id: string; city: string; address: string | null; coordinate_source: string;
}) {
  let address = profile.address?.trim();
  if (!address) {
    const user = await tx.user.findUnique({ where: { id: profile.user_id }, select: { kind: true } });
    if (user?.kind !== 'evaluation') throw new ApiError(422, 'ADDRESS_REQUIRED', 'Save a delivery address before checkout.');
    const location = profile.coordinate_source === 'provided' ? 'provided location' : 'city point';
    address = `${profile.city} ${location} (simulated)`;
  }
  return address;
}

async function validateCheckout(
  tx: Prisma.TransactionClient, state: Awaited<ReturnType<typeof readCartState>>, catalogue: CatalogueVersion[]
) {
  const { cart, profile } = state;
  if (!cart?.items.length || !cart.restaurant) throw new ApiError(409, 'EMPTY_CART', 'Add a dish before checking out.');
  if (cart.items.some(({ quantity }) => !Number.isInteger(quantity) || quantity < 1 || quantity > maxCartQuantity)) {
    throw new ApiError(422, 'INVALID_INPUT', 'Cart contains an invalid quantity.');
  }
  ensureOrderable(profile, cart.restaurant, cart.items, cart.budget_override);
  const address = await resolveDeliveryAddress(tx, profile);

  const delivery = {
    city: profile.city, address, lat: profile.lat, lng: profile.lng, coordinate_source: profile.coordinate_source
  };
  const items = cart.items.map(({ dish, quantity }) => ({
    dish_id: dish.id, name: dish.name, quantity, unit_price: dish.price
  }));
  const summary = cartSnapshot(state);
  const { total, eta_minutes = 0, budget } = summary;
  const savedPolicy = { diet: profile.diet, allergens: profile.allergens };
  const restaurant = { restaurant_id: cart.restaurant.id, restaurant_name: cart.restaurant.name };
  // Fixed property order and dish ID ordering make the same server-derived snapshot comparable.
  const snapshot = digest(JSON.stringify({
    checkout_format: 2, user_id: profile.user_id, profile_revision: profile.revision,
    saved_budget: profile.budget, savedPolicy, delivery, restaurant, catalogue, cart: summary
  }));
  return {
    summary: { ...summary, eta_minutes }, snapshot, restaurant, delivery, items, savedPolicy,
    prepMinutes: Math.max(...cart.items.map(line => line.dish.prep_minutes)),
    confirmations: reviewTotal(total, budget).confirmationsRequired,
    cartId: cart.id, cartVersion: cart.version
  };
}

export function stalePreview() {
  return new ApiError(409, 'PREVIEW_STALE', 'Checkout changed. Request a fresh preview.');
}

export function checkConfirmationWindow(confirmation: { created_at: Date, expires_at: Date }, now: Date) {
  if (confirmation.expires_at <= now) throw new ApiError(409, 'PREVIEW_EXPIRED', 'Confirmation expired. Request a fresh preview.');
  if (now < confirmation.created_at) throw stalePreview();
}

const checkWindow = checkConfirmationWindow;

export function isCurrentCheckoutPreview(db: PrismaClient, userId: string, credential: string, clock: Clock) {
  return withUserWrite(db, userId, async tx => {
    const confirmation = await tx.checkoutConfirmation.findUnique({
      where: { digest: digest(credential), user_id: userId }
    });
    if (!confirmation || confirmation.consumed_at) return false;
    try {
      checkWindow(confirmation, clock());
      const catalogue = await lockCatalogue(db, tx, userId);
      const checkout = await validateCheckout(tx, await readCartState(tx, userId), catalogue);
      return checkout.cartVersion === confirmation.cart_version && checkout.snapshot === confirmation.snapshot;
    } catch (error) {
      if (error instanceof ApiError) return false;
      throw error;
    }
  });
}

export function previewOrder(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  previewInput.parse(input);
  return withUserWrite(db, userId, async tx => {
    const catalogue = await lockCatalogue(db, tx, userId);
    const checkout = await validateCheckout(tx, await readCartState(tx, userId), catalogue);
    const created_at = clock();
    const credential = createCredential(confirmationTtl, created_at);
    await tx.checkoutConfirmation.create({ data: {
      ...credential.data, created_at, user_id: userId,
      cart_id: checkout.cartId, cart_version: checkout.cartVersion, snapshot: checkout.snapshot, stage: 1
    } });
    return {
      cart: checkout.summary, address: checkout.delivery.address, simulated: true,
      confirmation_id: credential.raw, expires_at: credential.data.expires_at.toISOString(),
      confirmations_required: checkout.confirmations, approval_step: 1
    };
  });
}

export function placeOrder(db: PrismaClient, userId: string, input: unknown, clock: Clock = systemClock) {
  const { confirmation_id } = placeOrderInput.parse(input);
  return withUserWrite(db, userId, async tx => {
    const confirmation = await tx.checkoutConfirmation.findUnique({
      where: { digest: digest(confirmation_id), user_id: userId }
    });
    if (!confirmation) throw new ApiError(404, 'NOT_FOUND', 'Confirmation not found.');
    if (confirmation.consumed_at) {
      const placed = await tx.order.findUnique({
        where: { confirmation_digest: confirmation.digest, user_id: userId }, select: { id: true }
      });
      throw new ApiError(409, 'PREVIEW_USED', 'Confirmation has already been used.',
        placed ? { order_id: placed.id } : undefined);
    }
    checkWindow(confirmation, clock());

    const catalogue = await lockCatalogue(db, tx, userId);
    const state = await readCartState(tx, userId);
    if (state.cart?.id !== confirmation.cart_id || state.cart.version !== confirmation.cart_version) throw stalePreview();
    const checkout = await validateCheckout(tx, state, catalogue);
    if (checkout.snapshot !== confirmation.snapshot) throw stalePreview();
    const now = clock();
    checkWindow(confirmation, now);

    if (checkout.confirmations === 2 && confirmation.stage === 1) {
      const next = createCredential(confirmationTtl, now);
      await tx.checkoutConfirmation.update({ where: { digest: confirmation.digest }, data: { consumed_at: now } });
      await tx.checkoutConfirmation.create({ data: {
        digest: next.data.digest, created_at: now, expires_at: confirmation.expires_at,
        user_id: userId, cart_id: checkout.cartId, cart_version: checkout.cartVersion,
        stage: 2, parent_digest: confirmation.digest, snapshot: checkout.snapshot
      } });
      return {
        status: 'CONFIRMATION_REQUIRED' as const, confirmation_id: next.raw, approval_step: 2,
        confirmations_required: 2, expires_at: confirmation.expires_at.toISOString(),
        total: checkout.summary.total
      };
    }
    if (checkout.confirmations !== confirmation.stage) throw stalePreview();

    const order = await tx.order.create({ data: {
      user_id: userId, cart_id: checkout.cartId, cart_version: checkout.cartVersion,
      confirmation_digest: confirmation.digest, ...checkout.restaurant, ...checkout.delivery, ...checkout.savedPolicy,
      budget: checkout.summary.budget, total: BigInt(checkout.summary.total), eta_minutes: checkout.summary.eta_minutes,
      status: 'PLACED', created_at: now, ...scheduleOrder(now, checkout.prepMinutes, checkout.summary.eta_minutes),
      items: { createMany: { data: checkout.items } }, events: { create: { status: 'PLACED', occurred_at: now } }
    }, include: orderDetails });
    await tx.checkoutConfirmation.update({ where: { digest: confirmation.digest }, data: { consumed_at: now } });
    await emptyCart(tx, checkout.cartId);
    return orderSnapshot(order);
  });
}

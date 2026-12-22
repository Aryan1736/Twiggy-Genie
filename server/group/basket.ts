import { maxCartQuantity } from '../../shared/commerce.ts';
import {
  MAX_GROUP_BASKET_ITEMS,
  MAX_MEMBER_BASKET_ITEMS,
  addGroupBasketItemInput,
  clearGroupBasketInput,
  deleteGroupBasketItemQuery,
  groupId as groupIdSchema,
  setGroupBasketItemInput,
  type GroupBasketIssueCode,
  type GroupBasketSnapshot,
  type GroupBasketWarning,
  type GroupStatus
} from '../../shared/group.ts';
import { dishId as dishIdSchema } from '../../shared/http.ts';
import { systemClock, type Clock } from '../commerce/lifecycle.ts';
import { databaseSchema } from '../db.ts';
import { canonicalAllergen, dietAllows, isKnownAllergen, reviewTotal } from '../domain/policy.ts';
import { ApiError } from '../errors.ts';
import { Prisma, type Dish, type PrismaClient, type Profile } from '../generated/prisma/client.ts';
import { notifyGroupChanged, withUserAndGroupWrite } from './transaction.ts';

const basketRestaurantSelect = {
  id: true,
  name: true,
  city: true,
  cuisine: true,
  rating: true,
  price_band: true,
  is_open: true
} as const;

const basketInclude = {
  restaurant: { select: basketRestaurantSelect },
  members: {
    where: { status: 'ACTIVE' as const },
    orderBy: [{ role: 'asc' }, { joined_at: 'asc' }, { user_id: 'asc' }],
    include: {
      user: { select: { id: true, profile: true } }
    }
  },
  basket_items: {
    orderBy: [{ dish_id: 'asc' }, { user_id: 'asc' }],
    include: { dish: true }
  }
} satisfies Prisma.GroupOrderSessionInclude;

type LoadedBasketGroup = Prisma.GroupOrderSessionGetPayload<{ include: typeof basketInclude }>;

const issueMessages: Record<Exclude<GroupBasketIssueCode, 'NEEDS_ATTENTION'>, string> = {
  CLOSED: 'Restaurant is currently closed.',
  MENU_MISMATCH: 'Dish does not belong to the group restaurant.',
  DIET_CONFLICT: 'Dish conflicts with your saved diet.',
  ALLERGEN_UNKNOWN: 'Dish or profile contains an unrecognized allergen label.',
  ALLERGEN_CONFLICT: 'Dish contains a listed allergen you avoid.',
  BUDGET_EXCEEDED: 'Your contributions exceed your saved budget.'
};

function safeDisplayName(userId: string, role: 'HOST' | 'PARTICIPANT') {
  if (role === 'HOST') return 'Host';
  return 'Member ' + userId.replaceAll('-', '').slice(0, 6).toUpperCase();
}

function effectiveStatus(status: GroupStatus, expiresAt: Date, now: Date): GroupStatus {
  if (status === 'OPEN' && expiresAt <= now) return 'EXPIRED';
  return status;
}

function safeAdd(a: number, b: number) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum) || sum < 0) {
    throw new ApiError(422, 'INVALID_INPUT', 'Basket total exceeds supported amount.');
  }
  return sum;
}

function lineTotal(price: number, quantity: number) {
  const total = price * quantity;
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new ApiError(422, 'INVALID_INPUT', 'Line total exceeds supported amount.');
  }
  return total;
}

/**
 * Checks a contributor's dish against their own saved diet/allergens and the group's restaurant.
 * Does NOT apply OUTSIDE_CITY because the host picks the group restaurant for delivery.
 */
function dishBlockReason(
  profile: Pick<Profile, 'diet' | 'allergens'>,
  restaurant: { id: string; is_open: boolean },
  dish: Pick<Dish, 'restaurant_id' | 'veg_type' | 'jain_friendly' | 'allergens'>
): Exclude<GroupBasketIssueCode, 'NEEDS_ATTENTION' | 'BUDGET_EXCEEDED'> | null {
  if (dish.restaurant_id !== restaurant.id) return 'MENU_MISMATCH';
  if (!restaurant.is_open) return 'CLOSED';
  if (!dietAllows(profile.diet, dish as Dish)) return 'DIET_CONFLICT';
  if (!Array.isArray(dish.allergens) || !Array.isArray(profile.allergens)) return 'ALLERGEN_UNKNOWN';
  const avoid = profile.allergens.map(canonicalAllergen);
  const listed = dish.allergens.map(canonicalAllergen);
  if ([...avoid, ...listed].some(a => !isKnownAllergen(a))) return 'ALLERGEN_UNKNOWN';
  if (avoid.some(a => listed.includes(a))) return 'ALLERGEN_CONFLICT';
  return null;
}

function checkExpectedRevision(actual: number, expected?: number) {
  if (expected !== undefined && actual !== expected) {
    throw new ApiError(409, 'REVISION_CONFLICT', 'Group basket changed. Refresh and try again.', {
      current_revision: String(actual)
    });
  }
}

async function lockGroupCatalogue(
  db: PrismaClient,
  tx: Prisma.TransactionClient,
  groupId: string,
  extraDishId?: string
) {
  const schema = Prisma.raw('"' + databaseSchema(db).replaceAll('"', '""') + '"');
  if (extraDishId) {
    await tx.$queryRaw`
      SELECT d.id
      FROM ${schema}."Dish" d
      JOIN ${schema}."Restaurant" r ON r.id = d.restaurant_id
      WHERE d.id = ${extraDishId}
         OR d.id IN (SELECT g.dish_id FROM ${schema}."GroupCartItem" g WHERE g.group_id = ${groupId}::uuid)
      ORDER BY d.id
      FOR SHARE OF r, d`;
  } else {
    await tx.$queryRaw`
      SELECT d.id
      FROM ${schema}."GroupCartItem" g
      JOIN ${schema}."Dish" d ON d.id = g.dish_id
      JOIN ${schema}."Restaurant" r ON r.id = g.restaurant_id
      WHERE g.group_id = ${groupId}::uuid
      ORDER BY d.id
      FOR SHARE OF r, d`;
  }
}

async function materializeExpiryIfNeeded(
  tx: Prisma.TransactionClient,
  group: { id: string; status: GroupStatus; expires_at: Date },
  now: Date
): Promise<boolean> {
  if (group.status === 'OPEN' && group.expires_at <= now) {
    await tx.groupOrderSession.update({
      where: { id: group.id },
      data: { status: 'EXPIRED', revision: { increment: 1 } }
    });
    return true;
  }
  return false;
}

function assessGroupBasketInternal(group: LoadedBasketGroup, now: Date) {
  const status = effectiveStatus(group.status, group.expires_at, now);
  const memberById = new Map(group.members.map(m => [m.user_id, m]));

  let total = 0;
  const memberSubtotals = new Map<string, number>();
  const memberCounts = new Map<string, number>();
  const memberWarnings = new Map<string, GroupBasketWarning[]>();

  for (const m of group.members) {
    memberSubtotals.set(m.user_id, 0);
    memberCounts.set(m.user_id, 0);
    memberWarnings.set(m.user_id, []);
  }

  const lineIssues = new Map<string, Exclude<GroupBasketIssueCode, 'NEEDS_ATTENTION'>>();

  for (const item of group.basket_items) {
    const member = memberById.get(item.user_id);
    if (!member || !member.user.profile) continue;
    const itemTotal = lineTotal(item.dish.price, item.quantity);
    total = safeAdd(total, itemTotal);
    memberSubtotals.set(item.user_id, safeAdd(memberSubtotals.get(item.user_id) ?? 0, itemTotal));
    memberCounts.set(item.user_id, (memberCounts.get(item.user_id) ?? 0) + 1);

    const reason = dishBlockReason(member.user.profile, group.restaurant, item.dish);
    if (reason) {
      lineIssues.set(`${item.user_id}:${item.dish_id}`, reason);
      memberWarnings.get(item.user_id)!.push({
        code: reason,
        dish_id: item.dish_id,
        message: issueMessages[reason]
      });
    }
  }

  for (const m of group.members) {
    const profile = m.user.profile;
    const subtotal = memberSubtotals.get(m.user_id) ?? 0;
    if (profile && profile.budget !== null && reviewTotal(subtotal, profile.budget).overBudget) {
      memberWarnings.get(m.user_id)!.push({
        code: 'BUDGET_EXCEEDED',
        message: issueMessages.BUDGET_EXCEEDED
      });
    }
  }

  const groupOverBudget = group.budget !== null && reviewTotal(total, group.budget).overBudget;
  const anyInvalidMember = group.members.some(m => (memberWarnings.get(m.user_id)?.length ?? 0) > 0);
  const restaurantClosed = !group.restaurant.is_open;
  const checkoutReady =
    status === 'OPEN' &&
    group.basket_items.length > 0 &&
    !restaurantClosed &&
    !groupOverBudget &&
    !anyInvalidMember;

  return {
    status,
    total,
    groupOverBudget,
    restaurantClosed,
    anyInvalidMember,
    checkoutReady,
    memberById,
    memberSubtotals,
    memberCounts,
    memberWarnings,
    lineIssues
  };
}

/**
 * Reusable internal validation summary for P13-C host checkout.
 * Does NOT create confirmations, orders, or touch personal carts.
 */
export async function assessGroupBasketForCheckout(
  tx: Prisma.TransactionClient,
  groupId: string,
  now: Date
) {
  const group = await tx.groupOrderSession.findUnique({
    where: { id: groupId },
    include: basketInclude
  });
  if (!group) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
  const assessment = assessGroupBasketInternal(group, now);
  return {
    group_id: group.id,
    host_id: group.host_id,
    restaurant_id: group.restaurant_id,
    restaurant_is_open: group.restaurant.is_open,
    status: assessment.status,
    revision: group.revision,
    group_budget: group.budget,
    total: assessment.total,
    is_empty: group.basket_items.length === 0,
    checkout_ready: assessment.checkoutReady,
    group_over_budget: assessment.groupOverBudget,
    has_invalid_contributions: assessment.anyInvalidMember,
    participant_profile_revisions: group.members.map(m => ({
      user_id: m.user_id,
      profile_revision: m.user.profile?.revision ?? 0
    })),
    contributions: group.basket_items.map(item => ({
      user_id: item.user_id,
      dish_id: item.dish_id,
      dish_name: item.dish.name,
      unit_price: item.dish.price,
      quantity: item.quantity,
      line_total: lineTotal(item.dish.price, item.quantity)
    }))
  };
}

function toBasketSnapshot(group: LoadedBasketGroup, callerUserId: string, now: Date): GroupBasketSnapshot {
  const a = assessGroupBasketInternal(group, now);
  const caller = a.memberById.get(callerUserId);
  if (!caller || !caller.user.profile) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');

  const editable = a.status === 'OPEN';
  const callerProfile = caller.user.profile;
  const callerSubtotal = a.memberSubtotals.get(callerUserId) ?? 0;
  const callerWarnings = a.memberWarnings.get(callerUserId) ?? [];

  const aggregateMap = new Map<string, { dish_id: string; dish_name: string; unit_price: number; total_quantity: number; total_price: number }>();
  const items = group.basket_items.map(item => {
    const member = a.memberById.get(item.user_id)!;
    const isMe = item.user_id === callerUserId;
    const itemTotal = lineTotal(item.dish.price, item.quantity);

    const agg = aggregateMap.get(item.dish_id);
    if (agg) {
      agg.total_quantity += item.quantity;
      agg.total_price = safeAdd(agg.total_price, itemTotal);
    } else {
      aggregateMap.set(item.dish_id, {
        dish_id: item.dish_id,
        dish_name: item.dish.name,
        unit_price: item.dish.price,
        total_quantity: item.quantity,
        total_price: itemTotal
      });
    }

    const lineIssue = a.lineIssues.get(`${item.user_id}:${item.dish_id}`) ?? null;
    const memberHasBudgetIssue = (a.memberWarnings.get(item.user_id) ?? []).some(w => w.code === 'BUDGET_EXCEEDED');
    const eligible = lineIssue === null && !memberHasBudgetIssue;

    let issue_code: GroupBasketIssueCode | null = null;
    let issue_message: string | null = null;
    if (!eligible) {
      if (isMe) {
        issue_code = lineIssue ?? 'BUDGET_EXCEEDED';
        issue_message = issueMessages[issue_code];
      } else {
        issue_code = 'NEEDS_ATTENTION';
        issue_message = 'This contribution requires attention.';
      }
    }

    return {
      user_id: item.user_id,
      display_name: safeDisplayName(item.user_id, member.role),
      role: member.role,
      dish_id: item.dish_id,
      dish_name: item.dish.name,
      quantity: item.quantity,
      unit_price: item.dish.price,
      line_total: itemTotal,
      can_edit: editable && isMe,
      eligible,
      issue_code,
      issue_message
    };
  });

  const groupWarnings: GroupBasketWarning[] = [];
  if (a.restaurantClosed) {
    groupWarnings.push({ code: 'CLOSED', message: issueMessages.CLOSED });
  }
  if (a.groupOverBudget) {
    groupWarnings.push({ code: 'BUDGET_EXCEEDED', message: 'Combined group basket exceeds the group budget.' });
  }
  if (a.anyInvalidMember) {
    groupWarnings.push({ code: 'NEEDS_ATTENTION', message: 'One or more contributions require attention.' });
  }

  return {
    group_id: group.id,
    status: a.status,
    revision: group.revision,
    restaurant: { ...group.restaurant },
    group_budget: group.budget,
    remaining_group_budget: group.budget === null ? null : group.budget - a.total,
    total: a.total,
    item_count: group.basket_items.length,
    checkout_ready: a.checkoutReady,
    requires_attention: a.restaurantClosed || a.groupOverBudget || a.anyInvalidMember,
    my_summary: {
      item_count: a.memberCounts.get(callerUserId) ?? 0,
      subtotal: callerSubtotal,
      budget: callerProfile.budget,
      remaining_budget: callerProfile.budget === null ? null : callerProfile.budget - callerSubtotal,
      eligible: callerWarnings.length === 0,
      warnings: callerWarnings
    },
    member_totals: group.members.map(m => ({
      user_id: m.user_id,
      display_name: safeDisplayName(m.user_id, m.role),
      role: m.role,
      item_count: a.memberCounts.get(m.user_id) ?? 0,
      subtotal: a.memberSubtotals.get(m.user_id) ?? 0,
      eligible: (a.memberWarnings.get(m.user_id)?.length ?? 0) === 0,
      is_me: m.user_id === callerUserId
    })),
    aggregated_items: [...aggregateMap.values()].sort((x, y) => x.dish_id.localeCompare(y.dish_id)),
    items,
    warnings: groupWarnings
  };
}

export function createGroupBasketService(db: PrismaClient, clock: Clock = systemClock) {
  async function loadActiveGroupForMember(tx: Prisma.TransactionClient, id: string, userId: string) {
    const group = await tx.groupOrderSession.findUnique({
      where: { id },
      include: basketInclude
    });
    if (!group) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
    const caller = group.members.find(m => m.user_id === userId);
    if (!caller || !caller.user.profile) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
    return { group, caller, profile: caller.user.profile };
  }

  function validateMemberIncrease(
    group: LoadedBasketGroup,
    userId: string,
    profile: Profile,
    candidateDish: Dish,
    nextQuantity: number,
    priorLine: { dish: Dish; quantity: number } | undefined
  ) {
    const reason = dishBlockReason(profile, group.restaurant, candidateDish);
    if (reason) {
      throw new ApiError(reason === 'CLOSED' ? 409 : 422, reason, issueMessages[reason]);
    }

    const otherMine = group.basket_items.filter(i => i.user_id === userId && i.dish_id !== candidateDish.id);
    const otherAll = group.basket_items.filter(i => !(i.user_id === userId && i.dish_id === candidateDish.id));

    for (const line of otherMine) {
      const existingReason = dishBlockReason(profile, group.restaurant, line.dish);
      if (existingReason) {
        throw new ApiError(existingReason === 'CLOSED' ? 409 : 422, existingReason, issueMessages[existingReason]);
      }
    }

    const addedTotal = lineTotal(candidateDish.price, nextQuantity);
    const mySubtotal = otherMine.reduce((sum, i) => safeAdd(sum, lineTotal(i.dish.price, i.quantity)), addedTotal);
    if (profile.budget !== null && reviewTotal(mySubtotal, profile.budget).overBudget) {
      throw new ApiError(422, 'BUDGET_EXCEEDED', issueMessages.BUDGET_EXCEEDED);
    }

    const groupTotal = otherAll.reduce((sum, i) => safeAdd(sum, lineTotal(i.dish.price, i.quantity)), addedTotal);
    if (group.budget !== null && reviewTotal(groupTotal, group.budget).overBudget) {
      throw new ApiError(422, 'BUDGET_EXCEEDED', 'Contribution exceeds the combined group budget.');
    }

    if (!priorLine) {
      if (otherMine.length >= MAX_MEMBER_BASKET_ITEMS) {
        throw new ApiError(409, 'BASKET_LIMIT_REACHED', `You can add at most ${MAX_MEMBER_BASKET_ITEMS} dishes per group.`);
      }
      if (group.basket_items.length >= MAX_GROUP_BASKET_ITEMS) {
        throw new ApiError(409, 'BASKET_LIMIT_REACHED', `A group basket can hold at most ${MAX_GROUP_BASKET_ITEMS} contributions.`);
      }
    }
  }

  return {
    async getBasket(userId: string, rawGroupId: unknown): Promise<GroupBasketSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const now = clock();
      const group = await db.groupOrderSession.findUnique({
        where: { id },
        include: basketInclude
      });
      if (!group) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
      return toBasketSnapshot(group, userId, now);
    },

    async addItem(userId: string, rawGroupId: unknown, body: unknown): Promise<GroupBasketSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const input = addGroupBasketItemInput.parse(body);
      const result = await withUserAndGroupWrite(db, userId, id, async tx => {
        const now = clock();
        await lockGroupCatalogue(db, tx, id, input.dish_id);
        const { group, profile } = await loadActiveGroupForMember(tx, id, userId);
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }
        checkExpectedRevision(group.revision, input.expected_revision);

        const dish = await tx.dish.findUnique({ where: { id: input.dish_id } });
        if (!dish) throw new ApiError(404, 'NOT_FOUND', 'Dish not found.');
        if (dish.restaurant_id !== group.restaurant_id) {
          throw new ApiError(422, 'MENU_MISMATCH', issueMessages.MENU_MISMATCH);
        }

        const prior = group.basket_items.find(i => i.user_id === userId && i.dish_id === input.dish_id);
        const nextQuantity = (prior?.quantity ?? 0) + input.quantity;
        if (nextQuantity > maxCartQuantity) {
          throw new ApiError(400, 'INVALID_INPUT', `Contribution quantity cannot exceed ${maxCartQuantity}.`);
        }

        validateMemberIncrease(group, userId, profile, dish, nextQuantity, prior);

        await tx.groupCartItem.upsert({
          where: { group_id_user_id_dish_id: { group_id: id, user_id: userId, dish_id: input.dish_id } },
          create: { group_id: id, user_id: userId, restaurant_id: group.restaurant_id, dish_id: input.dish_id, quantity: nextQuantity },
          update: { quantity: nextQuantity }
        });
        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } },
          include: basketInclude
        });
        return toBasketSnapshot(updated, userId, now);
      });
      notifyGroupChanged(id);
      return result;
    },

    async setItemQuantity(userId: string, rawGroupId: unknown, rawDishId: unknown, body: unknown): Promise<GroupBasketSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const dish_id = dishIdSchema.parse(rawDishId);
      const input = setGroupBasketItemInput.parse(body);
      const result = await withUserAndGroupWrite(db, userId, id, async tx => {
        const now = clock();
        await lockGroupCatalogue(db, tx, id, dish_id);
        const { group, profile } = await loadActiveGroupForMember(tx, id, userId);
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }
        checkExpectedRevision(group.revision, input.expected_revision);

        const prior = group.basket_items.find(i => i.user_id === userId && i.dish_id === dish_id);
        if (!prior) throw new ApiError(404, 'NOT_FOUND', 'Contribution not found.');

        if (input.quantity === prior.quantity) {
          return { snapshot: toBasketSnapshot(group, userId, now), changed: false };
        }

        const where = { group_id_user_id_dish_id: { group_id: id, user_id: userId, dish_id } };
        if (input.quantity === 0) {
          await tx.groupCartItem.delete({ where });
        } else {
          if (input.quantity > prior.quantity) {
            validateMemberIncrease(group, userId, profile, prior.dish, input.quantity, prior);
          }
          await tx.groupCartItem.update({ where, data: { quantity: input.quantity } });
        }

        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } },
          include: basketInclude
        });
        return { snapshot: toBasketSnapshot(updated, userId, now), changed: true };
      });
      if (result.changed) notifyGroupChanged(id);
      return result.snapshot;
    },

    async removeItem(userId: string, rawGroupId: unknown, rawDishId: unknown, rawQuery: unknown): Promise<GroupBasketSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const dish_id = dishIdSchema.parse(rawDishId);
      const { expected_revision } = deleteGroupBasketItemQuery.parse(rawQuery);
      const result = await withUserAndGroupWrite(db, userId, id, async tx => {
        const now = clock();
        const { group } = await loadActiveGroupForMember(tx, id, userId);
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }
        checkExpectedRevision(group.revision, expected_revision);

        const prior = group.basket_items.find(i => i.user_id === userId && i.dish_id === dish_id);
        if (!prior) throw new ApiError(404, 'NOT_FOUND', 'Contribution not found.');

        await tx.groupCartItem.delete({
          where: { group_id_user_id_dish_id: { group_id: id, user_id: userId, dish_id } }
        });
        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } },
          include: basketInclude
        });
        return toBasketSnapshot(updated, userId, now);
      });
      notifyGroupChanged(id);
      return result;
    },

    async clearOwnItems(userId: string, rawGroupId: unknown, body: unknown): Promise<GroupBasketSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const { expected_revision } = clearGroupBasketInput.parse(body);
      const result = await withUserAndGroupWrite(db, userId, id, async tx => {
        const now = clock();
        const { group } = await loadActiveGroupForMember(tx, id, userId);
        if (await materializeExpiryIfNeeded(tx, group, now)) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }
        if (group.status !== 'OPEN') {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open.');
        }
        checkExpectedRevision(group.revision, expected_revision);

        const deleted = await tx.groupCartItem.deleteMany({
          where: { group_id: id, user_id: userId }
        });
        if (deleted.count === 0) {
          return { snapshot: toBasketSnapshot(group, userId, now), changed: false };
        }

        const updated = await tx.groupOrderSession.update({
          where: { id },
          data: { revision: { increment: 1 } },
          include: basketInclude
        });
        return { snapshot: toBasketSnapshot(updated, userId, now), changed: true };
      });
      if (result.changed) notifyGroupChanged(id);
      return result.snapshot;
    }
  };
}

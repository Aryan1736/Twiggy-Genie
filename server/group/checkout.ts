import {
  groupCheckoutInput,
  groupId as groupIdSchema,
  groupPreviewInput,
  type GroupConfirmationRequired,
  type GroupOrderSnapshot,
  type GroupPreviewSnapshot
} from '../../shared/group.ts';
import {
  checkConfirmationWindow,
  confirmationTtl,
  resolveDeliveryAddress,
  stalePreview
} from '../commerce/checkout.ts';
import { scheduleOrder, systemClock, type Clock } from '../commerce/lifecycle.ts';
import { advanceOrder, cancelOrder, notifyOrderChanged } from '../commerce/orders.ts';
import { createCredential, digest } from '../credentials.ts';
import { databaseSchema } from '../db.ts';
import { etaMinutes, reviewTotal } from '../domain/policy.ts';
import { ApiError } from '../errors.ts';
import { Prisma, type PrismaClient } from '../generated/prisma/client.ts';
import { assessGroupBasketForCheckout } from './basket.ts';
import { notifyGroupChanged, withMultiUserAndGroupWrite, withUserAndGroupWrite } from './transaction.ts';

type CatalogueVersion = { dish_id: string; dish_version: string; restaurant_version: string };

const groupOrderInclude = {
  items: { orderBy: { dish_id: 'asc' } },
  contributions: { orderBy: [{ dish_id: 'asc' }, { user_id: 'asc' }] },
  events: { orderBy: { status: 'asc' } }
} satisfies Prisma.OrderInclude;

type LoadedGroupOrder = Prisma.OrderGetPayload<{ include: typeof groupOrderInclude }>;

function displayLabel(userId: string, role: 'HOST' | 'PARTICIPANT') {
  if (role === 'HOST') return 'Host';
  return 'Member ' + userId.replaceAll('-', '').slice(0, 6).toUpperCase();
}

function lockGroupCheckoutCatalogue(db: PrismaClient, tx: Prisma.TransactionClient, groupId: string) {
  const schema = Prisma.raw('"' + databaseSchema(db).replaceAll('"', '""') + '"');
  return tx.$queryRaw<CatalogueVersion[]>`
    SELECT d.id AS dish_id, d.xmin::text AS dish_version, r.xmin::text AS restaurant_version
    FROM ${schema}."Dish" d
    JOIN ${schema}."Restaurant" r ON r.id = d.restaurant_id
    WHERE d.id IN (SELECT g.dish_id FROM ${schema}."GroupCartItem" g WHERE g.group_id = ${groupId}::uuid)
    ORDER BY d.id
    FOR SHARE OF r, d`;
}

function toGroupOrderSnapshot(order: LoadedGroupOrder, isHost: boolean): GroupOrderSnapshot {
  if (!order.group_id) throw new ApiError(404, 'NOT_FOUND', 'Group order not found.');
  return {
    id: order.id,
    group_id: order.group_id,
    status: order.status,
    simulated: true,
    restaurant_id: order.restaurant_id,
    restaurant_name: order.restaurant_name,
    city: order.city,
    ...(isHost ? { address: order.address } : {}),
    total: Number(order.total),
    budget: order.budget,
    eta_minutes: order.eta_minutes,
    created_at: order.created_at.toISOString(),
    estimated_delivery_at: order.estimated_delivery_at.toISOString(),
    ...(order.cancelled_at ? { cancelled_at: order.cancelled_at.toISOString() } : {}),
    items: order.items.map(({ dish_id, name, quantity, unit_price }) => ({
      dish_id, name, quantity, unit_price, line_total: unit_price * quantity
    })),
    contributions: order.contributions.map(c => ({
      user_id: c.user_id,
      display_label: c.display_label,
      dish_id: c.dish_id,
      dish_name: c.dish_name,
      quantity: c.quantity,
      unit_price: c.unit_price,
      line_total: c.unit_price * c.quantity
    })),
    events: order.events.map(({ status, occurred_at }) => ({ status, occurred_at: occurred_at.toISOString() }))
  };
}

export function createGroupCheckoutService(db: PrismaClient, clock: Clock = systemClock) {
  async function validateGroupCheckout(
    tx: Prisma.TransactionClient,
    groupId: string,
    hostUserId: string,
    now: Date
  ) {
    const assessment = await assessGroupBasketForCheckout(tx, groupId, now);
    if (assessment.host_id !== hostUserId) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the group host can perform checkout.');
    }

    const group = await tx.groupOrderSession.findUnique({
      where: { id: groupId },
      include: {
        restaurant: true,
        members: { where: { status: 'ACTIVE' }, orderBy: { user_id: 'asc' }, include: { user: { include: { profile: true } } } },
        basket_items: { orderBy: [{ dish_id: 'asc' }, { user_id: 'asc' }], include: { dish: true } }
      }
    });
    if (!group) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');

    const hostMember = group.members.find(m => m.user_id === hostUserId);
    if (!hostMember || hostMember.role !== 'HOST' || !hostMember.user.profile) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the active group host can perform checkout.');
    }

    if (group.status === 'OPEN' && group.expires_at <= now) {
      await tx.groupOrderSession.update({
        where: { id: groupId },
        data: { status: 'EXPIRED', revision: { increment: 1 } }
      });
      throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
    }
    if (group.status !== 'OPEN') {
      throw new ApiError(409, 'GROUP_CLOSED', 'Group is no longer open for checkout.');
    }
    if (assessment.is_empty) {
      throw new ApiError(409, 'EMPTY_CART', 'Add at least one dish before previewing checkout.');
    }
    if (!assessment.restaurant_is_open) {
      throw new ApiError(409, 'CLOSED', 'Restaurant is closed.');
    }
    const hostProfile = hostMember.user.profile;
    if (hostProfile.city !== group.restaurant.city) {
      throw new ApiError(422, 'OUTSIDE_CITY', 'Group restaurant is outside the host delivery city.');
    }
    if (assessment.has_invalid_contributions) {
      throw new ApiError(422, 'NEEDS_ATTENTION', 'One or more contributions require attention before checkout.');
    }
    if (assessment.group_over_budget) {
      throw new ApiError(422, 'BUDGET_EXCEEDED', 'Combined group basket exceeds the group budget.');
    }

    const address = await resolveDeliveryAddress(tx, hostProfile);
    const catalogue = await lockGroupCheckoutCatalogue(db, tx, groupId);

    const prepMinutes = Math.max(...group.basket_items.map(i => i.dish.prep_minutes));
    const eta_minutes = etaMinutes(group.restaurant, hostProfile, prepMinutes);
    const confirmations = reviewTotal(assessment.total, group.budget ?? undefined).confirmationsRequired;

    const memberRoleMap = new Map(group.members.map(m => [m.user_id, m.role]));
    const contributions = group.basket_items.map(item => ({
      user_id: item.user_id,
      display_label: displayLabel(item.user_id, memberRoleMap.get(item.user_id) ?? 'PARTICIPANT'),
      dish_id: item.dish_id,
      dish_name: item.dish.name,
      quantity: item.quantity,
      unit_price: item.dish.price,
      line_total: item.dish.price * item.quantity
    }));

    const snapshot = digest(JSON.stringify({
      checkout_format: 'group_v1',
      group_id: group.id,
      host_id: hostUserId,
      group_revision: group.revision,
      group_budget: group.budget,
      restaurant_id: group.restaurant_id,
      restaurant_is_open: group.restaurant.is_open,
      host_profile_revision: hostProfile.revision,
      delivery: {
        city: hostProfile.city,
        address,
        lat: hostProfile.lat,
        lng: hostProfile.lng,
        coordinate_source: hostProfile.coordinate_source
      },
      members: group.members.map(m => ({
        user_id: m.user_id,
        role: m.role,
        profile_revision: m.user.profile?.revision ?? 0,
        diet: m.user.profile?.diet,
        allergens: [...(m.user.profile?.allergens ?? [])].sort(),
        budget: m.user.profile?.budget
      })),
      contributions: contributions.map(c => ({
        user_id: c.user_id,
        dish_id: c.dish_id,
        quantity: c.quantity,
        unit_price: c.unit_price
      })),
      catalogue
    }));

    return {
      group,
      hostProfile,
      address,
      total: assessment.total,
      eta_minutes,
      prepMinutes,
      confirmations,
      contributions,
      snapshot
    };
  }

  return {
    async previewGroupOrder(hostUserId: string, rawGroupId: unknown, body: unknown): Promise<GroupPreviewSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      groupPreviewInput.parse(body);

      const preview = await withMultiUserAndGroupWrite(db, id, async tx => {
        const now = clock();
        const checked = await validateGroupCheckout(tx, id, hostUserId, now);
        const credential = createCredential(confirmationTtl, now);

        await tx.groupCheckoutConfirmation.create({
          data: {
            digest: credential.data.digest,
            group_id: id,
            host_id: hostUserId,
            group_revision: checked.group.revision,
            snapshot: checked.snapshot,
            stage: 1,
            created_at: now,
            expires_at: credential.data.expires_at
          }
        });

        const { id: rId, name, city, cuisine, rating, price_band, is_open } = checked.group.restaurant;
        return {
          group_id: id,
          group_revision: checked.group.revision,
          restaurant: { id: rId, name, city, cuisine, rating, price_band, is_open },
          address: checked.address,
          simulated: true as const,
          total: checked.total,
          group_budget: checked.group.budget,
          eta_minutes: checked.eta_minutes,
          confirmation_id: credential.raw,
          expires_at: credential.data.expires_at.toISOString(),
          confirmations_required: checked.confirmations as 1 | 2,
          approval_step: 1 as const,
          contributions: checked.contributions
        };
      });

      return preview;
    },

    async placeGroupOrder(
      hostUserId: string,
      rawGroupId: unknown,
      body: unknown
    ): Promise<GroupOrderSnapshot | GroupConfirmationRequired> {
      const id = groupIdSchema.parse(rawGroupId);
      const { confirmation_id } = groupCheckoutInput.parse(body);
      const presentedDigest = digest(confirmation_id);

      const outcome = await withMultiUserAndGroupWrite(db, id, async tx => {
        const startedAt = clock();
        const groupMeta = await tx.groupOrderSession.findUnique({
          where: { id },
          include: { members: { where: { status: 'ACTIVE', user_id: hostUserId } } }
        });
        if (!groupMeta || groupMeta.members.length === 0) {
          throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
        }
        if (groupMeta.host_id !== hostUserId || groupMeta.members[0].role !== 'HOST') {
          throw new ApiError(403, 'FORBIDDEN', 'Only the group host can place a group order.');
        }

        const confirmation = await tx.groupCheckoutConfirmation.findUnique({
          where: { digest: presentedDigest }
        });
        if (!confirmation || confirmation.group_id !== id || confirmation.host_id !== hostUserId) {
          throw new ApiError(404, 'NOT_FOUND', 'Confirmation not found.');
        }

        if (confirmation.consumed_at) {
          throw new ApiError(
            409,
            'PREVIEW_USED',
            'Confirmation has already been used.',
            confirmation.order_id ? { order_id: confirmation.order_id } : undefined
          );
        }
        checkConfirmationWindow(confirmation, startedAt);

        const existingOrder = await tx.order.findUnique({ where: { group_id: id }, select: { id: true } });
        if (existingOrder) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group order has already been placed.');
        }

        const checked = await validateGroupCheckout(tx, id, hostUserId, startedAt);
        if (checked.group.revision !== confirmation.group_revision || checked.snapshot !== confirmation.snapshot) {
          throw stalePreview();
        }

        const now = clock();
        checkConfirmationWindow(confirmation, now);
        if (checked.group.expires_at <= now) {
          throw new ApiError(409, 'GROUP_CLOSED', 'Group has expired.');
        }

        if (checked.confirmations === 2 && confirmation.stage === 1) {
          const next = createCredential(confirmationTtl, now);
          await tx.groupCheckoutConfirmation.update({
            where: { digest: confirmation.digest },
            data: { consumed_at: now }
          });
          await tx.groupCheckoutConfirmation.create({
            data: {
              digest: next.data.digest,
              group_id: id,
              host_id: hostUserId,
              group_revision: checked.group.revision,
              snapshot: checked.snapshot,
              stage: 2,
              parent_digest: confirmation.digest,
              created_at: now,
              expires_at: confirmation.expires_at
            }
          });
          return {
            kind: 'challenge' as const,
            data: {
              status: 'CONFIRMATION_REQUIRED' as const,
              group_id: id,
              confirmation_id: next.raw,
              approval_step: 2 as const,
              confirmations_required: 2 as const,
              expires_at: confirmation.expires_at.toISOString(),
              total: checked.total
            }
          };
        }

        if (checked.confirmations !== confirmation.stage) {
          throw stalePreview();
        }

        // Aggregate OrderItems by dish_id; preserve immutable per-member rows in GroupOrderContribution.
        const aggMap = new Map<string, { dish_id: string; name: string; quantity: number; unit_price: number }>();
        for (const c of checked.contributions) {
          const prev = aggMap.get(c.dish_id);
          if (prev) prev.quantity += c.quantity;
          else aggMap.set(c.dish_id, { dish_id: c.dish_id, name: c.dish_name, quantity: c.quantity, unit_price: c.unit_price });
        }

        const order = await tx.order.create({
          data: {
            user_id: hostUserId,
            group_id: id,
            restaurant_id: checked.group.restaurant_id,
            restaurant_name: checked.group.restaurant.name,
            city: checked.hostProfile.city,
            address: checked.address,
            lat: checked.hostProfile.lat,
            lng: checked.hostProfile.lng,
            coordinate_source: checked.hostProfile.coordinate_source,
            diet: checked.hostProfile.diet,
            allergens: checked.hostProfile.allergens,
            budget: checked.group.budget,
            total: BigInt(checked.total),
            eta_minutes: checked.eta_minutes,
            status: 'PLACED',
            created_at: now,
            ...scheduleOrder(now, checked.prepMinutes, checked.eta_minutes),
            items: { createMany: { data: [...aggMap.values()] } },
            contributions: {
              createMany: {
                data: checked.contributions.map(c => ({
                  user_id: c.user_id,
                  dish_id: c.dish_id,
                  dish_name: c.dish_name,
                  quantity: c.quantity,
                  unit_price: c.unit_price,
                  display_label: c.display_label
                }))
              }
            },
            events: { create: { status: 'PLACED', occurred_at: now } }
          },
          include: groupOrderInclude
        });

        await tx.groupCheckoutConfirmation.update({
          where: { digest: confirmation.digest },
          data: { consumed_at: now, order_id: order.id }
        });
        await tx.groupInvitation.updateMany({
          where: { group_id: id, revoked_at: null, expires_at: { gt: now } },
          data: { revoked_at: now }
        });
        await tx.groupCartItem.deleteMany({ where: { group_id: id } });
        await tx.groupOrderSession.update({
          where: { id },
          data: { status: 'PLACED', revision: { increment: 1 } }
        });

        return { kind: 'order' as const, data: toGroupOrderSnapshot(order, true) };
      });

      if (outcome.kind === 'order') {
        notifyGroupChanged(id);
      }
      return outcome.data;
    },

    async getGroupOrder(userId: string, rawGroupId: unknown): Promise<GroupOrderSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const result = await withUserAndGroupWrite(db, userId, id, async tx => {
        const group = await tx.groupOrderSession.findUnique({
          where: { id },
          select: {
            host_id: true,
            members: { where: { status: 'ACTIVE', user_id: userId }, select: { role: true } },
            order: { select: { id: true } }
          }
        });
        if (!group || group.members.length === 0) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
        if (!group.order) throw new ApiError(404, 'NOT_FOUND', 'No order has been placed for this group.');

        const { order, advanced } = await advanceOrder(db, tx, group.host_id, group.order.id, clock, groupOrderInclude);
        const isHost = group.host_id === userId && group.members[0].role === 'HOST';
        return { snapshot: toGroupOrderSnapshot(order, isHost), advanced };
      });
      if (result.advanced) notifyOrderChanged(result.snapshot.id);
      return result.snapshot;
    },

    async cancelGroupOrder(userId: string, rawGroupId: unknown): Promise<GroupOrderSnapshot> {
      const id = groupIdSchema.parse(rawGroupId);
      const group = await db.groupOrderSession.findUnique({
        where: { id },
        include: {
          members: { where: { status: 'ACTIVE', user_id: userId } },
          order: { select: { id: true } }
        }
      });
      if (!group || group.members.length === 0) throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
      if (group.host_id !== userId || group.members[0].role !== 'HOST') {
        throw new ApiError(403, 'FORBIDDEN', 'Only the group host can cancel the group order.');
      }
      if (!group.order) throw new ApiError(404, 'NOT_FOUND', 'No order has been placed for this group.');

      await cancelOrder(db, userId, group.order.id, clock);
      notifyGroupChanged(id);
      return this.getGroupOrder(userId, id);
    }
  };
}

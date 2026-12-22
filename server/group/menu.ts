import { groupId as groupIdSchema } from '../../shared/group.ts';
import { canonicalAllergen, dietAllows, isKnownAllergen } from '../domain/policy.ts';
import { ApiError } from '../errors.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';

/**
 * Group-scoped menu endpoint (P13-D).
 * Verifies active group membership, scopes strictly to the group's selected restaurant,
 * applies the caller's saved diet & allergen exclusions, and omits OUTSIDE_CITY
 * because the host selects the delivery restaurant for the group.
 * Personal GET /api/restaurants/:id/menu and MCP tools remain unchanged.
 */
export async function getGroupMenu(db: PrismaClient, userId: string, rawGroupId: unknown) {
  const id = groupIdSchema.parse(rawGroupId);
  const group = await db.groupOrderSession.findUnique({
    where: { id },
    select: {
      restaurant: {
        select: {
          id: true, name: true, city: true, cuisine: true,
          rating: true, price_band: true, is_open: true,
          dishes: { orderBy: { id: 'asc' } }
        }
      },
      members: {
        where: { user_id: userId, status: 'ACTIVE' },
        select: { user: { select: { profile: { select: { diet: true, allergens: true } } } } }
      }
    }
  });
  if (!group || group.members.length === 0) {
    throw new ApiError(404, 'NOT_FOUND', 'Group not found.');
  }
  const profile = group.members[0].user.profile;
  if (!profile) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }

  const avoid = profile.allergens.map(canonicalAllergen);
  const avoidUnknown = avoid.some(a => !isKnownAllergen(a));

  const { dishes, ...restaurant } = group.restaurant;
  const eligible = avoidUnknown
    ? []
    : dishes.filter(dish => {
      if (!dietAllows(profile.diet, dish)) return false;
      const listed = dish.allergens.map(canonicalAllergen);
      if (listed.some(a => !isKnownAllergen(a))) return false;
      return !avoid.some(a => listed.includes(a));
    }).map(({ id: dId, restaurant_id, name, veg_type, jain_friendly, allergens, price, prep_minutes, rating, spice_level }) => ({
      id: dId, restaurant_id, name, veg_type, jain_friendly, allergens, price, prep_minutes, rating, spice_level
    }));

  return { restaurant, dishes: eligible };
}

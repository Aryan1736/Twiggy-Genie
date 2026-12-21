import { menuQuery, searchQuery, type MenuQuery } from '../../shared/commerce.ts';
import { restaurantId } from '../../shared/http.ts';
import { blockReason, dietAllows, distanceKm, etaMinutes, restaurantForAgent } from '../domain/policy.ts';
import { ApiError, unauthenticated } from '../errors.ts';
import type { Dish, PrismaClient, Profile, Restaurant } from '../generated/prisma/client.ts';

export const restaurantFields = {
  id: true, name: true, city: true, cuisine: true, rating: true,
  is_open: true, price_band: true, lat: true, lng: true
} as const;
export type CommerceRestaurant = Pick<Restaurant, keyof typeof restaurantFields>;

// The fixed catalogue has 20 restaurants per city and 25 dishes per restaurant.
// Fail explicitly if a future import exceeds the bounded discovery path.
const restaurantCap = 100;
const menuCap = 100;

function normalized(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function matchesTerm(value: string, term?: string) {
  if (term === undefined) return true;
  const phrase = normalized(term);
  return phrase.length > 0 && ` ${normalized(value)} `.includes(` ${phrase} `);
}

export function dishDto(dish: Dish, restaurant: CommerceRestaurant, profile: Profile) {
  const { id, restaurant_id, name, veg_type, jain_friendly, allergens, price, prep_minutes, rating, spice_level } = dish;
  return { id, restaurant_id, name, veg_type, jain_friendly, allergens, price, prep_minutes,
    rating, spice_level, eta_minutes: etaMinutes(restaurant, profile, prep_minutes) };
}

function dishPriceLimit(profile: Profile, filters: MenuQuery) {
  return Math.min(filters.budget ?? profile.budget ?? Infinity, filters.max_price ?? Infinity);
}

function matchesRestaurant(restaurant: CommerceRestaurant, profile: Profile, filters: MenuQuery) {
  return (filters.city === undefined || filters.city === restaurant.city) &&
    matchesTerm(restaurant.cuisine, filters.cuisine) &&
    matchesTerm(restaurant.name, filters.restaurant_name) &&
    restaurant.rating >= (filters.min_rating ?? 0) &&
    distanceKm(restaurant, profile) <= (filters.max_distance_km ?? Infinity);
}

function eligibleDishes(dishes: Dish[], restaurant: CommerceRestaurant, profile: Profile, filters: MenuQuery) {
  const restaurantMatches = matchesTerm(restaurant.name, filters.query);
  return dishes
    .filter(dish => matchesTerm(dish.name, filters.dish_name) &&
      (restaurantMatches || matchesTerm(dish.name, filters.query)) &&
      !blockReason(profile, restaurant, dish, filters.exclude_allergens) &&
      (filters.diet === undefined || dietAllows(filters.diet, dish)))
    .map(dish => dishDto(dish, restaurant, profile))
    .filter(dish => dish.eta_minutes <= (filters.max_eta_minutes ?? Infinity));
}

async function readMenus(db: PrismaClient, ids: string[], profile: Profile, filters: MenuQuery) {
  const menus = new Map<string, Dish[]>();
  if (!ids.length) return menus;
  const limit = dishPriceLimit(profile, filters);
  const dishes = await db.dish.findMany({
    where: {
      restaurant_id: { in: ids },
      price: Number.isFinite(limit) ? { lte: limit } : undefined,
      spice_level: { gte: filters.min_spice }
    },
    orderBy: { id: 'asc' },
    take: ids.length * menuCap + 1
  });
  for (const dish of dishes) {
    const menu = menus.get(dish.restaurant_id) ?? [];
    if (menu.length === menuCap) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Catalogue menu limit exceeded.');
    menu.push(dish);
    menus.set(dish.restaurant_id, menu);
  }
  return menus;
}

async function readProfile(db: PrismaClient, userId: string) {
  const profile = await db.profile.findUnique({ where: { user_id: userId } });
  if (!profile) throw unauthenticated();
  return profile;
}

export async function searchRestaurants(db: PrismaClient, userId: string, input: unknown) {
  const filters = searchQuery.parse(input);
  const { page, limit } = filters;
  const profile = await readProfile(db, userId);
  const city = filters.city ?? profile.city;
  if (city !== profile.city) return { restaurants: [], page, limit, total: 0 };
  const candidates = await db.restaurant.findMany({
    where: { city, is_open: true, rating: { gte: filters.min_rating } },
    select: restaurantFields,
    orderBy: { id: 'asc' },
    take: restaurantCap + 1
  });
  if (candidates.length > restaurantCap) {
    throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Catalogue city limit exceeded.');
  }
  const matchingRestaurants = candidates.filter(restaurant => matchesRestaurant(restaurant, profile, filters));
  const menus = await readMenus(db, matchingRestaurants.map(restaurant => restaurant.id), profile, filters);
  const matches = matchingRestaurants.flatMap(restaurant => {
    const dishes = eligibleDishes(menus.get(restaurant.id) ?? [], restaurant, profile, filters);
    if (!dishes.length) return [];
    return [{ ...restaurantForAgent(restaurant), dishes,
      eta_minutes: Math.min(...dishes.map(dish => dish.eta_minutes)),
      distance_km: Number(distanceKm(restaurant, profile).toFixed(3)) }];
  });
  matches.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.id.localeCompare(b.id));
  return { restaurants: matches.slice((page - 1) * limit, page * limit), page, limit, total: matches.length };
}

export async function getMenu(db: PrismaClient, userId: string, id: unknown, input: unknown) {
  const restaurant_id = restaurantId.parse(id);
  const filters = menuQuery.parse(input);
  const profile = await readProfile(db, userId);
  const restaurant = await db.restaurant.findUnique({
    where: { id: restaurant_id }, select: restaurantFields
  });
  if (!restaurant) throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found.');
  if (restaurant.city !== profile.city) throw new ApiError(422, 'OUTSIDE_CITY', 'Restaurant is outside your city.');
  if (!restaurant.is_open) throw new ApiError(409, 'CLOSED', 'Restaurant is closed.');
  const menus = await readMenus(db, matchesRestaurant(restaurant, profile, filters) ? [restaurant_id] : [], profile, filters);
  const dishes = eligibleDishes(menus.get(restaurant_id) ?? [], restaurant, profile, filters);
  return { restaurant: restaurantForAgent(restaurant), dishes };
}

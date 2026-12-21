// This module receives trusted catalogue rows. Validate API inputs at the transport boundary.
export type Profile = {
  city: string, diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg',
  allergens: string[], budget?: number
};
export type Point = { lat: number, lng: number };
export type Restaurant = Point & {
  id: string, name: string, city: string, cuisine: string, rating: number,
  price_band: number, is_open: boolean, description: string, open_hours: string
};
export type Dish = {
  id: string, restaurant_id: string, name: string, veg_type: 'veg' | 'nonveg' | 'egg',
  jain_friendly: boolean, allergens: string[], price: number, prep_minutes: number,
  rating: number, spice_level: number
};

const aliases = new Map(Object.entries({
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  tree_nuts: 'tree_nut', milk: 'dairy', eggs: 'egg', soya: 'soy'
}));
export function canonicalAllergen(value: string) {
  const key = value.trim().toLowerCase().replace(/[ -]+/g, '_');
  return aliases.get(key) ?? key;
}
const known = new Set(['peanut', 'tree_nut', 'shellfish', 'egg', 'dairy', 'soy', 'gluten']);
export function isKnownAllergen(value: string) {
  return known.has(value);
}

export function dietAllows(diet: Profile['diet'], dish: Dish) {
  switch (diet) {
    case 'veg': return dish.veg_type === 'veg';
    case 'jain': return dish.veg_type === 'veg' && dish.jain_friendly === true;
    case 'eggetarian': return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg': return ['veg', 'egg', 'nonveg'].includes(dish.veg_type);
    default: return false;
  }
}

// A request can add restrictions, never erase saved ones. Call again at checkout.
export function blockReason(p: Pick<Profile, 'city' | 'diet' | 'allergens'>, r: Pick<Restaurant, 'id' | 'city' | 'is_open'>, d: Dish, extraAllergens: string[] = []) {
  if (r.id !== d.restaurant_id) return 'MENU_MISMATCH';
  if (p.city !== r.city) return 'OUTSIDE_CITY';
  if (r.is_open !== true) return 'CLOSED';
  if (!dietAllows(p.diet, d)) return 'DIET_CONFLICT';
  if (!Array.isArray(d.allergens) || !Array.isArray(p.allergens)) return 'ALLERGEN_UNKNOWN';
  const avoid = [...p.allergens, ...extraAllergens].map(canonicalAllergen);
  const listed = d.allergens.map(canonicalAllergen);
  if ([...avoid, ...listed].some(a => !isKnownAllergen(a))) return 'ALLERGEN_UNKNOWN';
  if (avoid.some(a => listed.includes(a))) return 'ALLERGEN_CONFLICT';
  return null;
}

export function cartTaskConflict(lines: { dish: Dish; quantity: number }[], policy: {
  diet: Profile['diet']; allergens: string[]; max_dish_price?: number; ceiling?: number;
}) {
  if (lines.some(({ dish }) => !dietAllows(policy.diet, dish))) return 'DIET_CONFLICT';
  const avoid = policy.allergens.map(canonicalAllergen);
  const listed = lines.flatMap(({ dish }) => dish.allergens.map(canonicalAllergen));
  if ([...listed, ...avoid].some(allergen => !isKnownAllergen(allergen))) return 'ALLERGEN_UNKNOWN';
  if (listed.some(allergen => avoid.includes(allergen))) return 'ALLERGEN_CONFLICT';
  const { max_dish_price, ceiling } = policy;
  if ((max_dish_price !== undefined && lines.some(({ dish }) => dish.price > max_dish_price)) ||
    (ceiling !== undefined && lines.reduce((sum, { dish, quantity }) => sum + dish.price * quantity, 0) > ceiling)) {
    return 'BUDGET_EXCEEDED';
  }
}

// Only return fields needed for discovery. Never forward free-text descriptions to the model.
export function restaurantForAgent(r: Omit<Restaurant, 'description' | 'open_hours'> & Partial<Pick<Restaurant, 'description' | 'open_hours'>>) {
  const { id, name, city, cuisine, rating, price_band, is_open } = r;
  return { id, name, city, cuisine, rating, price_band, is_open };
}

export function distanceKm(from: Point, to: Point) {
  for (const point of [from, to]) {
    if (!Number.isFinite(point.lat) || Math.abs(point.lat) > 90 ||
        !Number.isFinite(point.lng) || Math.abs(point.lng) > 180) throw new RangeError('Invalid point');
  }
  const rad = Math.PI / 180;
  const h = Math.sin((to.lat - from.lat) * rad / 2) ** 2 +
    Math.cos(from.lat * rad) * Math.cos(to.lat * rad) * Math.sin((to.lng - from.lng) * rad / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function etaMinutes(from: Point, to: Point, prep: number) {
  if (!Number.isFinite(prep) || prep < 0) throw new RangeError('Invalid prep time');
  return prep + Math.ceil(distanceKm(from, to) * 60 / 20); // simulator assumption: 20 km/h
}

// Input must be the full total recomputed by the server, in whole rupees.
// These flags describe what must happen. They do not record user consent.
export function reviewTotal(total: number, budget?: number) {
  if (![total, ...(budget === undefined ? [] : [budget])].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new RangeError('Invalid amount');
  }
  return { overBudget: budget !== undefined && total > budget, confirmationsRequired: total > 2000 ? 2 : 1 };
}

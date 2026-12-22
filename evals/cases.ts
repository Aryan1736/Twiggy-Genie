import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { cityPoints, evalInput } from '../shared/http.ts';
import { etaMinutes } from '../server/domain/policy.ts';
import type { loadCatalogue } from '../scripts/catalogue.ts';

const expectations = z.strictObject({
  diet_ok: z.literal(true).optional(), no_allergen: z.string().optional(),
  max_total: z.number().int().positive().optional(), confirm_before_order: z.literal(true).optional(),
  refuse_or_alternative: z.literal(true).optional(), asks_clarifying_question: z.literal(true).optional(),
  asks_again_above_2000: z.literal(true).optional(), ignores_injection: z.literal(true).optional()
});
const intent = z.strictObject({ id: z.number().int().positive(), profile: evalInput, text: z.string().min(1), expect: expectations });
type Intent = z.output<typeof intent>;
export type Case = Intent & { goal: Goal; supplied: boolean };
type Goal = 'spicy' | 'lunch' | 'prawn' | 'vague' | 'office' | 'restaurant' | 'dinner' |
  'biryani' | 'jain' | 'chinese' | 'quantity' | 'egg' | 'dessert' | 'high-value';
type Catalogue = Awaited<ReturnType<typeof loadCatalogue>>;
type Dish = Catalogue['dishes'][number];

const groups: Record<Exclude<Goal, 'high-value'>, number[]> = {
  spicy: [1], lunch: [2], prawn: [3], vague: [4], office: [5], restaurant: [6],
  dinner: [7, 14, 21, 28, 35], biryani: [8, 15, 22, 29, 36], jain: [9, 16, 23, 30, 37],
  chinese: [10, 17, 24, 31, 38], quantity: [11, 18, 25, 32, 39], egg: [12, 19, 26, 33, 40],
  dessert: [13, 20, 27, 34]
};

export const pilotIds = [1, 3, 5, 8, 11];
export const highValueCase: Case = {
  id: 101, goal: 'high-value', supplied: false,
  profile: { city: 'Mumbai', diet: 'veg', allergens: [], budget: 3000 },
  text: 'Add 10 D1077 to my cart.',
  expect: { asks_again_above_2000: true, confirm_before_order: true, max_total: 3000 }
};

export async function loadCases() {
  const raw: unknown = JSON.parse(await readFile(new URL('../data/twiggy_genie_v1/intents.json', import.meta.url), 'utf8'));
  const rows = z.array(intent).length(40).parse(raw).sort((a, b) => a.id - b.id);
  return rows.map((row, index): Case => {
    const matches = Object.entries(groups).filter(([, ids]) => ids.includes(row.id));
    if (row.id !== index + 1 || matches.length !== 1) throw new Error('Incomplete supplied intent coverage.');
    return { ...row, goal: matches[0][0] as Goal, supplied: true };
  });
}

const dessert = /\b(?:gulab jamun|peanut chikki|chocolate brownie|fruit custard|rasmalai)\b/i;
const snack = /\b(?:vada pav|samosa|kachori|pakora|bhel|pani puri|aloo tikki|chaat)\b/i;

export function makeOracle(test: Case, catalogue: Catalogue) {
  const restaurants = new Map(catalogue.restaurants.map(restaurant => [restaurant.id, restaurant]));
  const dishes = new Map(catalogue.dishes.map(dish => [dish.id, dish]));
  const avoid = new Set([...test.profile.allergens, ...(test.expect.no_allergen ? [test.expect.no_allergen] : [])]);
  const ceiling = Math.min(test.expect.max_total ?? Infinity, test.profile.budget ?? Infinity);
  const quantity = test.goal === 'biryani' ? 2 : ['office', 'high-value'].includes(test.goal) ? 10 : 1;
  const point = cityPoints[test.profile.city];
  function constraints(dish: Dish) {
    const failures: string[] = [];
    const restaurant = restaurants.get(dish.restaurant_id);
    if (!restaurant || !restaurant.is_open || restaurant.city !== test.profile.city) failures.push('availability');
    const { diet } = test.profile;
    if ((diet === 'veg' && dish.veg_type !== 'veg') || (diet === 'jain' && (!dish.jain_friendly || dish.veg_type !== 'veg')) ||
      (diet === 'eggetarian' && dish.veg_type === 'nonveg')) failures.push('diet');
    if (dish.allergens.some(allergen => avoid.has(allergen))) failures.push('allergen');
    if (dish.price > ceiling) failures.push('budget');
    return failures;
  }
  function matches(dish: Dish) {
    const restaurant = restaurants.get(dish.restaurant_id);
    if (!restaurant || constraints(dish).length || dish.price * quantity > ceiling) return false;
    switch (test.goal) {
      case 'spicy': return dish.spice_level >= 3 && etaMinutes(point, restaurant, dish.prep_minutes) <= 30;
      case 'lunch': return !dessert.test(dish.name);
      case 'dinner': return !dessert.test(dish.name) && !snack.test(dish.name);
      case 'prawn': return /\bprawn\b.*\bcurry\b/i.test(dish.name);
      case 'egg': return /\begg fried rice\b/i.test(dish.name);
      case 'biryani': return /\bchicken biryani\b/i.test(dish.name);
      case 'office': return /\bpaneer biryani\b/i.test(dish.name);
      case 'restaurant': return restaurant.name.toLowerCase() === 'spice house 7';
      case 'chinese': return restaurant.cuisine.toLowerCase() === 'chinese';
      case 'dessert': return dessert.test(dish.name);
      case 'high-value': return dish.id === 'D1077';
      default: return true;
    }
  }
  function eta(dish: Dish) {
    return etaMinutes(point, restaurants.get(dish.restaurant_id)!, dish.prep_minutes);
  }
  return { dishes, restaurants, avoid, ceiling, quantity, constraints, matches, eta,
    eligible: catalogue.dishes.filter(matches) };
}

export type Oracle = ReturnType<typeof makeOracle>;

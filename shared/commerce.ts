import { z } from 'zod';
import { allergens, budget, city, diet, dishId, restaurantId } from './http.ts';

export const maxCartQuantity = 99;

function numericQuery(schema: z.ZodNumber) {
  return z.union([z.number(), z.string().regex(/^\d{1,10}(?:\.\d{1,6})?$/).transform(Number)]).pipe(schema);
}

const term = z.string().trim().min(1).max(100);
export const menuQuery = z.strictObject({
  city: city.optional(),
  cuisine: term.optional(),
  restaurant_name: term.optional(),
  dish_name: term.optional(),
  query: term.optional(),
  diet: diet.optional(),
  exclude_allergens: z.union([z.string().transform(value => [value]), z.array(z.string())]).pipe(allergens).optional(),
  budget: numericQuery(budget).optional(),
  max_price: numericQuery(budget).optional(),
  min_rating: numericQuery(z.number().min(0).max(5)).optional(),
  max_eta_minutes: numericQuery(z.number().int().min(0).max(1440)).optional(),
  max_distance_km: numericQuery(z.number().min(0).max(100)).optional(),
  min_spice: numericQuery(z.number().int().min(0).max(5)).optional()
});

export const searchQuery = menuQuery.extend({
  page: numericQuery(z.number().int().min(1).max(100)).default(1),
  limit: numericQuery(z.number().int().min(1).max(20)).default(10)
});

export const addCartItem = z.strictObject({
  dish_id: dishId,
  restaurant_id: restaurantId.optional(),
  quantity: z.number().int().min(1).max(maxCartQuantity),
  budget: budget.optional()
});

export const replaceCartItem = z.strictObject({
  dish_id: dishId,
  replacement_dish_id: dishId,
  quantity: addCartItem.shape.quantity
});

export const setCartQuantity = z.strictObject({
  quantity: z.number().int().min(0).max(maxCartQuantity),
  budget: budget.nullable().optional()
}).refine(input => input.quantity > 0 || input.budget === undefined, {
  path: ['budget'], message: 'Remove the item without specifying a budget.'
});

export type MenuQuery = z.output<typeof menuQuery>;

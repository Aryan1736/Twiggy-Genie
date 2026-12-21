import { z } from 'zod';
import { allergens, budget, diet } from './http.ts';

export const cartGuardKey = 'twiggy-genie/cart-guard';
export const cartGuard = z.strictObject({
  cart_id: z.uuid().nullable(), cart_version: z.number().int().nonnegative(),
  profile_revision: z.number().int().nonnegative(),
  diet, allergens,
  max_dish_price: budget.optional(), ceiling: budget.optional(), budget_override: budget.optional()
});
export type CartGuard = z.output<typeof cartGuard>;

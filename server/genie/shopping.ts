import type { MenuQuery } from '../../shared/commerce.ts';
import type { ShoppingConstraints } from '../../shared/genie.ts';
import type { McpOutput } from '../../shared/mcp.ts';
import { cartTaskConflict } from '../domain/policy.ts';
import type { SavedConstraints } from './provider.ts';

export const diets = ['jain', 'veg', 'eggetarian', 'nonveg'] as const;
type Cart = McpOutput<'view_cart'>;
type Dish = Cart['items'][number]['dish'];

export function shoppingPolicy(saved: SavedConstraints, task: ShoppingConstraints) {
  const effectiveDiet = diets[Math.min(diets.indexOf(saved.diet), diets.indexOf(task.diet ?? saved.diet))];
  const exclude_allergens = [...new Set([...saved.allergens, ...(task.allergens ?? [])])];
  const shoppingBudget = narrower(task.shopping_budget ?? saved.budget, task.total_limit);
  const maxDishPrice = task.max_dish_price;
  const rules = {
    diet: effectiveDiet,
    allergens: exclude_allergens,
    max_dish_price: maxDishPrice,
    ceiling: shoppingBudget,
    ...(task.max_eta_minutes !== undefined ? { max_eta_minutes: task.max_eta_minutes } : {}),
  };
  return {
    budgetOverride: task.shopping_budget,
    rules,
    filters: { diet: effectiveDiet, exclude_allergens, max_price: maxDishPrice },
    discover(query: MenuQuery) {
      return {
        ...query,
        diet: diets[Math.min(diets.indexOf(effectiveDiet), diets.indexOf(query.diet ?? effectiveDiet))],
        exclude_allergens: [...new Set([...exclude_allergens, ...(query.exclude_allergens ?? [])])],
        max_price: narrower(task.max_dish_price, query.max_price),
        budget: narrower(narrower(shoppingBudget, task.discovery_budget), query.budget),
        max_eta_minutes: narrower(task.max_eta_minutes, query.max_eta_minutes),
        min_spice: Math.max(task.min_spice ?? 0, query.min_spice ?? 0) || undefined,
        cuisine: task.cuisine ?? query.cuisine, dish_name: task.dish ?? query.dish_name
      };
    },
    check(items: { dish: Dish; quantity: number }[]) {
      return cartTaskConflict(items, rules);
    }
  };
}

function narrower(left: number | undefined, right: number | undefined) {
  if (left === undefined) return right;
  return right === undefined ? left : Math.min(left, right);
}

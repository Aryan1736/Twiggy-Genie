import type { CartGuard } from '../../shared/genie-cart.ts';
import type { GenieEvent } from '../../shared/genie.ts';
import { orderId } from '../../shared/checkout.ts';
import type { McpInput, McpOutput, McpToolName } from '../../shared/mcp.ts';
import { normalized, type MutationIntent } from './language.ts';
import type { ProposedAction } from './provider.ts';
import type { shoppingPolicy } from './shopping.ts';

export type Call = <Name extends McpToolName>(name: Name, args: McpInput<Name>, guard?: CartGuard) => Promise<McpOutput<Name>>;
type Cart = McpOutput<'view_cart'>;
type Dish = Cart['items'][number]['dish'];
type Policy = ReturnType<typeof shoppingPolicy>;
type History = { receipt: GenieEvent[] | null }[];

export function ownedOrderReference(reference: string, history: History, latest = false) {
  if (reference) return orderId.safeParse(reference).data;
  const candidates = new Set<string>();
  for (const turn of [...history].reverse()) {
    const order = turn.receipt?.find(event => event.type === 'order');
    if (order) {
      if (latest) return order.order.id;
      candidates.add(order.order.id);
    }
  }
  if (candidates.size === 1) return candidates.values().next().value;
}

function matches(name: string, dish: Pick<Dish, 'id' | 'name'>) {
  const key = normalized(name.replace(/^(?:the|a|an) /i, ''));
  return key === normalized(dish.id) || key === normalized(dish.name);
}

function nameContains(name: string, actual: string) {
  const key = normalized(name.replace(/^(?:the|a|an) /i, '')).replace(/ (?:dish|item|option)$/, '');
  return key.length > 0 && ` ${normalized(actual)} `.includes(` ${key} `);
}

function lastSuggestions(history: History) {
  const previous = history.findLast(turn => turn.receipt !== null);
  return previous?.receipt?.find(entry => entry.type === 'suggestions')?.dishes ?? [];
}

export async function resolveAction(intent: MutationIntent, history: History, call: Call, policy: Policy):
  Promise<{ action: ProposedAction; cart?: Cart } | { question: string }> {
  if (intent.kind === 'cancel') {
    const order_id = ownedOrderReference(intent.order, history, intent.latest);
    return order_id ? { action: { type: 'cancel', args: { order_id } } } : { question: 'Which order should I cancel? Send its order ID.' };
  }
  const cart = await call('view_cart', {});
  if (intent.kind === 'clear') return { cart, action: { type: 'edit', args: { action: 'clear' } } };
  if (intent.kind === 'add') {
    const reference = intent.suggested || /^(?:it|this|that|that one)$/.test(intent.name);
    const suggestions = lastSuggestions(history).filter(dish => !intent.suggested || !intent.name || nameContains(intent.name, dish.name));
    if (reference && suggestions.length !== 1) return { question: 'Which dish should I add? Send its name or dish ID.' };
    const name = reference ? suggestions[0].id : intent.name.replace(/^(?:the|a|an) /, '');
    const directId = /^d\d{4}$/i.test(name);
    // The same city and saved safety restrictions apply. Resolve exact names or IDs before choosing a row.
    const { restaurants } = await call('search_restaurants', {
      ...policy.filters, budget: policy.budgetOverride, dish_name: directId ? undefined : name, page: 1, limit: 20
    });
    const candidates = restaurants.flatMap(restaurant => restaurant.dishes.filter(dish => matches(name, dish)));
    if (candidates.length !== 1 || intent.count < 1) {
      const detail = candidates.length > 1 ? candidates.slice(0, 4).map(dish => dish.id).join(', ') : '';
      return { question: detail ? `Which matching dish should I add? Choose a dish ID (${detail}).`
        : 'I could not find one eligible dish with that exact name or ID. Which dish should I add?' };
    }
    const { id: dish_id, restaurant_id } = candidates[0];
    return { cart, action: { type: 'add', args: { dish_id, restaurant_id, quantity: intent.count } } };
  }
  const name = intent.name;
  const exact = name === undefined ? cart.items : cart.items.filter(line => matches(name, line.dish));
  const lines = exact.length || name === undefined ? exact : cart.items.filter(line => nameContains(name, line.dish.name));
  if (lines.length !== 1 || !cart.restaurant_id) return { question: 'Which cart item do you mean? Send its name or dish ID.' };
  const line = lines[0];
  if (intent.kind === 'set') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: intent.count } } };
  }
  const menu = await call('get_menu', { restaurant_id: cart.restaurant_id, ...policy.filters, budget: policy.budgetOverride });
  const recent = new Set(lastSuggestions(history).map(dish => dish.id));
  const replacements = /^the other (?:vegetarian|veg) option$/.test(intent.replacement)
    ? menu.dishes.filter(dish => dish.veg_type === 'veg' && dish.id !== line.dish.id && recent.has(dish.id))
    : menu.dishes.filter(dish => matches(intent.replacement, dish));
  if (replacements.length !== 1) return { question: 'Which eligible replacement from the same restaurant should I use? Send its dish ID.' };
  return { cart, action: { type: 'edit', args: {
    action: 'replace', dish_id: line.dish.id, replacement_dish_id: replacements[0].id, quantity: line.quantity
  } } };
}

import type { CartGuard } from '../../shared/genie-cart.ts';
import type { GenieEvent } from '../../shared/genie.ts';
import { orderId } from '../../shared/checkout.ts';
import type { McpInput, McpOutput, McpToolName } from '../../shared/mcp.ts';
import { isTaskReset, normalized, type MutationIntent, type ResponseLanguage } from './language.ts';
import type { ProposedAction } from './provider.ts';
import type { shoppingPolicy } from './shopping.ts';

export type Call = <Name extends McpToolName>(name: Name, args: McpInput<Name>, guard?: CartGuard) => Promise<McpOutput<Name>>;
type Cart = McpOutput<'view_cart'>;
type Dish = Cart['items'][number]['dish'];
type Policy = ReturnType<typeof shoppingPolicy>;
type History = { message?: string; receipt: GenieEvent[] | null }[];
export const cartItemQuestion = 'Which cart item do you mean? Send its name or dish ID.';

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

/**
 * Find the most recent contextually relevant ordered recommendation snapshot across settled turns.
 * Survives non-discovery queries (e.g. basket total checks or clarifications), but stops immediately
 * at a task reset, an empty discovery result, or a completed order so stale recommendations cannot
 * be silently selected.
 */
export function lastSuggestions(history: History) {
  for (const turn of [...history].reverse()) {
    if (turn.message && isTaskReset(turn.message)) return [];
    if (!turn.receipt) continue;
    if (turn.receipt.some(entry => entry.type === 'order')) return [];
    const found = turn.receipt.find(entry => entry.type === 'suggestions');
    if (found) return found.dishes;
  }
  return [];
}

/**
 * Produce a natural, grounded, language-matched acknowledgement after every settled
 * cart mutation. Never exposes internal dish IDs or claims unverified results.
 */
export function describeCartMutation(
  lang: ResponseLanguage,
  action: Exclude<ProposedAction, { type: 'cancel' }>,
  afterCart: Cart
): string {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  if (action.type === 'edit' && action.args.action === 'clear') {
    return t(
      'Your basket is empty now.',
      'Aapka basket ab khali hai.',
      'आपका बास्केट अब खाली है।'
    );
  }
  if (action.type === 'edit' && action.args.action === 'set_quantity' && action.args.quantity === 0) {
    return afterCart.items.length === 0
      ? t('Removed that item. Your basket is empty now.', 'Item hata diya. Ab basket khali hai.', 'आइटम हटा दिया। अब बास्केट खाली है।')
      : t(`Removed that item. Your basket total is ₹${afterCart.total}.`, `Item hata diya. Ab basket ka total ₹${afterCart.total} hai.`, `आइटम हटा दिया। अब बास्केट का कुल अमाउंट ₹${afterCart.total} है।`);
  }
  const targetId = action.type === 'add'
    ? action.args.dish_id
    : action.args.action === 'replace'
      ? action.args.replacement_dish_id
      : action.args.action === 'set_quantity'
        ? action.args.dish_id
        : undefined;
  const line = afterCart.items.find(item => item.dish.id === targetId);
  const dishName = line?.dish.name ?? 'your item';
  const qty = line?.quantity ?? (action.type === 'add' ? action.args.quantity : 1);
  if (action.type === 'add') {
    return t(
      `Added ${action.args.quantity} × ${dishName} to your basket. Total is ₹${afterCart.total}.`,
      `${action.args.quantity} × ${dishName} basket mein add ho gaya! Total ₹${afterCart.total} hai.`,
      `${action.args.quantity} × ${dishName} बास्केट में जोड़ दिया गया है। कुल अमाउंट ₹${afterCart.total} है।`
    );
  }
  if (action.type === 'edit' && action.args.action === 'replace') {
    return t(
      `Swapped to ${qty} × ${dishName}. Your basket total is ₹${afterCart.total}.`,
      `${qty} × ${dishName} se replace kar diya. Total ₹${afterCart.total} hai.`,
      `${qty} × ${dishName} से बदल दिया गया है। कुल अमाउंट ₹${afterCart.total} है।`
    );
  }
  return t(
    `Done! You now have ${qty} × ${dishName}. Basket total is ₹${afterCart.total}.`,
    `Ho gaya! Ab ${qty} × ${dishName} hai. Total ₹${afterCart.total} hai.`,
    `हो गया! अब ${qty} × ${dishName} है। कुल अमाउंट ₹${afterCart.total} है।`
  );
}

export async function resolveAction(intent: Exclude<MutationIntent, { kind: 'cancel' }>, history: History, call: Call, policy: Policy):
  Promise<{ action: Exclude<ProposedAction, { type: 'cancel' }>; cart?: Cart } | { question: string }> {
  const cart = await call('view_cart', {});
  if (intent.kind === 'clear') return { cart, action: { type: 'edit', args: { action: 'clear' } } };
  if (intent.kind === 'add') {
    const suggestions = lastSuggestions(history);
    let referenceId: string | undefined;
    if (intent.ordinal !== undefined) {
      if (suggestions.length === 0) {
        return { question: 'I don’t have a recent list of recommendations to pick from. Which dish should I add?' };
      }
      if (intent.ordinal < 1 || intent.ordinal > suggestions.length) {
        return { question: `I only showed ${suggestions.length} options. Pick one between 1 and ${suggestions.length}, or tell me the dish name.` };
      }
      referenceId = suggestions[intent.ordinal - 1].id;
    } else if (intent.suggested && intent.name === '__cheapest__') {
      if (suggestions.length === 0) {
        return { question: 'I don’t have a recent list of recommendations to compare prices. Which dish should I add?' };
      }
      const sorted = [...suggestions].sort((a, b) => a.price - b.price);
      if (sorted.length > 1 && sorted[0].price === sorted[1].price) {
        return { question: 'Two options share the lowest price. Which one would you like?' };
      }
      referenceId = sorted[0].id;
    } else if (intent.suggested || /^(?:it|this|that|that one)$/.test(intent.name)) {
      const matched = suggestions.filter(dish => !intent.suggested || !intent.name || nameContains(intent.name, dish.name));
      if (matched.length !== 1) return { question: 'Which dish should I add? Send its name or pick a card.' };
      referenceId = matched[0].id;
    }
    const name = referenceId ?? intent.name.replace(/^(?:the|a|an) /, '');
    const directId = /^d\d{4}$/i.test(name);
    // The same city and saved safety restrictions apply. Resolve exact names or IDs before choosing a row.
    const { restaurants } = await call('search_restaurants', {
      ...policy.filters, budget: policy.budgetOverride, dish_name: directId ? undefined : name, page: 1, limit: 20
    });
    const candidates = restaurants.flatMap(restaurant => restaurant.dishes.filter(dish => matches(name, dish)));
    if (candidates.length !== 1 || intent.count < 1) {
      const detail = candidates.length > 1 ? candidates.slice(0, 3).map(dish => dish.name).join(', ') : '';
      return { question: detail ? `I found multiple matching dishes (${detail}). Which one should I add?`
        : 'I could not find one eligible dish with that exact name. Which dish should I add?' };
    }
    const { id: dish_id, restaurant_id } = candidates[0];
    return { cart, action: { type: 'add', args: { dish_id, restaurant_id, quantity: intent.count } } };
  }
  const name = intent.name;
  const exact = name === undefined || name === '' ? cart.items : cart.items.filter(line => matches(name, line.dish));
  const lines = exact.length || name === undefined || name === '' ? exact : cart.items.filter(line => nameContains(name, line.dish.name));
  if (lines.length === 0) {
    if (cart.items.length === 0) return { question: 'Your basket is empty right now. Tell me what you’d like to add!' };
    return { question: cartItemQuestion };
  }
  if (lines.length !== 1 || !cart.restaurant_id) return { question: cartItemQuestion };
  const line = lines[0];
  if (intent.kind === 'increment') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: line.quantity + intent.count } } };
  }
  if (intent.kind === 'decrement') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: Math.max(0, line.quantity - intent.count) } } };
  }
  if (intent.kind === 'set') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: intent.count } } };
  }
  const menu = await call('get_menu', { restaurant_id: cart.restaurant_id, ...policy.filters, budget: policy.budgetOverride });
  const recent = new Set(lastSuggestions(history).map(dish => dish.id));
  const replacements = /^the other (?:vegetarian|veg) option$/.test(intent.replacement)
    ? menu.dishes.filter(dish => dish.veg_type === 'veg' && dish.id !== line.dish.id && recent.has(dish.id))
    : menu.dishes.filter(dish => matches(intent.replacement, dish));
  if (replacements.length !== 1) return { question: 'Which eligible replacement from the same restaurant should I use?' };
  return { cart, action: { type: 'edit', args: {
    action: 'replace', dish_id: line.dish.id, replacement_dish_id: replacements[0].id, quantity: line.quantity
  } } };
}

import { z } from 'zod';
import { proposedAction, type GenieEvent, type PublicOrder, type ShoppingConstraints } from '../../shared/genie.ts';
import { mcpTools, type McpOutput, type McpToolName } from '../../shared/mcp.ts';
import { semanticIntentSchema, type SemanticIntent } from './intent.ts';
import { redact } from './redaction.ts';

const readTools = {
  search_restaurants: 'Find eligible restaurants and dishes in the saved city.',
  get_menu: 'Read an eligible restaurant menu.',
  view_cart: 'Read the current cart.',
  track_order: 'Read status of an owned order.'
} as const;

export type ReadTool = keyof typeof readTools;
export type SavedConstraints = { city: string; diet: NonNullable<ShoppingConstraints['diet']>; allergens: string[]; budget?: number };
export const allowedTools = Object.entries(readTools).map(([name, description]) => ({
  name, description, inputSchema: z.toJSONSchema(mcpTools[name as ReadTool].input, { io: 'input', target: 'draft-07' })
}));

const safeCodes = new Set([
  'INVALID_INPUT', 'NOT_FOUND', 'MENU_MISMATCH', 'OUTSIDE_CITY', 'CLOSED', 'DIET_CONFLICT', 'ALLERGEN_UNKNOWN',
  'ALLERGEN_CONFLICT', 'BUDGET_EXCEEDED', 'CART_CONFLICT', 'EMPTY_CART', 'ADDRESS_REQUIRED', 'PREVIEW_STALE',
  'PREVIEW_EXPIRED', 'PREVIEW_USED', 'CANNOT_CANCEL', 'INTERNAL_ERROR', 'CART_CHANGED'
]);

export function safeCode(code: string) {
  return safeCodes.has(code) ? code : 'TOOL_ERROR';
}

export function safeCart(cart: McpOutput<'view_cart'>) {
  const { id, version, restaurant_id, items, total, budget, eta_minutes, warnings } = cart;
  return { id, version, restaurant_id, items, total, budget, eta_minutes,
    warnings: warnings.map(({ code, dish_id }) => ({ code: safeCode(code), dish_id })) };
}

export function safeOrder(order: PublicOrder) {
  const { id, status, simulated, restaurant_id, restaurant_name, city, total, eta_minutes, items, events } = order;
  return { id, status, simulated, restaurant_id, restaurant_name, city, total, eta_minutes, items, events };
}

// Only strictly parsed discovery DTOs may pass through. Checkout outputs have no provider path.
export function providerResult(name: ReadTool, data: unknown) {
  switch (name) {
    case 'search_restaurants': {
      const result = mcpTools.search_restaurants.output.parse(data);
      return { ...result, restaurants: result.restaurants.slice(0, 4).map(({ dishes, ...restaurant }) => ({
        ...restaurant, name: safeName(restaurant.name), cuisine: safeName(restaurant.cuisine),
        dishes: dishes.slice(0, 4).map(dish => ({ ...dish, name: safeName(dish.name) }))
      })) };
    }
    case 'get_menu': {
      const { restaurant, dishes } = mcpTools.get_menu.output.parse(data);
      return { restaurant: { ...restaurant, name: safeName(restaurant.name), cuisine: safeName(restaurant.cuisine) },
        dishes: dishes.slice(0, 12).map(dish => ({ ...dish, name: safeName(dish.name) })) };
    }
    case 'view_cart': {
      const { restaurant_id, items, total, budget, eta_minutes, warnings } = safeCart(mcpTools.view_cart.output.parse(data));
      return { restaurant_id, items: items.slice(0, 15).map(line => ({
        ...line, dish: { ...line.dish, name: safeName(line.dish.name) }
      })), total, budget, eta_minutes, warnings: warnings.slice(0, 10) };
    }
    case 'track_order': {
      const order = safeOrder(mcpTools.track_order.output.parse(data));
      return { ...order, restaurant_name: safeName(order.restaurant_name),
        items: order.items.slice(0, 15).map(item => ({ ...item, name: safeName(item.name) })) };
    }
  }
}

const safeName = (text: string) => redact(text).slice(0, 180);

export function isReadTool(name: string): name is ReadTool {
  return Object.hasOwn(readTools, name);
}

export type ProviderRecommendation = {
  index: number;
  name: string;
  restaurant_name: string;
  price: number;
  eta_minutes: number;
};

export type ProviderCartSummary = {
  restaurant_id?: string;
  items: { name: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
  budget?: number;
  eta_minutes?: number;
};

export type ProviderObservation = { name: McpToolName; data?: ReturnType<typeof providerResult>; error?: string };
export type ProposedAction = z.output<typeof proposedAction>;
export type ProviderInput = {
  messages: { role: 'user' | 'assistant'; text: string }[];
  tools: ReadonlyArray<(typeof allowedTools)[number]>;
  observations: readonly ProviderObservation[];
  saved: SavedConstraints;
  shopping: ShoppingConstraints;
  checkout_pending: boolean;
  clarification: string | null;
  /** Sanitized ordered recommendation snapshot from the latest relevant turn. */
  recommendations?: readonly ProviderRecommendation[];
  /** Sanitized summary of the current authoritative basket state (no secrets or addresses). */
  cart_summary?: ProviderCartSummary;
  /** Name of the most recently edited item when unambiguous. */
  recent_edited_item?: string;
  /** Explicitly recommended option name when established. */
  recommended_option?: string;
  action_candidate?: ProposedAction;
  signal: AbortSignal;
  deadline?: number;
  currentDeadline?: () => number;
  pauseForPacing?: (wait: () => Promise<boolean>) => Promise<boolean>;
  onRequest?: () => void;
};

export const providerStep = z.strictObject({
  output: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('answer'), text: z.string().trim().min(1).max(2000) }),
    z.strictObject({ type: z.literal('clarify'), text: z.string().trim().min(1).max(500) }),
    z.strictObject({ type: z.literal('tool'), name: z.string().min(1).max(80), args: z.unknown() }),
    z.strictObject({ type: z.literal('action'), proposal: proposedAction }),
    z.strictObject({ type: z.literal('intent'), intent: semanticIntentSchema })
  ]),
  usage: z.strictObject({ input_tokens: z.number().int().nonnegative().optional(), output_tokens: z.number().int().nonnegative().optional() }).optional(),
  latency_ms: z.number().finite().nonnegative().optional()
});
export type { SemanticIntent };

export interface GenieProvider {
  reportsRequests?: true;
  // Implementations may reject on provider errors or AbortSignal. Only structured output is used.
  step(input: ProviderInput): Promise<z.input<typeof providerStep>>;
  // Provider-specific function-call metadata can live in a single turn's closure.
  beginTurn?(): GenieProvider['step'];
}

export function providerMessages(history: { message: string; receipt: GenieEvent[] | null }[], privateValues: readonly (string | null | undefined)[] = []) {
  return history.slice(-12).flatMap(turn => [
    { role: 'user' as const, text: redact(turn.message, privateValues).slice(0, 900) },
    ...(turn.receipt ?? []).flatMap(event => event.type === 'assistant' || event.type === 'clarification'
      ? [{ role: 'assistant' as const, text: redact(event.text, privateValues).slice(0, 500) }] : [])
  ]);
}

/**
 * Build sanitized, bounded structured conversation context for the provider.
 * Never includes addresses, bearer tokens, confirmation IDs, raw restaurant
 * descriptions, or full catalogue dumps.
 */
export function buildProviderRecommendations(
  suggestions: readonly { id: string; restaurant_id: string; restaurant_name: string; name: string; price: number; eta_minutes: number }[],
  privateValues: readonly (string | null | undefined)[] = []
): ProviderRecommendation[] {
  return suggestions.slice(0, 5).map((dish, idx) => ({
    index: idx + 1,
    name: redact(dish.name, privateValues).slice(0, 120),
    restaurant_name: redact(dish.restaurant_name, privateValues).slice(0, 120),
    price: dish.price,
    eta_minutes: dish.eta_minutes,
  }));
}

export function buildProviderCartSummary(
  cart: McpOutput<'view_cart'>,
  privateValues: readonly (string | null | undefined)[] = []
): ProviderCartSummary {
  return {
    ...(cart.restaurant_id ? { restaurant_id: cart.restaurant_id } : {}),
    items: cart.items.slice(0, 15).map(line => ({
      name: redact(line.dish.name, privateValues).slice(0, 120),
      quantity: line.quantity,
      unit_price: line.dish.price,
      line_total: line.line_total,
    })),
    total: cart.total,
    ...(cart.budget !== undefined ? { budget: cart.budget } : {}),
    ...(cart.eta_minutes !== undefined ? { eta_minutes: cart.eta_minutes } : {}),
  };
}

export function extractRecentContextHints(
  history: { receipt: GenieEvent[] | null }[],
  privateValues: readonly (string | null | undefined)[] = []
): { recent_edited_item?: string; recommended_option?: string } {
  let recent_edited_item: string | undefined;
  let recommended_option: string | undefined;
  for (const turn of [...history].reverse()) {
    if (!turn.receipt) continue;
    if (!recent_edited_item) {
      const cartEvent = turn.receipt.find(ev => ev.type === 'cart');
      if (cartEvent && cartEvent.cart.items.length === 1) {
        recent_edited_item = redact(cartEvent.cart.items[0].dish.name, privateValues).slice(0, 120);
      }
    }
    if (!recommended_option) {
      const sugEvent = turn.receipt.find(ev => ev.type === 'suggestions');
      if (sugEvent && sugEvent.dishes.length === 1) {
        recommended_option = redact(sugEvent.dishes[0].name, privateValues).slice(0, 120);
      }
    }
    if (recent_edited_item && recommended_option) break;
  }
  return {
    ...(recent_edited_item ? { recent_edited_item } : {}),
    ...(recommended_option ? { recommended_option } : {}),
  };
}

export class ProviderFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

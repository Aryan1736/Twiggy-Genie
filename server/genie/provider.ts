import { z } from 'zod';
import { proposedAction, type GenieEvent, type PublicOrder, type ShoppingConstraints } from '../../shared/genie.ts';
import { allergens, diet } from '../../shared/http.ts';
import { mcpTools, type McpOutput, type McpToolName } from '../../shared/mcp.ts';
import { semanticIntentSchema, type SemanticIntent } from './intent.ts';
import { redact } from './redaction.ts';

const readTools = {
  search_restaurants: 'Find open eligible restaurants and dishes in the user’s saved city. Leave dish_name empty for broad requests; pass restaurant_name verbatim when named.',
  get_menu: 'Read the full eligible menu for a required restaurant_id.',
  view_cart: 'Read the current authoritative basket (items, total, budget, ETA, warnings).',
  track_order: 'Read simulated status and event history for an owned order_id.',
} as const;

const writeAgentTools = {
  add_to_cart: 'Add qty (1–99) of dish_id to basket (restaurant_id optional). Host enforces diet, allergens, budget, city, and single-restaurant rules.',
  edit_cart: 'Edit basket: action="set_quantity" (0 removes, 1–99 sets), "clear", or "replace" (same-restaurant swap to replacement_dish_id).',
  preview_order: 'Create a 5-min checkout preview card for user approval. Does NOT place an order.',
  cancel_order: 'Cancel an owned order_id before dispatch (explicit user request only).',
} as const;

export const setChatFiltersInput = z.strictObject({
  diet: diet.optional(),
  add_allergens: allergens.optional(),
  unknown_allergens: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  total_limit: z.number().int().min(1).max(2_147_483_647).optional(),
  max_dish_price: z.number().int().min(1).max(2_147_483_647).optional(),
  discovery_budget: z.number().int().min(1).max(2_147_483_647).optional(),
  max_eta_minutes: z.number().int().min(1).max(1440).optional(),
  min_spice: z.number().int().min(1).max(5).optional(),
  cuisine: z.string().trim().min(1).max(60).optional(),
  exclude_ingredients: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
});
export type SetChatFiltersInput = z.output<typeof setChatFiltersInput>;

export const presentSuggestionsInput = z.strictObject({
  dish_ids: z.array(z.string().regex(/^D\d{4}$/)).min(1).max(3),
  recommended_dish_id: z.string().regex(/^D\d{4}$/).optional(),
});
export type PresentSuggestionsInput = z.output<typeof presentSuggestionsInput>;

export type ReadTool = keyof typeof readTools;
export type AgentMcpTool = ReadTool | keyof typeof writeAgentTools;
export type HostToolName = 'set_chat_filters' | 'present_suggestions';
export type SavedConstraints = { city: string; diet: NonNullable<ShoppingConstraints['diet']>; allergens: string[]; budget?: number };

export const allowedTools = Object.entries(readTools).map(([name, description]) => ({
  name, description, inputSchema: z.toJSONSchema(mcpTools[name as ReadTool].input, { io: 'input', target: 'draft-07' })
}));

const agentAddSchema = mcpTools.add_to_cart.input.omit({ budget: true });
export const agentTools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [
  {
    name: 'set_chat_filters',
    description: 'Record chat diet, allergen (unknown_allergens if outside 7 labels), budget, ETA, spice, cuisine, or soft exclude_ingredients. Narrow-only; never turn serving counts ("for two") into budgets.',
    inputSchema: z.toJSONSchema(setChatFiltersInput, { io: 'input', target: 'draft-07' }) as Record<string, unknown>,
  },
  ...allowedTools,
  {
    name: 'add_to_cart',
    description: writeAgentTools.add_to_cart,
    inputSchema: z.toJSONSchema(agentAddSchema, { io: 'input', target: 'draft-07' }) as Record<string, unknown>,
  },
  ...(['edit_cart', 'preview_order', 'cancel_order'] as const).map(name => ({
    name,
    description: writeAgentTools[name],
    inputSchema: z.toJSONSchema(mcpTools[name].input, { io: 'input', target: 'draft-07' }) as Record<string, unknown>,
  })),
];

const safeCodes = new Set([
  'INVALID_INPUT', 'NOT_FOUND', 'MENU_MISMATCH', 'OUTSIDE_CITY', 'CLOSED', 'DIET_CONFLICT', 'ALLERGEN_UNKNOWN',
  'ALLERGEN_CONFLICT', 'BUDGET_EXCEEDED', 'CART_CONFLICT', 'EMPTY_CART', 'ADDRESS_REQUIRED', 'PREVIEW_STALE',
  'PREVIEW_EXPIRED', 'PREVIEW_USED', 'CANNOT_CANCEL', 'INTERNAL_ERROR', 'CART_CHANGED', 'ACTION_REQUIRES_USER',
  'TOOL_LIMIT', 'RESTRICTION_BYPASS'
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

// Compact, allowlisted DTO projection for Gemini. Descriptions and open_hours are NEVER exposed.
export function providerResult(name: AgentMcpTool, data: unknown) {
  switch (name) {
    case 'search_restaurants': {
      const result = mcpTools.search_restaurants.output.parse(data);
      return {
        total: result.total,
        restaurants: result.restaurants.slice(0, 6).map(({ dishes, ...restaurant }) => ({
          id: restaurant.id,
          name: safeName(restaurant.name),
          cuisine: safeName(restaurant.cuisine),
          rating: restaurant.rating,
          eta: restaurant.eta_minutes,
          dishes: dishes.slice(0, 4).map(dish => ({
            id: dish.id,
            name: safeName(dish.name),
            veg: dish.veg_type,
            ...(dish.jain_friendly ? { jain: true } : {}),
            ...(dish.allergens.length ? { allergens: dish.allergens } : {}),
            price: dish.price,
            rating: dish.rating,
            spice: dish.spice_level,
            eta: dish.eta_minutes,
          }))
        }))
      };
    }
    case 'get_menu': {
      const { restaurant, dishes } = mcpTools.get_menu.output.parse(data);
      return {
        restaurant: {
          id: restaurant.id,
          name: safeName(restaurant.name),
          cuisine: safeName(restaurant.cuisine),
          rating: restaurant.rating,
        },
        dishes: dishes.slice(0, 25).map(dish => ({
          id: dish.id,
          name: safeName(dish.name),
          veg: dish.veg_type,
          ...(dish.jain_friendly ? { jain: true } : {}),
          ...(dish.allergens.length ? { allergens: dish.allergens } : {}),
          price: dish.price,
          rating: dish.rating,
          spice: dish.spice_level,
          eta: dish.eta_minutes,
        }))
      };
    }
    case 'view_cart':
    case 'add_to_cart':
    case 'edit_cart': {
      const { restaurant_id, items, total, budget, eta_minutes, warnings } = safeCart(mcpTools.view_cart.output.parse(data));
      return {
        restaurant_id,
        items: items.slice(0, 15).map(line => ({
          dish_id: line.dish.id,
          name: safeName(line.dish.name),
          quantity: line.quantity,
          unit_price: line.dish.price,
          line_total: line.line_total,
          spice_level: line.dish.spice_level,
          eta_minutes: line.dish.eta_minutes,
        })),
        total, budget, eta_minutes, warnings: warnings.slice(0, 10)
      };
    }
    case 'preview_order': {
      const { cart, address: _address, confirmation_id: _cid, ...rest } = mcpTools.preview_order.output.parse(data);
      return {
        status: 'PREVIEW_CREATED',
        total: cart.total,
        eta_minutes: cart.eta_minutes,
        items: cart.items.length,
        expires_at: rest.expires_at,
        confirmations_required: rest.confirmations_required,
        approval_step: rest.approval_step,
        note: 'Preview card shown to user. Do NOT say the order is placed; ask the user to confirm.',
      };
    }
    case 'track_order':
    case 'cancel_order': {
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

export function isAgentMcpTool(name: string): name is AgentMcpTool {
  return Object.hasOwn(readTools, name) || Object.hasOwn(writeAgentTools, name);
}

export type ProviderRecommendation = {
  index: number;
  dish_id?: string;
  restaurant_id?: string;
  name: string;
  restaurant_name: string;
  price: number;
  eta_minutes: number;
};

export type ProviderCartSummary = {
  restaurant_id?: string;
  items: { dish_id?: string; name: string; quantity: number; unit_price: number; line_total: number; spice_level?: number; eta_minutes?: number }[];
  total: number;
  budget?: number;
  eta_minutes?: number;
};

export type ProviderOrderRef = {
  order_id: string;
  restaurant_name: string;
  status: string;
  total: number;
};

export type ProviderObservation = {
  id?: string;
  name: string;
  data?: unknown;
  error?: string;
  detail?: string;
};

export type ProposedAction = z.output<typeof proposedAction>;
export type ProviderInput = {
  messages: { role: 'user' | 'assistant'; text: string }[];
  tools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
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
  /** Explicitly recommended option (name + optional dish_id) when established. */
  recommended_option?: string;
  /** Recent owned order references for tracking/cancellation. */
  recent_orders?: readonly ProviderOrderRef[];
  /** Optional preference memory summary from completed personal orders. */
  preferences?: { top_dishes: string[]; top_cuisines: string[] };
  /** Optional Asia/Kolkata meal period + optional verified weather context. */
  time_context?: { meal_period: string; weather?: string; temperature_c?: number };
  /** When true, Gemini may call write/filter tools directly in a multi-step agent loop. */
  agent_mode?: boolean;
  /** Exact language required for user-facing reply ("en" | "hinglish" | "hi"). */
  reply_language?: 'en' | 'hinglish' | 'hi';
  action_candidate?: ProposedAction;
  signal: AbortSignal;
  deadline?: number;
  currentDeadline?: () => number;
  pauseForPacing?: (wait: () => Promise<boolean>) => Promise<boolean>;
  onRequest?: () => void;
};

export const providerToolCall = z.strictObject({
  id: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(80),
  args: z.unknown(),
});

export const providerStep = z.strictObject({
  output: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('answer'), text: z.string().trim().min(1).max(2000) }),
    z.strictObject({ type: z.literal('clarify'), text: z.string().trim().min(1).max(500) }),
    z.strictObject({ type: z.literal('tool'), name: z.string().min(1).max(80), args: z.unknown() }),
    z.strictObject({ type: z.literal('tools'), calls: z.array(providerToolCall).min(1).max(4) }),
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
      ? [{ role: 'assistant' as const, text: redact(event.text, privateValues).slice(0, 900) }] : [])
  ]);
}

export function buildProviderRecommendations(
  suggestions: readonly { id: string; restaurant_id: string; restaurant_name: string; name: string; price: number; eta_minutes: number }[],
  privateValues: readonly (string | null | undefined)[] = []
): ProviderRecommendation[] {
  return suggestions.slice(0, 5).map((dish, idx) => ({
    index: idx + 1,
    dish_id: dish.id,
    restaurant_id: dish.restaurant_id,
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
      dish_id: line.dish.id,
      name: redact(line.dish.name, privateValues).slice(0, 120),
      quantity: line.quantity,
      unit_price: line.dish.price,
      line_total: line.line_total,
      spice_level: line.dish.spice_level,
      eta_minutes: line.dish.eta_minutes,
    })),
    total: cart.total,
    ...(cart.budget !== undefined ? { budget: cart.budget } : {}),
    ...(cart.eta_minutes !== undefined ? { eta_minutes: cart.eta_minutes } : {}),
  };
}

export function extractRecentContextHints(
  history: { receipt: GenieEvent[] | null }[],
  privateValues: readonly (string | null | undefined)[] = []
): { recent_edited_item?: string; recommended_option?: string; recent_orders: ProviderOrderRef[] } {
  let recent_edited_item: string | undefined;
  let recommended_option: string | undefined;
  const orderMap = new Map<string, ProviderOrderRef>();
  for (const turn of [...history].reverse()) {
    if (!turn.receipt) continue;
    if (!recent_edited_item) {
      const cartEvent = turn.receipt.find(ev => ev.type === 'cart');
      if (cartEvent && cartEvent.cart.items.length === 1) {
        recent_edited_item = `${redact(cartEvent.cart.items[0].dish.name, privateValues).slice(0, 120)} (${cartEvent.cart.items[0].dish.id})`;
      }
    }
    if (!recommended_option) {
      const sugEvent = turn.receipt.find(ev => ev.type === 'suggestions');
      if (sugEvent && sugEvent.dishes.length === 1) {
        recommended_option = `${redact(sugEvent.dishes[0].name, privateValues).slice(0, 120)} (${sugEvent.dishes[0].id})`;
      }
    }
    for (const ev of turn.receipt) {
      if (ev.type === 'order' && !orderMap.has(ev.order.id) && orderMap.size < 3) {
        orderMap.set(ev.order.id, {
          order_id: ev.order.id,
          restaurant_name: redact(ev.order.restaurant_name, privateValues).slice(0, 120),
          status: ev.order.status,
          total: ev.order.total,
        });
      }
    }
  }
  return {
    ...(recent_edited_item ? { recent_edited_item } : {}),
    ...(recommended_option ? { recommended_option } : {}),
    recent_orders: [...orderMap.values()],
  };
}

export class ProviderFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

import { z } from 'zod';
import { allergens, budget, catalogueCity, diet, dishId } from './http.ts';
import { mcpTools } from './mcp.ts';

const APPROVE_PHRASES = new Set([
  // English
  'yes', 'confirm', 'place this order',
  // Roman Hinglish (exact whole-message unconditional approval only)
  'haan', 'han', 'haan order kar do', 'haan, order kar do', 'han order kar do', 'han, order kar do',
  'haan confirm karo', 'haan, confirm karo', 'haan confirm kar do', 'haan, confirm kar do',
  'han confirm karo', 'han, confirm karo', 'order kar do', 'order place kar do',
  'confirm karo', 'confirm kar do', 'haan place kar do', 'haan, place kar do',
  'haan ye order kar do', 'haan, ye order kar do',
  // Devanagari Hindi (exact whole-message unconditional approval only)
  'हाँ', 'हां', 'हाँ ऑर्डर कर दो', 'हाँ, ऑर्डर कर दो', 'हां ऑर्डर कर दो', 'हां, ऑर्डर कर दो',
  'हाँ कन्फर्म करो', 'हाँ, कन्फर्म करो', 'हाँ कन्फर्म कर दो', 'हाँ, कन्फर्म कर दो',
  'हां कन्फर्म करो', 'हां, कन्फर्म करो', 'ऑर्डर कर दो', 'ऑर्डर प्लेस कर दो',
  'कन्फर्म करो', 'कन्फर्म कर दो', 'हाँ पुष्टि करो', 'हाँ, पुष्टि करो', 'पुष्टि करो',
]);

const REJECT_PHRASES = new Set([
  // English
  'no', 'reject', 'do not place the order',
  // Roman Hinglish
  'nahi', 'nahin', 'nai', 'nahi order mat karo', 'nahi, order mat karo',
  'order mat karo', 'abhi order nahi karna', 'abhi order mat karo', 'abhi nahi',
  'confirm mat karo', 'cancel karo', 'reject karo',
  // Devanagari Hindi
  'नहीं', 'नही', 'नहीं ऑर्डर मत करो', 'नहीं, ऑर्डर मत करो', 'ऑर्डर मत करो',
  'अभी ऑर्डर मत करना', 'अभी ऑर्डर नहीं करना', 'अभी नहीं', 'कन्फर्म मत करो',
]);

/**
 * Strict whole-message consent classifier. Uses exact allowlist matching on the
 * original user-authored message (after Unicode NFKC normalization and trimming
 * outer sentence punctuation). Negations, conditionals, questions, quotes, and
 * approval-plus-edit messages always return 'clarify'.
 */
export function interpretConsent(text: string): 'approve' | 'reject' | 'clarify' {
  const cleaned = text.normalize('NFKC').trim().toLowerCase().replace(/[.!।]$/, '').replace(/\s+/g, ' ').trim();
  if (APPROVE_PHRASES.has(cleaned)) return 'approve';
  if (REJECT_PHRASES.has(cleaned)) return 'reject';
  return 'clarify';
}

const preference = z.string().trim().min(1).max(100);
export const shoppingConstraints = z.strictObject({
  diet: diet.optional(), preferred_diet: diet.optional(), allergens: allergens.optional(), shopping_budget: budget.optional(),
  unverified_allergy: z.literal(true).optional(),
  discovery_budget: budget.optional(), total_limit: budget.optional(), min_spice: z.number().int().min(0).max(5).optional(),
  max_eta_minutes: z.number().int().min(0).max(1440).optional(),
  min_dish_price: budget.optional(), min_price_exclusive: z.boolean().optional(),
  max_dish_price: budget.optional(), max_price_exclusive: z.boolean().optional(),
  exclude_ingredients: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  cuisine: preference.optional(), dish: preference.optional(),
  quantity: mcpTools.add_to_cart.input.shape.quantity.optional(),
  substitutions: z.array(z.strictObject({ from: dishId, to: dishId })).max(10).optional()
});
export type ShoppingConstraints = z.output<typeof shoppingConstraints>;

export const proposedAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('add'), args: mcpTools.add_to_cart.input.omit({ budget: true }).required({ restaurant_id: true }) }),
  z.strictObject({ type: z.literal('edit'), args: mcpTools.edit_cart.input }),
  z.strictObject({ type: z.literal('cancel'), args: mcpTools.cancel_order.input })
]);

// Accept actionable requests at the authenticated host boundary.
export const genieAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('preview') }),
  z.strictObject({ type: z.literal('consent'), preview_id: z.uuid(), prompt_id: z.uuid(), stage: z.union([z.literal(1), z.literal(2)]) }),
  z.strictObject({ type: z.literal('recover'), preview_id: z.uuid() }),
  z.strictObject({ type: z.literal('constraints'), values: shoppingConstraints }),
  ...proposedAction.options
]);
export type GenieAction = z.output<typeof genieAction>;

export const promptReference = z.strictObject({
  preview_id: z.uuid(), prompt_id: z.uuid(), stage: z.union([z.literal(1), z.literal(2)])
});
export const genieMessage = z.strictObject({
  message_id: z.uuid().transform(value => value.toLowerCase()),
  text: z.string().trim().min(1).max(2000),
  action: genieAction.optional(),
  reply_to: promptReference.optional()
}).refine(value => !(value.action && value.reply_to), { message: 'Use a single action or reply reference.' });

export const previewDisplay = mcpTools.preview_order.output.omit({ confirmation_id: true, approval_step: true }).extend({
  preview_id: z.uuid(), prompt_id: z.uuid(), approval_step: z.union([z.literal(1), z.literal(2)])
});
export type PreviewDisplay = z.output<typeof previewDisplay>;
export type PublicOrder = z.output<typeof mcpTools.track_order.output>;

const count = z.number().int().nonnegative();
const code = z.string().regex(/^[A-Z][A-Z_0-9]{0,63}$/);
const toolName = z.enum(Object.keys(mcpTools) as (keyof typeof mcpTools)[]);
const callId = z.string().regex(/^call-[1-8]$/);
export const toolInputSummary = z.strictObject({
  restaurant_id: z.string().regex(/^R\d{3}$/).optional(), dish_id: dishId.optional(), replacement_dish_id: dishId.optional(),
  order_id: z.uuid().optional(), quantity: count.optional(), action: z.enum(['clear', 'replace', 'set_quantity']).optional(),
  city: catalogueCity.optional(), cuisine: z.string().max(100).optional(), restaurant_name: z.string().max(100).optional(),
  dish_name: z.string().max(100).optional(), query: z.string().max(100).optional(),
  diet: diet.optional(), exclude_allergens: allergens.optional(), min_rating: z.number().min(0).max(5).optional(),
  budget: count.optional(), max_price: count.optional(), max_eta_minutes: count.optional(), min_spice: count.optional()
});
export const toolResultSummary = z.strictObject({
  matches: count.optional(), items: count.optional(), total: count.optional(), eta_minutes: count.optional(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'CONFIRMATION_REQUIRED']).optional(),
  approvals_required: z.union([z.literal(1), z.literal(2)]).optional()
});

export const genieEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('turn_started') }),
  z.strictObject({ type: z.literal('assistant'), text: z.string() }),
  z.strictObject({ type: z.literal('tool_started'), name: toolName, call_id: callId, input: toolInputSummary }),
  z.strictObject({ type: z.literal('tool'), name: toolName, call_id: callId.optional(),
    outcome: z.enum(['success', 'rejected', 'uncertain']), code: code.optional(), duration_ms: count, result: toolResultSummary.optional() }),
  z.strictObject({ type: z.literal('cart'), cart: mcpTools.view_cart.output }),
  z.strictObject({ type: z.literal('suggestions'), dishes: z.array(z.strictObject({
    id: dishId, restaurant_id: z.string().regex(/^R\d{3}$/), restaurant_name: z.string(),
    name: z.string(), price: count, eta_minutes: count
  })).max(3) }),
  z.strictObject({ type: z.literal('preview'), preview: previewDisplay }),
  z.strictObject({ type: z.literal('high_value_approval'), preview: previewDisplay }),
  z.strictObject({ type: z.literal('order'), order: mcpTools.track_order.output }),
  z.strictObject({ type: z.literal('clarification'), text: z.string() }),
  z.strictObject({ type: z.literal('error'), code, message: z.string(), outcome: z.enum(['rejected', 'uncertain']) }),
  z.strictObject({ type: z.literal('usage'), requests: count, duration_ms: count, input_tokens: count.optional(), output_tokens: count.optional() }),
  z.strictObject({ type: z.literal('done'), message_id: z.uuid() })
]);
export type GenieEvent = z.output<typeof genieEvent>;

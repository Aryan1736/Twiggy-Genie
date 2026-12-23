import { z } from 'zod';
import { allergens, budget, diet, dishId } from './http.ts';
import { mcpTools } from './mcp.ts';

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
  diet: diet.optional(), budget: count.optional(), max_price: count.optional(), max_eta_minutes: count.optional(), min_spice: count.optional()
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

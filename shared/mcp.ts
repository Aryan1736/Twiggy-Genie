import { z } from 'zod';
import { addCartItem, maxCartQuantity, menuQuery, replaceCartItem, searchQuery, setCartQuantity } from './commerce.ts';
import { orderId, placeOrderInput, previewInput } from './checkout.ts';
import { budget, catalogueCity, dishId, restaurantId } from './http.ts';

const money = z.number().int().nonnegative();
const minutes = z.number().int().nonnegative();
const rating = z.number().min(0).max(5);
const quantity = z.number().int().min(1).max(maxCartQuantity);
const dateTime = z.iso.datetime();
const dish = z.strictObject({
  id: dishId, restaurant_id: restaurantId, name: z.string(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']), jain_friendly: z.boolean(),
  allergens: z.array(z.string()), price: money, prep_minutes: minutes,
  rating, spice_level: z.number().int().min(0).max(5), eta_minutes: minutes
});
const restaurant = z.strictObject({
  id: restaurantId, name: z.string(), city: catalogueCity, cuisine: z.string(),
  rating, price_band: z.number().int().min(1).max(4), is_open: z.boolean()
});
const searchResult = z.strictObject({
  restaurants: z.array(restaurant.extend({
    dishes: z.array(dish), eta_minutes: minutes, distance_km: z.number().nonnegative()
  })),
  page: z.number().int().min(1).max(100), limit: z.number().int().min(1).max(20),
  total: z.number().int().nonnegative()
});
const menu = z.strictObject({ restaurant, dishes: z.array(dish) });
const cart = z.strictObject({
  id: z.uuid().nullable(), version: z.number().int().nonnegative(), restaurant_id: restaurantId.optional(),
  items: z.array(z.strictObject({ dish, quantity, line_total: money })),
  total: money, budget: budget.optional(), eta_minutes: minutes.optional(),
  warnings: z.array(z.strictObject({ code: z.string(), message: z.string(), dish_id: dishId.optional() }))
});
const preview = placeOrderInput.extend({
  cart, address: z.string(), simulated: z.literal(true), expires_at: dateTime,
  confirmations_required: z.union([z.literal(1), z.literal(2)]), approval_step: z.literal(1)
});
const challenge = placeOrderInput.extend({
  status: z.literal('CONFIRMATION_REQUIRED'), approval_step: z.literal(2),
  confirmations_required: z.literal(2), expires_at: dateTime, total: money
});
export const orderStatus = z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']);
export const orderDto = z.strictObject({
  id: orderId, status: orderStatus, simulated: z.literal(true), restaurant_id: restaurantId,
  restaurant_name: z.string(), city: catalogueCity, address: z.string(), total: money,
  budget: budget.optional(), eta_minutes: minutes, created_at: dateTime,
  estimated_delivery_at: dateTime, cancelled_at: dateTime.optional(),
  items: z.array(z.strictObject({ dish_id: dishId, name: z.string(), quantity, unit_price: money, line_total: money })),
  events: z.array(z.strictObject({ status: orderStatus, occurred_at: dateTime }))
});
const order = orderDto;
const orderInput = z.strictObject({ order_id: orderId });
const editCart = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('set_quantity'), dish_id: dishId, quantity: setCartQuantity.shape.quantity }),
  z.strictObject({ action: z.literal('clear') }),
  replaceCartItem.extend({ action: z.literal('replace') })
]);

export const mcpTools = {
  search_restaurants: { input: searchQuery, output: searchResult },
  get_menu: { input: menuQuery.extend({ restaurant_id: restaurantId }), output: menu },
  add_to_cart: { input: addCartItem, output: cart },
  view_cart: { input: previewInput, output: cart },
  preview_order: { input: previewInput, output: preview },
  place_order: { input: placeOrderInput, output: z.union([order, challenge]) },
  track_order: { input: orderInput, output: order },
  cancel_order: { input: orderInput, output: order },
  edit_cart: { input: editCart, output: cart }
} as const;

export type McpToolName = keyof typeof mcpTools;
export type McpInput<Name extends McpToolName> = z.input<(typeof mcpTools)[Name]['input']>;
export type McpOutput<Name extends McpToolName> = z.output<(typeof mcpTools)[Name]['output']>;

export const mcpToolError = z.strictObject({
  error: z.strictObject({
    code: z.string(), message: z.string(),
    details: z.union([
      z.record(z.string(), z.string()),
      z.array(z.strictObject({ path: z.string(), code: z.string() }))
    ]).optional()
  })
});

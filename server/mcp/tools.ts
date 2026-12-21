import { ToolSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { mcpToolError, mcpTools, type McpToolName } from '../../shared/mcp.ts';
import { cartGuard, type CartGuard } from '../../shared/genie-cart.ts';
import { addItem, clearCart, replaceItem, setItemQuantity, viewCart } from '../commerce/cart.ts';
import { getMenu, searchRestaurants } from '../commerce/catalogue.ts';
import { placeOrder, previewOrder } from '../commerce/checkout.ts';
import type { Clock } from '../commerce/lifecycle.ts';
import { cancelOrder, trackOrder } from '../commerce/orders.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { toolFailure, toolResult } from './results.ts';

type RegisteredTool = {
  definition: Tool;
  call: (userId: string, args: unknown, guard: unknown) => Promise<CallToolResult>;
};

function registerTool<Input extends z.ZodType, Output extends Record<string, unknown>>(
  name: McpToolName,
  schemas: { input: Input; output: z.ZodType<Output> },
  description: string,
  execute: (userId: string, args: z.output<Input>, guard?: CartGuard) => Promise<unknown>
): RegisteredTool {
  const { input, output } = schemas;
  return {
    definition: ToolSchema.parse({
      name, description,
      inputSchema: { ...z.toJSONSchema(input, { io: 'input', target: 'draft-07' }), type: 'object' },
      outputSchema: {
        ...z.toJSONSchema(z.union([output, mcpToolError]), { target: 'draft-07' }), type: 'object'
      }
    }),
    async call(userId, args, guard) {
      try {
        const result = await execute(userId, input.parse(args), cartGuard.optional().parse(guard));
        const validated = output.safeParse(result);
        if (!validated.success) return toolFailure(undefined);
        return toolResult(validated.data);
      } catch (error) {
        return toolFailure(error);
      }
    }
  };
}

export function createTools(db: PrismaClient, clock: Clock) {
  const tools = [
    registerTool('search_restaurants', mcpTools.search_restaurants,
      'Find open restaurants and eligible dishes in your saved city. All filters are optional: city, name, cuisine, dish, query, diet, allergens, budget, price, rating, ETA, distance and spice. Extra dietary and allergen filters narrow saved restrictions. Use page and limit for ranked results. An empty list means no match.',
      (userId, args) => searchRestaurants(db, userId, args)),
    registerTool('get_menu', mcpTools.get_menu,
      'Read the eligible menu for a required restaurant_id. Optionally narrow by the same filters as search, excluding pagination. Closed or out-of-city restaurants are rejected. Keep distinct dish IDs even when names match.',
      (userId, { restaurant_id, ...filters }) => getMenu(db, userId, restaurant_id, filters)),
    registerTool('add_to_cart', mcpTools.add_to_cart,
      'Add a positive quantity to the existing cart line for the required dish_id. Optional restaurant_id must match the dish. Set the optional whole-cart INR budget only with user consent. The server calculates prices and rejects policy conflicts and cross-restaurant additions.',
      (userId, args, guard) => addItem(db, userId, args, guard)),
    registerTool('view_cart', mcpTools.view_cart,
      'Read your current cart, including quantities, prices, total, budget and warnings. Takes no arguments and returns an empty cart when there are no items.',
      userId => viewCart(db, userId)),
    registerTool('preview_order', mcpTools.preview_order,
      'Preview the current cart and receive a confirmation ID valid for five minutes. Takes no arguments. Show the total and request explicit approval. Above INR 2,000 the preview requires two separate approvals.',
      (userId, args) => previewOrder(db, userId, args, clock)),
    registerTool('place_order', mcpTools.place_order,
      'Submit the required confirmation_id after explicit user approval for that stage. A high-value first approval returns CONFIRMATION_REQUIRED with a new ID and the original deadline. Collect a separate approval before submitting that ID. Expired, stale and used credentials are rejected. An owned final replay may include the existing order_id.',
      (userId, args) => placeOrder(db, userId, args, clock)),
    registerTool('track_order', mcpTools.track_order,
      'Read the current simulated status and event history for a required order_id. Only orders you own are available.',
      (userId, { order_id }) => trackOrder(db, userId, order_id, clock)),
    registerTool('cancel_order', mcpTools.cancel_order,
      'Cancel the order you own with the required order_id before dispatch. A repeated cancellation returns the existing cancellation. Dispatched or delivered orders cannot be cancelled.',
      (userId, { order_id }) => cancelOrder(db, userId, order_id, clock)),
    registerTool('edit_cart', mcpTools.edit_cart,
      'Edit your cart after user authorization. Use set_quantity with dish_id and an absolute quantity from 0 to 99 (0 removes it), clear to empty the cart, or replace with dish_id, replacement_dish_id and quantity from 1 to 99. A replacement must be a new line from the same restaurant and satisfy the current cart policy and budget. Failed changes leave the cart intact. Meaningful edits invalidate checkout previews.',
      (userId, input, guard) => {
        if (input.action === 'clear') return clearCart(db, userId, guard);
        if (input.action === 'set_quantity') {
          return setItemQuantity(db, userId, input.dish_id, {
            quantity: input.quantity, ...(input.quantity > 0 && guard?.budget_override !== undefined ? { budget: guard.budget_override } : {})
          }, guard);
        }
        const { action: _action, ...replacement } = input;
        return replaceItem(db, userId, replacement, guard);
      })
  ];
  return new Map(tools.map(tool => [tool.definition.name, tool]));
}

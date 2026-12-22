import { z } from 'zod';
import { orderId } from './checkout.ts';
import { orderDto, orderStatus } from './mcp.ts';

export { orderDto, orderStatus };
export type OrderStatus = z.output<typeof orderStatus>;
export type OrderDto = z.output<typeof orderDto>;

export const TERMINAL_ORDER_STATUSES = ['DELIVERED', 'CANCELLED'] as const;
export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

export const orderStreamEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('snapshot'), order: orderDto }),
  z.strictObject({ type: z.literal('status'), order: orderDto })
]);
export type OrderStreamEvent = z.output<typeof orderStreamEvent>;

export const orderStreamFrame = z.strictObject({
  id: z.string(),
  order_id: orderId,
  revision: z.number().int().nonnegative(),
  event: orderStreamEvent
});
export type OrderStreamFrame = z.output<typeof orderStreamFrame>;

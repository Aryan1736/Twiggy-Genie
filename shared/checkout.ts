import { z } from 'zod';

export const previewInput = z.strictObject({});
export const placeOrderInput = z.strictObject({
  confirmation_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});
export const orderId = z.uuid();

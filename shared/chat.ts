import { z } from 'zod';
import { genieEvent, previewDisplay, shoppingConstraints } from './genie.ts';

export const checkoutPhase = z.enum([
  'NONE', 'AWAITING_FIRST', 'AWAITING_SECOND', 'PLACING_FIRST', 'PLACING_FINAL',
  'COMPLETED', 'REJECTED', 'EXPIRED', 'INVALIDATED'
]);
export const chatId = z.uuid().transform(value => value.toLowerCase());
const limit = z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(50)).optional();
export const conversationQuery = z.strictObject({
  limit, cursor: z.string().max(70).transform((value, ctx) => {
    const [updated_at, id, extra] = value.split('~');
    if (!updated_at || !id || extra !== undefined ||
      !z.iso.datetime({ precision: 3 }).safeParse(updated_at).success || !z.uuid().safeParse(id).success) {
      ctx.addIssue({ code: 'custom', message: 'Invalid conversation cursor.' });
      return z.NEVER;
    }
    return { updated_at, id: id.toLowerCase() };
  }).optional()
});
export const historyQuery = z.strictObject({ limit, before: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).optional() });

export const chatFrame = z.strictObject({
  id: z.string(), conversation_id: z.uuid(), message_id: z.uuid(),
  index: z.number().int().nonnegative(), event: genieEvent
});
export type ChatFrame = z.output<typeof chatFrame>;

export const conversationCreated = z.strictObject({ id: z.uuid(), updated_at: z.iso.datetime() });
export const conversationList = z.strictObject({
  conversations: z.array(conversationCreated.extend({ phase: checkoutPhase })), next_cursor: z.string().nullable()
});
export const chatTurn = z.strictObject({
  conversation_id: z.uuid(), message_id: z.uuid(), sequence: z.number().int().positive(), message: z.string(),
  status: z.enum(['processing', 'settled']), events: z.array(chatFrame)
});
export const conversationHistory = conversationCreated.extend({
  phase: checkoutPhase, preview: previewDisplay.nullable(), recovery_preview_id: z.uuid().optional(),
  clarification: z.string().nullable(), constraints: shoppingConstraints,
  turns: z.array(chatTurn), next_before: z.number().int().positive().nullable()
});
export type ConversationHistory = z.output<typeof conversationHistory>;
export type ConversationList = z.output<typeof conversationList>;
export type ChatTurn = z.output<typeof chatTurn>;

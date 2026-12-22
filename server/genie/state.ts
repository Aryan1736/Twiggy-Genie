import type { z } from 'zod';
import { genieMessage, previewDisplay, shoppingConstraints, type GenieEvent } from '../../shared/genie.ts';
import { withUserWrite } from '../commerce/user-transaction.ts';
import { isCurrentCheckoutPreview } from '../commerce/checkout.ts';
import { digest } from '../credentials.ts';
import { ApiError } from '../errors.ts';
import { Prisma, type GenieConversation, type PrismaClient } from '../generated/prisma/client.ts';

export type Message = z.output<typeof genieMessage>;
export type Receipt = GenieEvent[];
export type ListPage = { limit: number; cursor?: { updated_at: string; id: string } };
export type HistoryPage = { limit: number; before?: number };
export const operationLeaseMs = 90_000;
const retentionMs = 30 * 24 * 60 * 60_000;
const waiting = ['AWAITING_FIRST', 'AWAITING_SECOND'] as const;
const turnFields = { message_id: true, message: true, sequence: true, approved_stage: true, preview_id: true, receipt: true } as const;

export function problem(code: string, message: string, outcome: 'rejected' | 'uncertain' = 'rejected'): GenieEvent {
  return { type: 'error', code, message, outcome };
}

function complete(message_id: string, events: Receipt) {
  return [...events, { type: 'done', message_id }] satisfies Receipt;
}

function receipt(value: Prisma.JsonValue | null) {
  return value as Receipt | null;
}

async function settleInterrupted(tx: Prisma.TransactionClient, user_id: string, now: Date) {
  const interrupted = await tx.genieConversation.findMany({ where: { user_id, active_until: { lte: now } } });
  for (const row of interrupted) {
    if (!row.active_message) continue;
    await tx.genieTurn.update({ where: { user_id_message_id: { user_id, message_id: row.active_message } }, data: {
      receipt: complete(row.active_message, [expiredWork(row.phase)]) as Prisma.InputJsonValue
    } });
    await tx.genieConversation.update({ where: { id: row.id }, data: {
      active_message: null, active_until: null, ...(row.phase === 'PLACING_FIRST' ? invalidated : {})
    } });
  }
}

function expiredWork(phase: GenieConversation['phase']) {
  if (phase === 'PLACING_FIRST') {
    return problem('RENEW_APPROVALS', 'The first high-value approval response was lost. Request a fresh preview and approve both stages again.', 'uncertain');
  }
  if (phase === 'PLACING_FINAL') {
    return problem('PLACEMENT_UNCERTAIN', 'Placement may have completed. Use recovery for this checkout.', 'uncertain');
  }
  return problem('TURN_INTERRUPTED', 'This turn was interrupted. Check the current cart or order status before requesting another change.', 'uncertain');
}

export const invalidated = { phase: 'INVALIDATED', confirmation: null } as const;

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

export function createGenieState(db: PrismaClient, clock: () => Date) {
  function owned(tx: Prisma.TransactionClient, user_id: string, id: string) {
    return tx.genieConversation.findUnique({ where: { id_user_id: { id, user_id } } });
  }

  return {
    create(user_id: string) {
      return withUserWrite(db, user_id, async tx => {
        const now = clock();
        await settleInterrupted(tx, user_id, now);
        await tx.genieConversation.deleteMany({ where: {
          user_id, updated_at: { lt: new Date(now.getTime() - retentionMs) }, active_message: null
        } });
        if (await tx.genieConversation.count({ where: { user_id } }) >= 12) {
          throw new ApiError(409, 'CONVERSATION_LIMIT', 'This account has reached its conversation limit.');
        }
        return tx.genieConversation.create({ data: { user_id }, select: { id: true, updated_at: true } });
      });
    },
    list(user_id: string, page?: ListPage) {
      const cursor = page?.cursor;
      return db.genieConversation.findMany({ where: { user_id, ...(cursor ? {
        OR: [{ updated_at: { lt: new Date(cursor.updated_at) } }, { updated_at: new Date(cursor.updated_at), id: { gt: cursor.id } }]
      } : {}) }, take: page && page.limit + 1, orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        select: { id: true, updated_at: true, phase: true } });
    },
    async history(user_id: string, id: string, page?: HistoryPage) {
      const row = await db.genieConversation.findUnique({ where: { id_user_id: { id, user_id } }, select: {
        id: true, updated_at: true, phase: true, preview: true, confirmation: true, clarification: true, constraints: true,
        turns: { where: page?.before === undefined ? undefined : { sequence: { lt: page.before } },
          take: page && page.limit + 1, orderBy: { sequence: page ? 'desc' : 'asc' }, select: turnFields }
      } });
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Conversation not found.');
      const preview = row.preview === null ? null : previewDisplay.parse(row.preview);
      const awaiting = row.phase === 'AWAITING_FIRST' || row.phase === 'AWAITING_SECOND';
      const expired = awaiting && preview && new Date(preview.expires_at) <= clock();
      const stale = awaiting && !expired && page && page.before === undefined &&
        (!row.confirmation || !await isCurrentCheckoutPreview(db, user_id, row.confirmation, clock));
      const turns = page ? row.turns.slice(0, page.limit).reverse() : row.turns;
      return {
        id: row.id, updated_at: row.updated_at, next_before: page && row.turns.length > page.limit ? turns[0].sequence : null,
        phase: expired ? 'EXPIRED' as const : stale ? 'INVALIDATED' as const : row.phase,
        preview: awaiting && !expired && !stale ? preview : null,
        recovery_preview_id: row.phase === 'PLACING_FINAL' ? preview?.preview_id : undefined,
        clarification: row.clarification, constraints: shoppingConstraints.parse(row.constraints),
        turns: turns.map(turn => ({ ...turn, receipt: receipt(turn.receipt) }))
      };
    },
    async getTurn(user_id: string, id: string, message_id: string) {
      const where = { user_id_message_id: { user_id, message_id }, conversation_id: id };
      const turn = await db.genieTurn.findUnique({ where, select: {
        ...turnFields, conversation: { select: { active_until: true } }
      } });
      if (!turn) throw new ApiError(404, 'NOT_FOUND', 'Message not found.');
      const { conversation, ...data } = turn;
      const now = clock();
      if (data.receipt === null && conversation.active_until && conversation.active_until <= now) {
        return withUserWrite(db, user_id, async tx => {
          await settleInterrupted(tx, user_id, now);
          const settled = await tx.genieTurn.findUnique({ where, select: turnFields });
          if (!settled) throw new ApiError(404, 'NOT_FOUND', 'Message not found.');
          return { ...settled, receipt: receipt(settled.receipt) };
        });
      }
      return { ...data, receipt: receipt(data.receipt) };
    },
    claim(user_id: string, id: string, input: Message, safeText: string, immutableRetry = false) {
      return withUserWrite(db, user_id, async tx => {
        if (!await owned(tx, user_id, id)) throw new ApiError(404, 'NOT_FOUND', 'Conversation not found.');
        const now = clock();
        await settleInterrupted(tx, user_id, now);

        const { message_id, text } = input;
        const action = input.reply_to ? { type: 'consent' as const, ...input.reply_to } : input.action;
        const request_digest = digest(JSON.stringify(input));
        const duplicate = await tx.genieTurn.findUnique({ where: { user_id_message_id: { user_id, message_id } } });
        const row = await owned(tx, user_id, id) as GenieConversation;
        const preview = row.preview === null ? null : previewDisplay.parse(row.preview);
        const recovering = action?.type === 'recover' && row.phase === 'PLACING_FINAL' && action.preview_id === preview?.preview_id;
        if (duplicate) {
          if (duplicate.conversation_id !== id || duplicate.request_digest !== request_digest) {
            throw new ApiError(409, 'MESSAGE_CONFLICT', 'Use a new message ID for a different request.');
          }
          const cached = receipt(duplicate.receipt);
          // Only an explicit recovery request can retry, and only against its original final credential.
          if (immutableRetry || !recovering || !cached?.some(event => event.type === 'error' && event.code === 'PLACEMENT_UNCERTAIN')) {
            return { events: cached ?? [problem('TURN_IN_PROGRESS', 'This message is still processing.', 'uncertain')] };
          }
        }

        if (await tx.genieConversation.findFirst({ where: { user_id, active_message: { not: null } }, select: { id: true } })) {
          return { events: [problem('TURN_IN_PROGRESS', 'Another Genie turn is still processing.', 'uncertain')] };
        }
        const unresolved = await tx.genieConversation.findMany({
          where: { user_id, phase: 'PLACING_FINAL' }, select: { id: true, preview: true }
        });
        // While a final credential can still place, keep one account-wide checkout boundary.
        // After expiry the original conversation stays recoverable but a different conversation may shop again.
        if (!recovering && unresolved.some(pending => pending.id === id || pending.preview === null ||
          new Date(previewDisplay.parse(pending.preview).expires_at) > now)) {
          return { events: [expiredWork('PLACING_FINAL')] };
        }

        const count = await tx.genieTurn.count({ where: { conversation_id: id } });
        if (!duplicate && count >= 100 && !(recovering && count < 104)) {
          throw new ApiError(409, 'TURN_LIMIT', 'This conversation has reached its message limit.');
        }
        const awaiting = row.phase === 'AWAITING_FIRST' || row.phase === 'AWAITING_SECOND';
        let approved_stage: number | undefined;
        let phase = row.phase;
        let confirmation = row.confirmation;
        let immediate: GenieEvent | undefined;
        let clarification = row.clarification;
        if (awaiting && preview && new Date(preview.expires_at) <= now) {
          phase = 'EXPIRED';
          confirmation = null;
        }
        if (action?.type === 'consent') {
          const promptMatches = preview && action.preview_id === preview.preview_id && action.prompt_id === preview.prompt_id &&
            action.stage === preview.approval_step;
          if (phase === 'EXPIRED' && promptMatches) {
            immediate = problem('PREVIEW_EXPIRED', 'This preview expired. Request a fresh preview.');
          } else if (!awaiting || !promptMatches || !confirmation) {
            immediate = problem('APPROVAL_MISMATCH', 'Approval must refer to the current checkout stage.');
          } else {
            const decision = interpretConsent(text);
            if (decision === 'approve') {
              approved_stage = action.stage;
              phase = action.stage === 1 && preview.confirmations_required === 2 ? 'PLACING_FIRST' : 'PLACING_FINAL';
              clarification = null;
            } else if (decision === 'reject') {
              phase = 'REJECTED';
              confirmation = null;
              clarification = null;
              const isHi = /\p{Script=Devanagari}/u.test(text);
              const isHinglish = !isHi && /\b(?:nahi|nahin|nai|mat|abhi|karo|karna)\b/i.test(text);
              immediate = { type: 'assistant', text: isHi ? 'चेकआउट अस्वीकार कर दिया गया।' : isHinglish ? 'Checkout reject kar diya gaya hai.' : 'Checkout rejected.' };
            } else {
              const isHi = /\p{Script=Devanagari}/u.test(text);
              const isHinglish = !isHi && /\b(?:haan|han|nahi|nahin|lekin|par|agar|toh|pehle|karo|karna|chahiye|mat)\b/i.test(text);
              clarification = isHi
                ? 'किसी भी बदलाव से अलग, दिखाए गए चेकआउट की पुष्टि या अस्वीकार करें।'
                : isHinglish
                  ? 'Kisi bhi badlav se alag, dikhaye gaye checkout ko confirm ya reject karein.'
                  : 'Confirm or reject the displayed checkout separately from any changes.';
              immediate = { type: 'clarification', text: clarification };
            }
          }
        }
        if (action?.type === 'recover' && !recovering) immediate = problem('NO_RECOVERY', 'No matching uncertain placement is pending.');

        if (action && ['preview', 'add', 'edit', 'constraints'].includes(action.type)) {
          // Cart writes and constraints changes can supersede consent in every conversation on this account.
          await tx.genieConversation.updateMany({ where: { user_id, phase: { in: [...waiting] } }, data: invalidated });
          if (phase === 'AWAITING_FIRST' || phase === 'AWAITING_SECOND') {
            phase = 'INVALIDATED';
            confirmation = null;
          }
        }
        const events = immediate && complete(message_id, [immediate]);
        if (duplicate) {
          await tx.genieTurn.update({ where: { user_id_message_id: { user_id, message_id } }, data: { receipt: Prisma.DbNull } });
        } else {
          await tx.genieTurn.create({ data: {
            user_id, conversation_id: id, message_id, message: safeText, request_digest, sequence: count + 1,
            approved_stage, preview_id: approved_stage ? preview?.preview_id : undefined,
            receipt: events as Prisma.InputJsonValue | undefined
          } });
        }
        const conversation = await tx.genieConversation.update({ where: { id }, data: {
          phase, confirmation, clarification,
          active_message: events ? null : message_id, active_until: events ? null : new Date(now.getTime() + operationLeaseMs)
        } });
        return events ? { events } : { conversation };
      });
    },
    beforeChange(user_id: string, claimed: GenieConversation, constraints?: Prisma.InputJsonValue) {
      return withUserWrite(db, user_id, async tx => {
        const row = await owned(tx, user_id, claimed.id);
        if (!row?.active_message || row.active_message !== claimed.active_message ||
          row.active_until?.getTime() !== claimed.active_until?.getTime() || row.active_until! <= clock()) {
          throw new ApiError(409, 'TURN_INTERRUPTED', 'This turn is no longer active.');
        }
        await tx.genieConversation.updateMany({ where: { user_id, phase: { in: [...waiting] } }, data: invalidated });
        if (constraints) {
          await tx.genieConversation.update({ where: { id: claimed.id }, data: { constraints, clarification: null } });
        }
      });
    },
    finish(user_id: string, id: string, message_id: string, lease: Date, events: Receipt, changes: Prisma.GenieConversationUpdateInput) {
      return withUserWrite(db, user_id, async tx => {
        const row = await owned(tx, user_id, id);
        const turn = await tx.genieTurn.findUniqueOrThrow({ where: { user_id_message_id: { user_id, message_id } } });
        if (row?.active_message !== message_id || row.active_until?.getTime() !== lease.getTime()) {
          return receipt(turn.receipt) ?? [expiredWork(row?.phase ?? 'NONE')];
        }
        const result = complete(message_id, events);
        await tx.genieTurn.update({ where: { user_id_message_id: { user_id, message_id } }, data: {
          receipt: result as Prisma.InputJsonValue
        } });
        await tx.genieConversation.update({ where: { id }, data: { ...changes, active_message: null, active_until: null } });
        return result;
      });
    }
  };
}

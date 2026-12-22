import { Router } from 'express';
import type { RequestHandler, Response } from 'express';
import { z } from 'zod';
import { chatFrame, chatId, chatTurn, conversationCreated, conversationHistory, conversationList,
  conversationQuery, historyQuery, type ChatFrame } from '../../shared/chat.ts';
import { genieContextResponse } from '../../shared/context.ts';
import { genieMessage, type GenieEvent } from '../../shared/genie.ts';
import { ApiError, unauthenticated } from '../errors.ts';
import type { createGenie } from './service.ts';
import type { Receipt } from './state.ts';

type Genie = ReturnType<typeof createGenie>;
const streamLifetimeMs = 60_000;
const maxBufferedBytes = 64 * 1024;
const maxActiveTurns = 16;

function frame(conversation_id: string, message_id: string, index: number, event: GenieEvent): ChatFrame {
  return chatFrame.parse({ id: `${message_id}:${index}:${event.type}`, conversation_id, message_id, index, event });
}

function publicTurn(id: string, { message_id, sequence, message, receipt }: {
  message_id: string; sequence: number; message: string; receipt: Receipt | null;
}) {
  return chatTurn.parse({
    conversation_id: id, message_id, sequence, message, status: receipt ? 'settled' : 'processing',
    events: [{ type: 'turn_started' } as const, ...(receipt ?? [])].map((event, index) => frame(id, message_id, index, event))
  });
}

export function createChatApi(genie: Genie, protectBrowserWrite: RequestHandler, jsonOnly: RequestHandler, json: RequestHandler) {
  const router = Router();
  const active = new Set<Promise<unknown>>();
  let draining = false;

  router.use((req, _res, next) => {
    if (req.get('authorization') !== undefined) throw unauthenticated();
    next();
  });
  router.get('/context', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(genieContextResponse.parse(await genie.context(req)));
  });
  router.post('/conversations', protectBrowserWrite, jsonOnly, json, async (req, res) => {
    z.strictObject({}).parse(req.body);
    const row = await genie.create(req);
    res.status(201).json(conversationCreated.parse({ id: row.id, updated_at: row.updated_at.toISOString() }));
  });
  router.get('/conversations', async (req, res) => {
    const { limit = 12, cursor } = conversationQuery.parse(req.query);
    const rows = await genie.list(req, { limit, cursor });
    const conversations = rows.slice(0, limit).map(row => ({ ...row, updated_at: row.updated_at.toISOString() }));
    const last = conversations.at(-1);
    res.json(conversationList.parse({
      conversations, next_cursor: last && rows.length > limit ? `${last.updated_at}~${last.id}` : null
    }));
  });
  router.get('/conversations/:id', async (req, res) => {
    const id = chatId.parse(req.params.id);
    const { limit = 20, before } = historyQuery.parse(req.query);
    const row = await genie.history(req, id, { limit, before });
    res.json(conversationHistory.parse({
      ...row, updated_at: row.updated_at.toISOString(), turns: row.turns.map(turn => publicTurn(id, turn))
    }));
  });
  router.get('/conversations/:id/messages/:messageId', async (req, res) => {
    const id = chatId.parse(req.params.id);
    const messageId = chatId.parse(req.params.messageId);
    const turn = publicTurn(id, await genie.getTurn(req, id, messageId));
    if (turn.status === 'processing') res.status(202).set('Retry-After', '2');
    res.json(turn);
  });
  router.post('/conversations/:id/messages', protectBrowserWrite, jsonOnly, json, async (req, res) => {
    if (draining) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'The chat server is restarting.');
    const id = chatId.parse(req.params.id);
    const input = genieMessage.parse(req.body);
    if (active.size >= maxActiveTurns) {
      res.set('Retry-After', '2');
      throw new ApiError(503, 'CHAT_BUSY', 'The chat service is at capacity. Try again shortly.');
    }
    const { message_id } = input;
    const stream = chatStream(res);
    let nextIndex = 0;
    function emit(index: number, event: GenieEvent) {
      // Keep the visible prefix ordered. Later events wait if an earlier event still needs a committed receipt.
      if (index !== nextIndex) return;
      stream.send(() => frame(id, message_id, index, event));
      nextIndex++;
    }
    const started = () => emit(0, { type: 'turn_started' });
    // The client socket owns delivery only. A claimed operation runs to a bounded settlement independently.
    const work = genie.send(req, id, input, undefined, { started, progress: emit });
    active.add(work);
    try {
      const receipt = await work;
      if (!receipt.some(event => event.type === 'done')) {
        const error = receipt.find(event => event.type === 'error');
        if (res.headersSent || res.destroyed) return;
        if (error?.code === 'TURN_IN_PROGRESS') res.set('Retry-After', '2');
        throw new ApiError(409, error?.code ?? 'TURN_INTERRUPTED', error?.message ?? 'Check message status before retrying.');
      }
      started();
      receipt.forEach((event, index) => emit(index + 1, event));
    } catch (error) {
      // A storage or process failure after opening SSE has no authoritative terminal receipt yet.
      if (!res.headersSent && !res.destroyed) throw error;
    } finally {
      active.delete(work);
      stream.close();
    }
  });
  return {
    router,
    async drain() {
      draining = true;
      await Promise.allSettled([...active]);
    }
  };
}

function chatStream(res: Response) {
  let heartbeat: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  function clear() {
    clearInterval(heartbeat);
    clearTimeout(deadline);
    res.off('close', clear);
  }
  function write(data: string) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength + Buffer.byteLength(data) > maxBufferedBytes) res.destroy();
    else res.write(data);
  }
  return {
    send(makeFrame: () => ChatFrame) {
      if (res.destroyed || res.writableEnded) return;
      try {
        const frame = makeFrame();
        if (!res.headersSent) {
          res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no' });
          res.once('close', clear);
          res.flushHeaders();
          heartbeat = setInterval(() => write(': heartbeat\n\n'), 10_000).unref();
          deadline = setTimeout(() => res.destroy(), streamLifetimeMs).unref();
        }
        write(`id: ${frame.id}\nevent: ${frame.event.type}\ndata: ${JSON.stringify(frame)}\n\n`);
      } catch {
        // Serialization and socket failures must never affect commerce or the durable receipt.
        res.destroy();
      }
    },
    close() {
      clear();
      if (res.headersSent && !res.destroyed && !res.writableEnded) res.end();
    }
  };
}

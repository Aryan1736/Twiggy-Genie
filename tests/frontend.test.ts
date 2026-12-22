import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streamGenieMessage } from '../web/src/api/sse.ts';
import { loadOrderHistory, type OrderHistoryPosition } from '../web/src/api/order-history.ts';
import type { ChatFrame, ChatTurn } from '../shared/chat.ts';
import type { PublicOrder } from '../shared/genie.ts';

const conversationId = '3212ffac-c63b-45a2-a71e-98d37cca4412';
const messageId = 'c107fb31-9529-446c-baef-38af2b24fad0';
const payload = { message_id: messageId, text: 'Review my order.', action: { type: 'preview' } } as const;
const start = { type: 'turn_started' } as const;
const done = { type: 'done', message_id: messageId } as const;

function frame(index: number, event: ChatFrame['event'], conversation_id = conversationId): ChatFrame {
  return { id: `${messageId}:${index}:${event.type}`, conversation_id, message_id: messageId, index, event };
}

function record(frame: ChatFrame, newline = '\n') {
  return [`id: ${frame.id}`, `event: ${frame.event.type}`, `data: ${JSON.stringify(frame)}`, '', ''].join(newline);
}

function streamFrom(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    }
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

test('stream preserves typed payload and decodes split UTF-8, CRLF, comments and duplicates', async (t) => {
  const frames = [frame(0, start), frame(1, { type: 'assistant', text: 'Total ₹272' }), frame(2, done)];
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    assert.equal(path, `/api/genie/conversations/${conversationId}/messages`);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(new Headers(options.headers).get('X-Twiggy-CSRF'), '1');
    assert.deepEqual(JSON.parse(String(options.body)), payload);
    return streamFrom(': heartbeat\r\n\r\n' + record(frames[0], '\r\n') +
      record(frames[1]) + record(frames[1]) + record(frames[2]));
  });
  const delivered: ChatFrame[] = [];
  assert.deepEqual(await streamGenieMessage(conversationId, payload, (value) => delivered.push(value)),
    { receivedDone: true, frames });
  assert.deepEqual(delivered, frames);
});

test('a truncated done record leaves the turn recoverable', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => streamFrom(record(frame(0, start)) + record(frame(1, done)).slice(0, -2)));
  const result = await streamGenieMessage(conversationId, payload, () => {});
  assert.equal(result.receivedDone, false);
  assert.equal(result.frames.length, 1);
});

test('foreign, malformed and missing-index frames cannot finish the current turn', async (t) => {
  const invalidRecords = [
    record(frame(1, done, '15d64eeb-6a37-4560-b640-78f76a9451b2')),
    record(frame(1, done)).replace('"type":"done"', '"type":"preview"'),
    record(frame(1, done)).replace('event: done', 'event: error'),
    record(frame(2, done)),
  ];
  for (const invalid of invalidRecords) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => streamFrom(record(frame(0, start)) + invalid));
    const received: ChatFrame[] = [];
    await assert.rejects(streamGenieMessage(conversationId, payload, (value) => received.push(value)));
    assert.deepEqual(received, [frame(0, start)]);
    fetch.mock.restore();
  }
});

test('fresh order history traverses conversation and turn cursors and resumes after a failed page', async (t) => {
  const secondId = '15d64eeb-6a37-4560-b640-78f76a9451b2';
  const order: PublicOrder = {
    id: '8f7f6e56-c075-49ae-9ada-71bb8821178b', status: 'PLACED', simulated: true,
    restaurant_id: 'R085', restaurant_name: 'Synthetic test restaurant', city: 'Bengaluru',
    address: 'Synthetic test address', total: 272, eta_minutes: 20,
    created_at: '2026-12-22T12:00:00.000Z', estimated_delivery_at: '2026-12-22T12:20:00.000Z',
    items: [], events: [],
  };
  const root = '/api/genie/conversations';
  const firstPage = `${root}?limit=12`;
  const nextPage = `${root}?limit=12&cursor=next`;
  const recent = `${root}/${conversationId}?limit=50`;
  const older = `${recent}&before=51`;
  const second = `${root}/${secondId}?limit=50`;
  const calls: string[] = [];
  const turn: ChatTurn = {
    conversation_id: conversationId, message_id: messageId, sequence: 1,
    message: 'Place order.', status: 'settled', events: [frame(0, { type: 'order', order })],
  };
  const history = (id: string, turns: ChatTurn[], next_before: number | null) =>
    Response.json({ id, updated_at: order.created_at, phase: 'COMPLETED', preview: null,
      clarification: null, turns, constraints: {}, next_before });
  let failed = false;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    calls.push(path);
    if (path === firstPage) return Response.json({ conversations: [{ id: conversationId }], next_cursor: 'next' });
    if (path === recent) return history(conversationId, [], 51);
    if (path === older && !failed) {
      failed = true;
      return new Response(null, { status: 503 });
    }
    if (path === older) return history(conversationId, [turn], null);
    if (path === nextPage) return Response.json({ conversations: [{ id: secondId }], next_cursor: null });
    if (path === second) return history(secondId, [], null);
    assert.fail(`Unexpected request: ${path}`);
  });
  const position: OrderHistoryPosition = { listed: false, conversations: [] };
  const orders: PublicOrder[] = [];
  const onOrders = (page: PublicOrder[]) => orders.push(...page);
  const signal = new AbortController().signal;
  await assert.rejects(loadOrderHistory(position, onOrders, signal));
  assert.equal(await loadOrderHistory(position, onOrders, signal), true);
  assert.deepEqual(calls, [firstPage, recent, older, older, nextPage, second]);
  assert.deepEqual(orders, [order]);
});

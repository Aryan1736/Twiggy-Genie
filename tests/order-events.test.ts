import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isOrderUpdateNewer,
  mergeOrderUpdate,
  OrderStreamManager,
  parseOrderStreamRecord,
  streamOrderEvents,
  type OrderStreamState,
} from '../web/src/api/order-stream.ts';
import type { OrderDto, OrderStatus, OrderStreamFrame } from '../shared/orders.ts';

const orderId = '8f7f6e56-c075-49ae-9ada-71bb8821178b';
const otherOrderId = '15d64eeb-6a37-4560-b640-78f76a9451b2';

const STATUS_SEQUENCE: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

function makeOrder(status: OrderStatus, eventCount?: number, id = orderId): OrderDto {
  const base = Date.parse('2026-12-22T12:00:00.000Z');
  const events: OrderDto['events'] = [];
  if (status === 'CANCELLED') {
    const pre = eventCount ? Math.max(1, eventCount - 1) : 2;
    for (let i = 0; i < Math.min(pre, 3); i++) {
      events.push({ status: STATUS_SEQUENCE[i], occurred_at: new Date(base + i * 2000).toISOString() });
    }
    const cancelled_at = new Date(base + 10_000).toISOString();
    events.push({ status: 'CANCELLED', occurred_at: cancelled_at });
    return {
      id,
      status,
      simulated: true,
      restaurant_id: 'R085',
      restaurant_name: 'Synthetic test restaurant',
      city: 'Bengaluru',
      address: 'Synthetic test address',
      total: 272,
      eta_minutes: 20,
      created_at: new Date(base).toISOString(),
      estimated_delivery_at: new Date(base + 20_000).toISOString(),
      cancelled_at,
      items: [{ dish_id: 'D2114', name: 'Mysore Masala Dosa', quantity: 1, unit_price: 272, line_total: 272 }],
      events,
    };
  }
  const idx = STATUS_SEQUENCE.indexOf(status);
  const count = eventCount ?? idx + 1;
  for (let i = 0; i < count; i++) {
    events.push({ status: STATUS_SEQUENCE[i], occurred_at: new Date(base + i * 2000).toISOString() });
  }
  return {
    id,
    status,
    simulated: true,
    restaurant_id: 'R085',
    restaurant_name: 'Synthetic test restaurant',
    city: 'Bengaluru',
    address: 'Synthetic test address',
    total: 272,
    eta_minutes: 20,
    created_at: new Date(base).toISOString(),
    estimated_delivery_at: new Date(base + 20_000).toISOString(),
    items: [{ dish_id: 'D2114', name: 'Mysore Masala Dosa', quantity: 1, unit_price: 272, line_total: 272 }],
    events,
  };
}

function makeFrame(type: 'snapshot' | 'status', order: OrderDto): OrderStreamFrame {
  const revision = order.events.length;
  return {
    id: `${order.id}:${revision}:${order.status}`,
    order_id: order.id,
    revision,
    event: { type, order },
  };
}

function serialize(frame: OrderStreamFrame, newline = '\n'): string {
  return [`id: ${frame.id}`, `event: ${frame.event.type}`, `data: ${JSON.stringify(frame)}`, '', ''].join(newline);
}

function chunkedSseResponse(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

test('isOrderUpdateNewer and mergeOrderUpdate reject regressed, duplicate, and foreign updates', () => {
  const placed = makeOrder('PLACED');
  const accepted = makeOrder('ACCEPTED');
  const preparing = makeOrder('PREPARING');
  const cancelled = makeOrder('CANCELLED', 3);
  const delivered = makeOrder('DELIVERED');
  const foreign = makeOrder('DELIVERED', 5, otherOrderId);

  assert.equal(isOrderUpdateNewer(placed, undefined), true);
  assert.equal(isOrderUpdateNewer(accepted, placed), true);
  assert.equal(isOrderUpdateNewer(placed, accepted), false);
  assert.equal(isOrderUpdateNewer(accepted, accepted), false);
  assert.equal(isOrderUpdateNewer(cancelled, preparing), true);
  assert.equal(isOrderUpdateNewer(preparing, cancelled), false);
  assert.equal(isOrderUpdateNewer(delivered, cancelled), false);
  assert.equal(isOrderUpdateNewer(cancelled, delivered), false);
  assert.equal(isOrderUpdateNewer(foreign, placed), false);

  assert.equal(mergeOrderUpdate(accepted, placed), accepted);
  assert.equal(mergeOrderUpdate(preparing, cancelled), cancelled);
});

test('parseOrderStreamRecord ignores heartbeats and validates matching id and event', () => {
  assert.equal(parseOrderStreamRecord(': heartbeat'), null);
  assert.equal(parseOrderStreamRecord(''), null);

  const frame = makeFrame('snapshot', makeOrder('PLACED'));
  assert.deepEqual(parseOrderStreamRecord(serialize(frame).trim()), frame);

  const badEvent = serialize(frame).replace('event: snapshot', 'event: status').trim();
  assert.throws(() => parseOrderStreamRecord(badEvent));

  const badId = serialize(frame).replace(`id: ${frame.id}`, 'id: wrong').trim();
  assert.throws(() => parseOrderStreamRecord(badId));
});

test('streamOrderEvents decodes split UTF-8, CRLF, ignores duplicates and stale revisions', async (t) => {
  const placed = makeFrame('snapshot', makeOrder('PLACED'));
  const accepted = makeFrame('status', makeOrder('ACCEPTED'));
  const stale = makeFrame('status', makeOrder('PLACED'));
  const delivered = makeFrame('status', makeOrder('DELIVERED'));

  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, `/api/orders/${orderId}/events`);
    assert.equal(init.credentials, 'same-origin');
    return chunkedSseResponse(
      ': heartbeat\r\n\r\n' +
      serialize(placed, '\r\n') +
      serialize(accepted) +
      serialize(accepted) +
      serialize(stale) +
      serialize(delivered)
    );
  });

  let opened = false;
  const frames: OrderStreamFrame[] = [];
  const result = await streamOrderEvents(orderId, {
    onOpen: () => { opened = true; },
    onFrame: (frame) => frames.push(frame),
  });

  assert.equal(opened, true);
  assert.equal(result.endedNormally, true);
  assert.deepEqual(frames.map((f) => f.event.order.status), ['PLACED', 'ACCEPTED', 'DELIVERED']);
});

test('streamOrderEvents rejects frames belonging to a different order', async (t) => {
  const wrongOrderFrame = makeFrame('snapshot', makeOrder('PLACED', 1, otherOrderId));
  t.mock.method(globalThis, 'fetch', async () => chunkedSseResponse(serialize(wrongOrderFrame)));
  await assert.rejects(streamOrderEvents(orderId, { onFrame: () => {} }));
});

test('OrderStreamManager deduplicates streams, skips terminal orders, and cleans up on reset/unmount', async (t) => {
  const fetchCalls: string[] = [];
  const abortedSignals: AbortSignal[] = [];

  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    fetchCalls.push(path);
    const signal = init.signal!;
    abortedSignals.push(signal);
    const stream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(serialize(makeFrame('snapshot', makeOrder('PLACED')))));
        signal.addEventListener('abort', () => {
          try { controller.close(); } catch { /* already closed */ }
        }, { once: true });
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  });

  const states: Array<{ id: string; state: OrderStreamState }> = [];
  const updates: OrderDto[] = [];
  const manager = new OrderStreamManager({
    onOrder: (order) => updates.push(order),
    onStateChange: (id, state) => states.push({ id, state }),
    onAuthExpired: () => {},
  });

  // Terminal orders must not open subscriptions.
  manager.sync([makeOrder('DELIVERED', 5, otherOrderId)]);
  assert.equal(fetchCalls.length, 0);

  // Syncing the same non-terminal order multiple times opens only one stream.
  const active = makeOrder('PLACED');
  manager.sync([active]);
  manager.sync([active]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetchCalls.length, 1);
  assert.ok(states.some((s) => s.id === orderId && s.state === 'live'));

  // Authoritative cancellation closes the stream immediately and prevents stale regressions.
  manager.notifyOrder(makeOrder('CANCELLED', 2));
  assert.equal(abortedSignals[0].aborted, true);
  assert.equal(states.at(-1)?.state, 'idle');

  // Re-syncing after reset or account switch cleanly aborts any active stream.
  manager.sync([makeOrder('ACCEPTED')]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetchCalls.length, 2);
  manager.reset();
  assert.equal(abortedSignals[1].aborted, true);
  assert.equal(states.at(-1)?.state, 'idle');
});

test('OrderStreamManager marks unavailable on 404 and supports manual reconnect', async (t) => {
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempt++;
    if (attempt === 1) {
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Order not found.' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return chunkedSseResponse(serialize(makeFrame('snapshot', makeOrder('DELIVERED'))));
  });

  const states: OrderStreamState[] = [];
  const updates: OrderDto[] = [];
  const manager = new OrderStreamManager({
    onOrder: (order) => updates.push(order),
    onStateChange: (_id, state) => states.push(state),
    onAuthExpired: () => {},
  });

  const order = makeOrder('PLACED');
  manager.sync([order]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(states.at(-1), 'unavailable');

  // Manual refresh triggers reconnect and receives authoritative terminal state.
  manager.reconnect(order);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(attempt, 2);
  assert.equal(updates.at(-1)?.status, 'DELIVERED');
  assert.equal(states.at(-1), 'idle');
  manager.reset();
});

test('OrderStreamManager stops immediately on 401 without retrying', async (t) => {
  let attempts = 0;
  let expired = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    return new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'Sign in required.' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const manager = new OrderStreamManager({
    baseBackoffMs: 10,
    maxBackoffMs: 20,
    onOrder: () => {},
    onStateChange: () => {},
    onAuthExpired: () => { expired++; },
  });

  manager.sync([makeOrder('PLACED')]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(attempts, 1);
  assert.equal(expired, 1);
});

test('OrderStreamManager bounds retries on repeated network failure and recovers after healthy close', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    throw new TypeError('network down');
  });

  const states: OrderStreamState[] = [];
  const manager = new OrderStreamManager({
    maxRetries: 2,
    baseBackoffMs: 10,
    maxBackoffMs: 20,
    onOrder: () => {},
    onStateChange: (_id, state) => states.push(state),
    onAuthExpired: () => {},
  });

  manager.sync([makeOrder('PLACED')]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(attempts, 3); // initial + 2 retries
  assert.equal(states.at(-1), 'unavailable');
  manager.reset();

  // Healthy stream close (e.g. lifetime cap) reconnects and recovers missed transition.
  let openCount = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    openCount++;
    if (openCount === 1) {
      return chunkedSseResponse(serialize(makeFrame('snapshot', makeOrder('PLACED'))));
    }
    return chunkedSseResponse(serialize(makeFrame('snapshot', makeOrder('DELIVERED'))));
  });

  const updates: OrderDto[] = [];
  const recoveryManager = new OrderStreamManager({
    baseBackoffMs: 10,
    maxBackoffMs: 20,
    onOrder: (order) => updates.push(order),
    onStateChange: () => {},
    onAuthExpired: () => {},
  });

  recoveryManager.sync([makeOrder('PLACED')]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(openCount, 2);
  assert.equal(updates.at(-1)?.status, 'DELIVERED');
  recoveryManager.reset();
});

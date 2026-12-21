import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderId, placeOrderInput, previewInput } from '../shared/checkout.ts';
import { dueEvents, scheduleOrder } from '../server/commerce/lifecycle.ts';

test('checkout accepts only the opaque approval field and validates order IDs', () => {
  const id = 'A'.repeat(43);
  assert.ok(previewInput.safeParse({}).success);
  assert.ok(!previewInput.safeParse({ total: 1 }).success);
  assert.ok(placeOrderInput.safeParse({ confirmation_id: id }).success);
  for (const input of [{}, { confirmation_id: '' }, { confirmation_id: id, total: 1 },
    { confirmation_id: id, user_id: 'other' }, { confirmation_id: id, high_value_confirmed: true }]) {
    assert.ok(!placeOrderInput.safeParse(input).success);
  }
  assert.ok(orderId.safeParse('65d73fef-775a-461a-8fdd-ef9e75316441').success);
  assert.ok(!orderId.safeParse('O001').success);
});

test('persisted schedule advances at inclusive boundaries and clamps zero travel', () => {
  const created_at = new Date('2026-01-01T12:00:00Z');
  const order = { created_at, status: 'PLACED' as const, ...scheduleOrder(created_at, 12, 12) };
  const ms = created_at.getTime();
  assert.deepEqual(dueEvents(order, new Date(ms + 1999)), []);
  assert.deepEqual(dueEvents(order, new Date(ms + 2000)), [{ status: 'ACCEPTED', occurred_at: order.accepted_due_at }]);
  assert.equal(order.preparing_due_at.getTime(), ms + 5000);
  assert.equal(order.dispatch_due_at.getTime(), ms + 17000);
  assert.equal(order.estimated_delivery_at.getTime(), ms + 18000);
  assert.deepEqual(dueEvents(order, order.estimated_delivery_at).map(event => event.status),
    ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
});

test('terminal states and earlier clocks never produce regressive events', () => {
  const created_at = new Date('2026-01-01T12:00:00Z');
  const schedule = { created_at, ...scheduleOrder(created_at, 12, 20) };
  assert.deepEqual(dueEvents({ ...schedule, status: 'PREPARING' }, created_at), []);
  for (const status of ['CANCELLED', 'DELIVERED'] as const) {
    assert.deepEqual(dueEvents({ ...schedule, status }, schedule.estimated_delivery_at), []);
  }
});

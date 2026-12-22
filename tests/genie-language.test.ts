import assert from 'node:assert/strict';
import test from 'node:test';
import { mutationIntent, shoppingFromText, simpleCourseRequest, unsupportedAllergy, wantsPreview } from '../server/genie/language.ts';
import { redact } from '../server/genie/redaction.ts';

test('only unambiguous course requests with supported qualifiers bypass model search', () => {
  assert.equal(simpleCourseRequest("I'd like a dessert within ₹240 without tree nuts."), 'dessert');
  assert.equal(simpleCourseRequest('Please suggest a Jain meal under INR 320?'), 'meal');
  for (const text of [
    'Something nice under 300', 'Find mango kulfi', 'Find Chinese dinner', 'Dinner from Grill Cafe',
    'Dinner in Mumbai', 'Dinner within 20 minutes', 'No dessert', 'Add a dessert',
    'Dessert if it is under 180', 'Dessert without sesame', 'Dessert under 9999999999'
  ]) assert.equal(simpleCourseRequest(text), undefined, text);
});

test('explicit cart grammar separates a concrete change from checkout and conditional language', () => {
  assert.deepEqual(mutationIntent('Please add one Mysore Masala Dosa (Regular).'), {
    kind: 'add', name: 'mysore masala dosa (regular)', count: 1
  });
  assert.deepEqual(mutationIntent('Do D2114 add karo'), { kind: 'add', name: 'd2114', count: 2 });
  assert.deepEqual(mutationIntent('make it two'), { kind: 'set', name: undefined, count: 2 });
  assert.deepEqual(mutationIntent('remove D2114 from my cart'), { kind: 'set', name: 'd2114', count: 0 });
  assert.equal(mutationIntent('yes, but remove the dessert'), undefined);
  assert.equal(mutationIntent('If they are out, clear the cart'), undefined);
  assert.equal(wantsPreview('checkout please'), true);
  assert.equal(wantsPreview('place this order'), false);
});

test('shopping text retains exclusions and distinguishes discovery cap, item price, ETA and shopping budget', () => {
  const first = shoppingFromText('Spicy Jain food without peanuts and dairy under INR 300 in 30 minutes.', {});
  assert.deepEqual(first, { allergens: ['peanut', 'dairy'], diet: 'jain', discovery_budget: 300, min_spice: 3, max_eta_minutes: 30 });
  assert.deepEqual(shoppingFromText('Find vegetarian food under ₹500 each', first), { ...first, max_dish_price: 500 });
  assert.deepEqual(shoppingFromText('Set my shopping budget to ₹600', first), { ...first, shopping_budget: 600 });
  assert.equal(shoppingFromText('Arrive within 25 minutes', {}).discovery_budget, undefined);
  assert.equal(shoppingFromText('Spicy food under 300.99', {}).discovery_budget, undefined);
  assert(unsupportedAllergy('I am allergic to peanuts and sesame.'));
  assert(!unsupportedAllergy('I am allergic to peanuts and dairy.'));
});

test('redaction strips sensitive text while preserving dish IDs and shopping language', () => {
  const raw = 'D2114, a@example.test, 12.971600, 77.594600, postgres://name:password@example.test/db, Bearer ' +
    'x'.repeat(43) + ', Exact Delivery Location, AIza' + 'x'.repeat(35);
  const result = redact(raw, ['exact delivery location']);
  assert.equal(result, 'D2114, [email], [coordinates], [url] [credential], [private], [credential]');
  const opaque = '-' + 'A'.repeat(42);
  assert.equal(redact('Session=' + opaque), 'Session=[credential]');
});

test('explicit order totals are spending ceilings while price discovery stays separate', () => {
  assert.deepEqual(shoppingFromText('Find a meal under INR 300.', {}), { discovery_budget: 300 });
  assert.deepEqual(shoppingFromText('Order a meal under INR 300.', {}), { total_limit: 300 });
  assert.deepEqual(shoppingFromText('My total budget is INR 600.', { total_limit: 300, allergens: ['peanut'] }),
    { shopping_budget: 600, allergens: ['peanut'] });
  assert(unsupportedAllergy('A meal without peanuts and sesame.'));
  assert.deepEqual(shoppingFromText("I'm allergic to peanuts, dairy, and gluten.", {}).allergens, ['peanut', 'dairy', 'gluten']);
  assert.deepEqual(shoppingFromText('I have a peanut allergy.', {}).allergens, ['peanut']);
});

test('bounded follow-ups recognize exact conversational actions without authorizing a question', () => {
  assert.deepEqual(mutationIntent('Add two of those'), { kind: 'add', name: '', count: 2, suggested: true });
  assert.deepEqual(mutationIntent("I'll take that dosa"), { kind: 'add', name: 'dosa', count: 1, suggested: true });
  assert.deepEqual(mutationIntent('Actually, just one.'), { kind: 'set', count: 1 });
  assert.deepEqual(mutationIntent('Cancel that order.'), { kind: 'cancel', order: '', latest: false });
  assert.equal(mutationIntent('Add two of those?'), undefined);
  assert.equal(mutationIntent('Keep everything else the same.'), undefined);
  assert(wantsPreview('Order this.'));
});

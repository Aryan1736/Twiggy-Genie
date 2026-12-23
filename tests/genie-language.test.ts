import assert from 'node:assert/strict';
import test from 'node:test';
import { categoryTerm } from '../server/genie/discovery.ts';
import { mutationIntent, needsSpendingScope, shoppingFromText, simpleCourseRequest, unsupportedAllergy, wantsPreview } from '../server/genie/language.ts';
import { shoppingPolicy } from '../server/genie/shopping.ts';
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
test('explicit allergy lists persist their known labels and fail closed for unknown labels', () => {
  const cases = [
    ["I can't eat peanuts.", ['peanut'], false],
    ['I cannot eat peanuts.', ['peanut'], false],
    ["I'm allergic to peanuts.", ['peanut'], false],
    ["I'm severely allergic to peanuts.", ['peanut'], false],
    ['I am highly allergic to sesame.', [], true],
    ['I have a peanut allergy.', ['peanut'], false],
    ['I have a sesame allergy.', [], true],
    ['No peanuts or dairy.', ['peanut', 'dairy'], false],
    ['No peanuts, I am vegetarian.', ['peanut'], false],
    ['Find dinner without peanuts, sesame.', ['peanut'], true],
    ['I am allergic to peanuts, dairy and sesame.', ['peanut', 'dairy'], true],
    ['Avoid peanuts and soy.', ['peanut', 'soy'], false],
    ['Peanut-free food.', ['peanut'], false],
    ['I have an allergy to peanuts and sesame.', ['peanut'], true],
    ['Peanuts are not safe for me.', ['peanut'], false],
    ['Mujhe moongfali se allergy hai.', ['peanut'], false],
    ['Moongfali nahi kha sakta.', ['peanut'], false],
    ['Peanut nahi, dairy bhi nahi.', ['peanut', 'dairy'], false],
    ['मुझे मूंगफली से एलर्जी है।', ['peanut'], false],
    ['मुझे तिल से एलर्जी है।', [], true],
    ["I can't eat peanuts and I'm allergic to sesame.", ['peanut'], true],
    ["I don't want peanuts.", ['peanut'], false],
    ["Don't add peanuts.", ['peanut'], false]
  ] as const;
  for (const [text, labels, unverified] of cases) {
    const policy = shoppingFromText(text, {});
    assert.deepEqual(policy.allergens ?? [], labels, text);
    assert.equal(Boolean(policy.unverified_allergy), unverified, text);
  }
  for (const text of ['I want peanut chutney.', 'Does this dish contain peanuts?', 'I like peanuts.',
    'My friend likes peanuts.', 'I am not allergic to peanuts.', 'I cannot eat spicy food.']) {
    assert.deepEqual(shoppingFromText(text, {}), {}, text);
  }
  const policy = shoppingFromText('No peanuts, sesame.', { allergens: ['dairy'] });
  assert.deepEqual(shoppingFromText("I'm not severely allergic to peanuts. Find dinner.", {}), {});
  assert.deepEqual(shoppingFromText("I'm not severely allergic to peanuts. Find dinner.", policy),
    { allergens: ['dairy', 'peanut'], unverified_allergy: true });
});

test('explicit maximum spend narrows the whole cart without promoting discovery limits', () => {
  for (const text of ['Do not spend more than 500.', "Don't spend more than ₹500.", 'Spend no more than 500 rupees.',
    'Keep the total under ₹500.', 'The entire order must cost at most ₹500.', 'Maximum total spend is ₹500.',
    '500 se zyada kharch mat karna.', 'Total 500 ke andar rakhna.', '५०० रुपये से ज्यादा खर्च मत करना।',
    'Keep the whole order under ₹500.']) {
    assert.deepEqual(shoppingFromText(text, {}), { total_limit: 500 }, text);
    assert.equal(mutationIntent(text), undefined, text);
    assert.equal(wantsPreview(text), false, text);
  }
  const saved = { city: 'Bengaluru', diet: 'nonveg' as const, allergens: [], budget: 1000 };
  const policy = shoppingPolicy(saved, shoppingFromText('Do not spend more than 500.', {}));
  assert.equal(policy.rules.ceiling, 500);
  assert.equal(shoppingPolicy({ ...saved, budget: 400 }, { total_limit: 500 }).rules.ceiling, 400);
  assert.deepEqual(shoppingFromText('My total budget is ₹500.', {}), { shopping_budget: 500 });
  assert.deepEqual(shoppingFromText('Find dishes under ₹200.', {}), { discovery_budget: 200 });
  assert.deepEqual(shoppingFromText('Show restaurants with meals under ₹300.', {}), { discovery_budget: 300 });
  assert.deepEqual(shoppingFromText('Each item should cost less than ₹150.', {}), { max_dish_price: 150 });
  assert.deepEqual(shoppingFromText('Keep it under ₹500.', {}), {});
  assert.deepEqual(shoppingFromText('Keep the total under 30 minutes.', {}), { max_eta_minutes: 30 });
  assert.equal(needsSpendingScope('Keep it under 30 minutes.'), false);
  assert.deepEqual(shoppingFromText('Maximum total spend is 2147483647.', {}), { total_limit: 2147483647 });
  assert.deepEqual(shoppingFromText('Maximum total spend is 2147483648.', {}), {});
  assert.deepEqual(shoppingFromText('Maximum total spend is 500.50.', {}), {});
});

test('eggetarian requests narrow the saved diet and persist across follow-ups', () => {
  assert.deepEqual(shoppingFromText('I am not eggetarian.', {}), {});
  assert.deepEqual(shoppingFromText('I am not eggetarian.', { diet: 'eggetarian' }), { diet: 'eggetarian' });
  for (const text of ['Find an eggetarian dinner.', 'I want eggetarian food.', 'Eggetarian meals under ₹300.',
    'Egg is fine, but no meat or fish.', 'Eggetarian khana chahiye.']) {
    const task = shoppingFromText(text, {});
    assert.equal(task.diet, 'eggetarian', text);
    assert.equal(shoppingFromText('Find another option.', task).diet, task.diet);
    for (const [diet, expected] of [['nonveg', 'eggetarian'], ['eggetarian', 'eggetarian'], ['veg', 'veg'], ['jain', 'jain']] as const) {
      assert.equal(shoppingPolicy({ city: 'Bengaluru', diet, allergens: [] }, task).filters.diet, expected);
    }
  }
});

test('categoryTerm ignores standalone diet labels on course lookups while preserving dish names', () => {
  for (const label of ['Jain', 'jain', 'veg', 'Vegetarian', 'eggetarian', 'nonveg', 'lunch', 'dessert']) {
    assert.equal(categoryTerm('meal', label), undefined, label);
    assert.equal(categoryTerm('dessert', label), undefined, label);
  }
  assert.equal(categoryTerm('meal', 'veg biryani'), 'veg biryani');
  assert.equal(categoryTerm('meal', 'jain paneer'), 'jain paneer');
  assert.equal(categoryTerm(undefined, 'Jain'), 'Jain');
});

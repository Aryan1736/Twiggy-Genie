import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addCartItem, searchQuery, setCartQuantity } from '../shared/commerce.ts';
import { matchesTerm } from '../server/commerce/catalogue.ts';

test('search validates and normalizes URL filters including zero values', () => {
  assert.deepEqual(searchQuery.parse({
    city: ' bengaluru ', budget: '0', min_rating: '4.5', max_eta_minutes: '0', min_spice: '0',
    exclude_allergens: ['eggs', ' tree nuts ', 'egg'], page: '100', limit: '20'
  }), {
    city: 'Bengaluru', budget: 0, min_rating: 4.5, max_eta_minutes: 0, min_spice: 0,
    exclude_allergens: ['egg', 'tree_nut'], page: 100, limit: 20
  });
  for (const input of [
    { max_price: '-1' }, { budget: '2147483648' }, { min_rating: '5.001' }, { max_distance_km: 'NaN' },
    { max_eta_minutes: '1441' }, { min_spice: '6' }, { page: '0' }, { page: '101' },
    { limit: '21' }, { limit: '' }, { limit: ['5', '10'] }, { exclude_allergens: 'unknown' }, { is_open: 'false' }
  ]) assert.equal(searchQuery.safeParse(input).success, false, JSON.stringify(input));
});

test('word boundaries preserve restaurant suffixes and match normalized catalogue names', () => {
  assert.equal(matchesTerm('Dosa Junction 70', 'Dosa Junction 7'), false);
  assert.equal(matchesTerm('Mysore Masala Dosa (Regular)', '  MASALA   dosa '), true);
  assert.equal(matchesTerm('Egg Fried Rice', 'egg-fried rice'), true);
  assert.equal(matchesTerm('Dosa Junction 7', '%'), false);
});

test('cart schemas allow bounded quantities and reject caller-controlled totals and ownership', () => {
  const add = { dish_id: 'D2114', quantity: 1 };
  assert.equal(addCartItem.safeParse({ ...add, budget: 0 }).success, true);
  for (const input of [
    { ...add, quantity: 0 }, { ...add, quantity: 1.5 }, { ...add, quantity: 100 }, { ...add, quantity: '1' },
    { ...add, dish_id: 'D-1' }, { ...add, user_id: 'someone-else' }, { ...add, price: 1 }
  ]) assert.equal(addCartItem.safeParse(input).success, false);
  assert.equal(setCartQuantity.safeParse({ quantity: 0 }).success, true);
  assert.equal(setCartQuantity.safeParse({ quantity: 0, budget: 500 }).success, false);
  assert.equal(setCartQuantity.safeParse({ quantity: 1, budget: null }).success, true);
  assert.equal(setCartQuantity.safeParse({ quantity: 1, total: 0 }).success, false);
});

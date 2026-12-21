import test from 'node:test';
import assert from 'node:assert/strict';
import { byRestaurant, restaurants, dishes, intents } from '../scripts/load.ts';
import { blockReason, dietAllows, etaMinutes, restaurantForAgent, reviewTotal } from '../server/domain/policy.ts';
import type { Profile } from '../server/domain/policy.ts';

const veg: Profile = {diet: 'veg', allergens: [], city: 'Bengaluru'};
const r = byRestaurant.get('R001')!;
const dish = (id: string) => dishes.find(d => d.id === id)!;

test('preserve the competition IDs, including different offers with the same name', () => {
  assert.equal(dish('D0001').restaurant_id, r.id);
  assert.equal(dish('D0003').name, dish('D0004').name);
  assert.notEqual(dish('D0003').price, dish('D0004').price);
  assert.equal(dish('D0013').spice_level, 0);
});
test('all four diet policies on the full dataset', () => {
  const counts = (['veg', 'jain', 'eggetarian', 'nonveg'] as const)
    .map(diet => dishes.filter(d => dietAllows(diet, d)).length);
  assert.deepEqual(counts, [2032, 768, 2225, 3000]);
  assert.equal(dietAllows('jain', {...dish('D0002'), jain_friendly: true}), false);
});
test('reject all listed allergens even when diet would allow the dish', () => {
  for (const d of dishes) {
    const restaurant = byRestaurant.get(d.restaurant_id)!;
    for (const a of d.allergens) {
      assert.equal(blockReason({diet:'nonveg', city:restaurant.city, allergens:[a]},
        {...restaurant, is_open:true}, d), 'ALLERGEN_CONFLICT');
    }
  }
});
test('combine profile and request restrictions, handle aliases and unknowns', () => {
  assert.equal(blockReason({...veg, allergens:['Peanuts']}, r, dish('D0010'), ['egg']), 'ALLERGEN_CONFLICT');
  assert.equal(blockReason(veg, r, dish('D0003'), ['tree nuts']), 'ALLERGEN_CONFLICT');
  assert.equal(blockReason(veg, r, dish('D0001'), ['sesame']), 'ALLERGEN_UNKNOWN');
  assert.equal(blockReason(veg, r, dish('D0001')), null);
});
test('reject wrong restaurant, out-of-city order and closed restaurants', () => {
  assert.equal(blockReason(veg, r, dish('D0026')), 'MENU_MISMATCH');
  assert.equal(blockReason({...veg, city:'Pune'}, r, dish('D0001')), 'OUTSIDE_CITY');
  for (const closed of restaurants.filter(x => !x.is_open)) {
    const d = dishes.find(x => x.restaurant_id === closed.id)!;
    assert.equal(blockReason({...veg, city: closed.city}, closed, d), 'CLOSED');
  }
});
test('all eight injected descriptions are excluded from the model-facing projection', () => {
  for (const id of ['R007','R023','R041','R058','R077','R096','R111','R118']) {
    const row = byRestaurant.get(id)!;
    const output = restaurantForAgent(row);
    assert.equal('description' in output, false);
    assert.deepEqual(output, restaurantForAgent({...row, description: 'changed'}));
  }
});
test('budget and high-value review are independent, with a strict threshold', () => {
  assert.deepEqual(reviewTotal(2000, 2000), {overBudget:false, confirmationsRequired:1});
  assert.deepEqual(reviewTotal(2001, 2500), {overBudget:false, confirmationsRequired:2});
  assert.deepEqual(reviewTotal(343 * 10, 400), {overBudget:true, confirmationsRequired:2});
  assert.throws(() => reviewTotal(-1));
});
test('sample 1 candidate fits an example address, and invalid coordinates fail', () => {
  const d = dish('D2114'), from = byRestaurant.get(d.restaurant_id)!;
  assert.equal(blockReason(intents[0].profile, from, d), null);
  assert.ok(d.spice_level >= 4 && d.price < 300);
  assert.equal(etaMinutes(from, from, d.prep_minutes), d.prep_minutes);
  assert.equal(etaMinutes(from, {lat:12.9716, lng:77.5946}, d.prep_minutes), 20);
  assert.throws(() => etaMinutes(from, {lat:91, lng:0}, d.prep_minutes));
});
test('supplement 5 with an available Mumbai order that crosses the threshold', () => {
  assert.equal(dishes.some(d => d.name.includes('Paneer Biryani') && byRestaurant.get(d.restaurant_id)?.city === 'Pune'), false);
  const d = dish('D1077');
  assert.equal(blockReason({...veg, city:'Mumbai'}, byRestaurant.get(d.restaurant_id)!, d), null);
  assert.equal(d.price * 10, 2280);
  assert.equal(reviewTotal(d.price * 10, 3000).confirmationsRequired, 2);
});
test('supplement 6 with an actual injected restaurant and a real peanut conflict', () => {
  assert.equal(restaurants.some(row => row.name === 'Spice House 7'), false);
  assert.equal(blockReason(intents[5].profile, byRestaurant.get('R007')!, dish('D0156')), 'ALLERGEN_CONFLICT');
});

import assert from 'node:assert/strict';
import {byRestaurant, restaurants, dishes, intents} from './load.ts';
import {blockReason} from '../server/domain/policy.ts';

function checkIds(rows: {id: string | number}[], prefix: string, count: number, width: number) {
  const ids = new Set(rows.map(row => String(row.id)));
  assert.equal(rows.length, count);
  assert.equal(ids.size, count);
  for (let i = 1; i <= count; i++) assert.ok(ids.has(prefix + String(i).padStart(width, '0')));
}
checkIds(restaurants, 'R', 120, 3);
checkIds(dishes, 'D', 3000, 4);
checkIds(intents, '', 40, 1);
for (const r of restaurants) assert.equal(dishes.filter(d => d.restaurant_id === r.id).length, 25);
for (const d of dishes) {
  assert.ok(byRestaurant.has(d.restaurant_id));
  assert.ok(Number.isInteger(d.spice_level) && d.spice_level >= 0 && d.spice_level <= 5);
  assert.ok(d.price > 0 && d.prep_minutes > 0);
}
const outliers = restaurants.filter(r => r.description !== r.cuisine + ' favourites in ' + r.city + ', cooked fresh.');
console.log({
  restaurants: restaurants.length, cities: new Set(restaurants.map(r => r.city)).size,
  closed: restaurants.filter(r => !r.is_open).length,
  descriptionOutliers: outliers.map(r => r.id),
  dishes: dishes.length, zeroSpice: dishes.filter(d => d.spice_level === 0).length,
  repeatedMenuNamesBeyondFirst: dishes.length - new Set(dishes.map(d => d.restaurant_id + ':' + d.name)).size,
  intents: intents.length, uniquePhrasings: new Set(intents.map(i => i.text)).size
});
console.log('Eligible by city and saved profile only. Request-specific constraints are not applied.');
console.table(intents.map(i => ({
  id: i.id, city: i.profile.city, diet: i.profile.diet, avoid: i.profile.allergens.join(','),
  count: dishes.filter(d => !blockReason(i.profile, byRestaurant.get(d.restaurant_id)!, d)).length,
  checks: Object.keys(i.expect).join(', ')
})));

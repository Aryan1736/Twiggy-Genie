import { byRestaurant, dishes, intents } from './load.ts';
import { blockReason, etaMinutes, restaurantForAgent } from '../server/domain/policy.ts';

// Illustrate the interpreted filters for sample 1. A later agent must derive them from text.
const {text, profile} = intents[0];
const address = { lat: 12.9716, lng: 77.5946 }; // example only
const options = dishes.flatMap(dish => {
  const r = byRestaurant.get(dish.restaurant_id)!;
  if (blockReason(profile, r, dish) || dish.spice_level < 4 || dish.price >= 300) return [];
  const eta = etaMinutes(r, address, dish.prep_minutes);
  if (eta > 30) return [];
  return [{restaurant: restaurantForAgent(r), dish, eta}];
}).sort((a, b) => b.dish.rating - a.dish.rating || a.eta - b.eta);
console.log(JSON.stringify({text, address, matches: options.length, suggestion: options[0] ?? null}, null, 2));

import { readFileSync } from 'node:fs';
import type { Restaurant, Dish, Profile } from '../server/domain/policy.ts';

function read<T>(name: string): T[] {
  return JSON.parse(readFileSync(new URL('../data/twiggy_genie_v1/' + name + '.json', import.meta.url), 'utf8'));
}
export const restaurants = read<Restaurant>('restaurants');
export const dishes = read<Dish>('dishes');
export const intents = read<{id: number, profile: Profile, text: string, expect: Record<string, unknown>}>('intents');
export const byRestaurant = new Map(restaurants.map(r => [r.id, r]));

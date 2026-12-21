import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { catalogueAllergen, catalogueCity, coordinates, dishId, restaurantId } from '../shared/http.ts';
import type { PrismaClient } from '../server/generated/prisma/client.ts';

const rating = z.number().min(0).max(5);
const text = z.string().min(1);
const positiveInt = z.number().int().min(1).max(2_147_483_647);
const restaurantRow = coordinates.extend({
  id: restaurantId, city: catalogueCity, name: text, cuisine: text,
  description: text, open_hours: z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/),
  is_open: z.boolean(), price_band: positiveInt, rating
});
const dishRow = z.strictObject({
  id: dishId, restaurant_id: restaurantId, name: text, rating,
  veg_type: z.enum(['veg', 'egg', 'nonveg']), jain_friendly: z.boolean(),
  allergens: z.array(catalogueAllergen), spice_level: z.number().int().min(0).max(5),
  price: positiveInt, prep_minutes: positiveInt
}).refine(row => !row.jain_friendly || row.veg_type === 'veg');

function checkIds(rows: { id: string }[], prefix: string, count: number, width: number) {
  const ids = new Set(rows.map(row => row.id));
  if (ids.size !== count) throw new Error('Catalogue contains duplicate IDs.');
  for (let i = 1; i <= count; i++) {
    if (!ids.has(prefix + String(i).padStart(width, '0'))) throw new Error('Catalogue ID sequence is incomplete.');
  }
}

async function readRows<T>(file: string, schema: z.ZodType<T>) {
  const url = new URL('../data/twiggy_genie_v1/' + file, import.meta.url);
  const raw: unknown = JSON.parse(await readFile(url, 'utf8'));
  const result = schema.safeParse(raw);
  if (!result.success) {
    const paths = result.error.issues.slice(0, 5).map(issue => issue.path.join('.') || 'root');
    throw new Error('Invalid catalogue records in ' + file + ' at ' + paths.join(', '));
  }
  return result.data;
}

export async function loadCatalogue() {
  const [restaurants, dishes] = await Promise.all([
    readRows('restaurants.json', z.array(restaurantRow).length(120)),
    readRows('dishes.json', z.array(dishRow).length(3000))
  ]);
  checkIds(restaurants, 'R', 120, 3);
  checkIds(dishes, 'D', 3000, 4);
  const countByRestaurant = new Map(restaurants.map(row => [row.id, 0]));
  for (const dish of dishes) {
    const count = countByRestaurant.get(dish.restaurant_id);
    if (count === undefined) throw new Error('Dish references an unknown restaurant.');
    countByRestaurant.set(dish.restaurant_id, count + 1);
  }
  if ([...countByRestaurant.values()].some(count => count !== 25)) {
    throw new Error('Expected 25 dishes per restaurant.');
  }
  for (const city of catalogueCity.options) {
    if (restaurants.filter(row => row.city === city).length !== 20) {
      throw new Error('Expected 20 restaurants per catalogue city.');
    }
  }
  restaurants.sort((a, b) => a.id.localeCompare(b.id));
  dishes.sort((a, b) => a.id.localeCompare(b.id));
  return { restaurants, dishes };
}

export async function verifyCatalogue(db: Pick<PrismaClient, 'restaurant' | 'dish'>, source: Awaited<ReturnType<typeof loadCatalogue>>) {
  const [restaurants, dishes] = await Promise.all([
    db.restaurant.findMany({ orderBy: { id: 'asc' } }),
    db.dish.findMany({ orderBy: { id: 'asc' } })
  ]);
  if (!isDeepStrictEqual(restaurants, source.restaurants) || !isDeepStrictEqual(dishes, source.dishes)) {
    throw new Error('Database catalogue differs from the supplied source.');
  }
  return { restaurants: restaurants.length, dishes: dishes.length };
}

export async function seedCatalogue(db: PrismaClient, source: Awaited<ReturnType<typeof loadCatalogue>>) {
  return db.$transaction(async tx => {
    await tx.restaurant.createMany({ data: source.restaurants, skipDuplicates: true });
    await tx.dish.createMany({ data: source.dishes, skipDuplicates: true });
    return verifyCatalogue(tx, source);
  }, { maxWait: 15_000, timeout: 30_000 });
}

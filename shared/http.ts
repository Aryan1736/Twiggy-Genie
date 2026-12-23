import { z } from 'zod';
import { canonicalAllergen, isKnownAllergen } from '../server/domain/policy.ts';

export const cityPoints = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.0760, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.2090 },
  Hyderabad: { lat: 17.3850, lng: 78.4867 },
  Pune: { lat: 18.5204, lng: 73.8567 },
  Chennai: { lat: 13.0827, lng: 80.2707 }
} as const;

export const catalogueCity = z.enum(Object.keys(cityPoints) as (keyof typeof cityPoints)[]);
export function defaultDemoAddress(selectedCity: z.output<typeof catalogueCity>): string {
  return `Demo Residence, ${selectedCity}`;
}
export const city = z.string().trim().max(50).transform(input =>
  catalogueCity.options.find(value => value.toLowerCase() === input.toLowerCase())
).pipe(catalogueCity);
export const diet = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
export const catalogueAllergen = z.string().refine(isKnownAllergen);
export const allergens = z.array(z.string().max(64).transform(canonicalAllergen).pipe(catalogueAllergen))
  .max(32).transform(values => [...new Set(values)]);
export const budget = z.number().int().min(0).max(2_147_483_647);
export const coordinates = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180)
});
const address = z.string().trim().min(1).max(500);

export const evalInput = z.strictObject({ city, diet, allergens, budget: budget.optional() });
export const profileInput = evalInput.extend({ address: address.optional(), coordinates: coordinates.optional() });
export const profilePatch = profileInput.extend({
  address: address.nullable(),
  coordinates: coordinates.nullable(),
  budget: budget.nullable()
}).partial().refine(input => Object.keys(input).length > 0);

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const loginInput = z.strictObject({ email, password: z.string().min(1).max(128) });
export const signupInput = loginInput.extend({
  password: z.string().min(6).max(128),
  profile: profileInput
});
export const restaurantId = z.string().regex(/^R\d{3}$/);
export const dishId = z.string().regex(/^D\d{4}$/);
export type ProfileInput = z.output<typeof profileInput>;
export type ProfilePatch = z.output<typeof profilePatch>;

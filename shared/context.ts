import { z } from 'zod';
import { catalogueCity } from './http.ts';

export const mealPeriod = z.enum([
  'breakfast',
  'lunch',
  'afternoon_snack',
  'dinner',
  'late_night',
]);
export type MealPeriod = z.output<typeof mealPeriod>;

export const weatherCondition = z.enum(['RAINY', 'HOT', 'COOL', 'NEUTRAL']);
export type WeatherCondition = z.output<typeof weatherCondition>;

export const weatherSummary = z.strictObject({
  condition: weatherCondition,
  temperature_c: z.number().finite().min(-60).max(65),
  apparent_temperature_c: z.number().finite().min(-70).max(75).optional(),
  precipitation_mm: z.number().finite().min(0).max(500).optional(),
  weather_code: z.number().int().min(0).max(99),
  is_day: z.boolean().optional(),
  observed_at: z.iso.datetime(),
  source: z.literal('open_meteo'),
});
export type WeatherSummary = z.output<typeof weatherSummary>;

export const contextAttribution = z.strictObject({
  name: z.literal('Open-Meteo'),
  url: z.literal('https://open-meteo.com/'),
  license: z.literal('CC BY 4.0'),
  license_url: z.literal('https://creativecommons.org/licenses/by/4.0/'),
});
export type ContextAttribution = z.output<typeof contextAttribution>;

export const OPEN_METEO_ATTRIBUTION: ContextAttribution = {
  name: 'Open-Meteo',
  url: 'https://open-meteo.com/',
  license: 'CC BY 4.0',
  license_url: 'https://creativecommons.org/licenses/by/4.0/',
};

export const contextualPrompt = z.strictObject({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(60),
  prompt: z.string().min(1).max(200),
  category: z.enum(['time', 'weather']),
});
export type ContextualPrompt = z.output<typeof contextualPrompt>;

export const genieContextResponse = z.strictObject({
  city: catalogueCity,
  timezone: z.literal('Asia/Kolkata'),
  meal_period: mealPeriod,
  meal_label: z.string().min(1).max(60),
  greeting: z.string().min(1).max(60),
  weather_status: z.enum(['available', 'disabled', 'unavailable']),
  weather: weatherSummary.nullable(),
  attribution: contextAttribution.nullable(),
  prompts: z.array(contextualPrompt).max(4),
  generated_at: z.iso.datetime(),
});
export type GenieContextResponse = z.output<typeof genieContextResponse>;

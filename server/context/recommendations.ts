import type {
  ContextualPrompt,
  GenieContextResponse,
  MealPeriod,
  WeatherCondition,
  WeatherSummary,
} from '../../shared/context.ts';
import type { z } from 'zod';
import type { catalogueCity } from '../../shared/http.ts';
type CatalogueCity = z.output<typeof catalogueCity>;
import { mealLabelForPeriod, type TimeContext } from './time.ts';
import type { WeatherLookupResult } from './weather.ts';

/**
 * Bounded dish-name classification rules grounded in actual Twiggy catalogue dishes
 * (3,000 dishes across 120 restaurants and 8 cuisines). Uses word boundaries to avoid
 * broad false-positive substring matches.
 */
const MEAL_PATTERNS = new Map<MealPeriod, RegExp>([
  ['breakfast', /\b(?:idli|dosa|upma|medu vada|paratha|chole bhature)\b/i],
  ['lunch', /\b(?:thali|jeera rice|lemon rice|biryani|dal|paneer butter masala|kadai paneer|butter chicken|rogan josh|chettinad chicken|prawn curry|crab masala|fish fry|fried rice|hakka noodles|khichdi|bowl|pav bhaji)\b/i],
  ['afternoon_snack', /\b(?:chaat|bhel puri|pani puri|dabeli|vada pav|kathi roll|manchurian|chilli paneer|pav bhaji|medu vada|chikki)\b/i],
  ['dinner', /\b(?:biryani|paneer butter masala|kadai paneer|dal makhani|butter chicken|rogan josh|chettinad chicken|prawn curry|crab masala|thali|fried rice|hakka noodles|khichdi|bowl|manchurian|chilli paneer|paratha|dosa)\b/i],
  ['late_night', /\b(?:biryani|noodles|fried rice|kathi roll|vada pav|dabeli|pav bhaji|manchurian|chilli paneer|dosa|brownie|gulab jamun|rasmalai)\b/i],
]);

const WEATHER_PATTERNS = new Map<WeatherCondition, RegExp>([
  ['RAINY', /\b(?:pav bhaji|vada pav|dabeli|khichdi|noodles|fried rice|manchurian|chilli paneer|dal|biryani|medu vada|idli|dosa|paratha|gulab jamun)\b/i],
  ['COOL', /\b(?:khichdi|dal|paratha|butter chicken|rogan josh|chettinad chicken|paneer butter masala|kadai paneer|pav bhaji|biryani|noodles|fried rice|gulab jamun|idli|dosa)\b/i],
  ['HOT', /\b(?:salad|custard|rasmalai|chaat|bhel puri|pani puri|lemon rice|idli|upma|bowl|thali)\b/i],
]);

export interface ContextualRankingInput {
  mealPeriod?: MealPeriod;
  weatherCondition?: WeatherCondition;
}

export interface RankedContextDish<T> {
  dish: T;
  mealMatch: boolean;
  weatherMatch: boolean;
  score: number;
}

export function matchesMealPeriod(period: MealPeriod, dishName: string): boolean {
  const pattern = MEAL_PATTERNS.get(period);
  return pattern ? pattern.test(dishName) : false;
}

export function matchesWeatherCondition(condition: WeatherCondition, dishName: string): boolean {
  if (condition === 'NEUTRAL') return false;
  const pattern = WEATHER_PATTERNS.get(condition);
  return pattern ? pattern.test(dishName) : false;
}

/**
 * Deterministic contextual ranking (ranking preference only; never alters eligibility).
 * Final precedence:
 * 1. Hard policy & explicit user constraints (enforced upstream by authenticated MCP).
 * 2. Explicit dish, cuisine, or meal intent.
 * 3. Requested contextual relevance (weather match + meal match).
 * 4. Optional preference-memory comparator (eligible completed personal orders only).
 * 5. Existing deterministic MCP order (stable sort via index).
 */
export function rankByContext<T extends { id: string; name: string; cuisine: string }>(
  candidates: readonly T[],
  context: ContextualRankingInput,
  preferenceTieBreak?: (a: T, b: T) => number
): RankedContextDish<T>[] {
  return candidates
    .map((dish, index) => {
      const mealMatch = context.mealPeriod ? matchesMealPeriod(context.mealPeriod, dish.name) : false;
      const weatherMatch = context.weatherCondition ? matchesWeatherCondition(context.weatherCondition, dish.name) : false;
      const score = (mealMatch ? 1 : 0) + (weatherMatch ? 1 : 0);
      return { dish, mealMatch, weatherMatch, score, index };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (preferenceTieBreak) {
        const pref = preferenceTieBreak(a.dish, b.dish);
        if (pref !== 0) return pref;
      }
      return a.index - b.index;
    })
    .map(({ dish, mealMatch, weatherMatch, score }) => ({ dish, mealMatch, weatherMatch, score }));
}

export function buildContextualPrompts(
  time: TimeContext,
  weather: WeatherSummary | null
): ContextualPrompt[] {
  const prompts: ContextualPrompt[] = [];

  if (time.mealPeriod === 'breakfast') {
    prompts.push({
      id: 'meal-breakfast',
      label: 'Breakfast ideas',
      prompt: 'Suggest breakfast.',
      category: 'time',
    });
  } else if (time.mealPeriod === 'lunch') {
    prompts.push({
      id: 'meal-lunch',
      label: 'Lunch picks',
      prompt: 'What should I have for lunch?',
      category: 'time',
    });
  } else if (time.mealPeriod === 'afternoon_snack') {
    prompts.push({
      id: 'meal-snack',
      label: 'Evening snacks',
      prompt: 'Recommend an evening snack.',
      category: 'time',
    });
  } else if (time.mealPeriod === 'dinner') {
    prompts.push({
      id: 'meal-dinner',
      label: 'Dinner ideas',
      prompt: 'Something for dinner.',
      category: 'time',
    });
  } else {
    prompts.push({
      id: 'meal-late-night',
      label: 'Late-night bites',
      prompt: 'What should I eat right now?',
      category: 'time',
    });
  }

  if (weather?.condition === 'RAINY') {
    prompts.push({
      id: 'weather-rainy',
      label: 'Rainy-day cravings',
      prompt: 'Suggest something based on today\'s weather.',
      category: 'weather',
    });
  } else if (weather?.condition === 'HOT') {
    prompts.push({
      id: 'weather-hot',
      label: 'Something refreshing',
      prompt: 'Suggest something based on today\'s weather.',
      category: 'weather',
    });
  } else if (weather?.condition === 'COOL') {
    prompts.push({
      id: 'weather-cool',
      label: 'Warm comfort food',
      prompt: 'Suggest something based on today\'s weather.',
      category: 'weather',
    });
  } else if (weather?.condition === 'NEUTRAL') {
    prompts.push({
      id: 'weather-now',
      label: 'Weather picks',
      prompt: 'Suggest something based on today\'s weather.',
      category: 'weather',
    });
  }

  return prompts;
}

export function buildGenieContextResponse(
  city: CatalogueCity,
  time: TimeContext,
  weatherResult: WeatherLookupResult,
  now: Date
): GenieContextResponse {
  return {
    city,
    timezone: time.timezone,
    meal_period: time.mealPeriod,
    meal_label: time.mealLabel,
    greeting: time.greeting,
    weather_status: weatherResult.status,
    weather: weatherResult.status === 'available' ? weatherResult.weather : null,
    attribution: weatherResult.status === 'available' ? weatherResult.attribution : null,
    prompts: buildContextualPrompts(time, weatherResult.status === 'available' ? weatherResult.weather : null),
    generated_at: now.toISOString(),
  };
}

export type WeatherSourceKind = 'provider' | 'user_stated' | 'none';

export function contextualIntroText(params: {
  lang: 'en' | 'hinglish' | 'hi';
  city: string;
  mealPeriod: MealPeriod;
  weatherCondition?: WeatherCondition;
  weatherSource: WeatherSourceKind;
  weatherUnavailable: boolean;
  temperatureC?: number;
  isFallback: boolean;
}): string {
  const { lang, city, mealPeriod, weatherCondition, weatherSource, weatherUnavailable, temperatureC, isFallback } = params;
  const mealLabel = mealLabelForPeriod(mealPeriod).toLowerCase();
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;

  const tempSuffix = temperatureC !== undefined ? ` (${Math.round(temperatureC)}°C)` : '';

  if (weatherUnavailable) {
    const base = t(
      `Live weather isn't available right now, so here are ${mealLabel} options in ${city} that fit your restrictions.`,
      `Live mausam abhi available nahi hai, isliye ${city} mein aapke restrictions ke hisaab se ${mealLabel} options ye hain.`,
      `लाइव मौसम अभी उपलब्ध नहीं है, इसलिए ${city} में आपके प्रतिबंधों के अनुसार ये विकल्प हैं।`
    );
    return isFallback
      ? base + t(' No exact contextual matches were found, so these are eligible alternatives.\n', ' Exact contextual match nahi mila, ye dusre eligible alternatives hain.\n', ' सटीक मिलान नहीं मिला, ये अन्य उपयुक्त विकल्प हैं।\n')
      : base + '\n';
  }

  let lead: string;
  if (weatherSource === 'provider' && weatherCondition === 'RAINY') {
    lead = t(
      `It's rainy in ${city}${tempSuffix}, so here are warm ${mealLabel} options that fit your restrictions.`,
      `${city} mein baarish ho rahi hai${tempSuffix}, isliye garam ${mealLabel} options ye hain.`,
      `${city} में बारिश हो रही है${tempSuffix}, इसलिए ये गर्म विकल्प हैं।`
    );
  } else if (weatherSource === 'provider' && weatherCondition === 'HOT') {
    lead = t(
      `It's warm in ${city}${tempSuffix}, so here are lighter, refreshing ${mealLabel} options that fit your restrictions.`,
      `${city} mein garmi hai${tempSuffix}, isliye halka aur refreshing ${mealLabel} options ye hain.`,
      `${city} में गर्मी है${tempSuffix}, इसलिए ये हल्के और ताज़गी भरे विकल्प हैं।`
    );
  } else if (weatherSource === 'provider' && weatherCondition === 'COOL') {
    lead = t(
      `It's cool in ${city}${tempSuffix}, so here are comforting ${mealLabel} options that fit your restrictions.`,
      `${city} mein thandak hai${tempSuffix}, isliye garam aur comforting ${mealLabel} options ye hain.`,
      `${city} में ठंडक है${tempSuffix}, इसलिए ये आरामदायक गर्म विकल्प हैं।`
    );
  } else if (weatherSource === 'user_stated' && weatherCondition === 'RAINY') {
    lead = t(
      `For rainy-day cravings, here are warm ${mealLabel} options in ${city} that fit your restrictions.`,
      `Baarish ke liye garam ${mealLabel} options ${city} mein ye hain.`,
      `बारिश के लिए ${city} में ये गर्म विकल्प हैं।`
    );
  } else if (weatherSource === 'user_stated' && weatherCondition === 'HOT') {
    lead = t(
      `For hot weather, here are lighter, refreshing ${mealLabel} options in ${city} that fit your restrictions.`,
      `Garmi ke liye halke aur refreshing ${mealLabel} options ${city} mein ye hain.`,
      `गर्मी के लिए ${city} में ये हल्के और ताज़गी भरे विकल्प हैं।`
    );
  } else if (weatherSource === 'user_stated' && weatherCondition === 'COOL') {
    lead = t(
      `For cool weather, here are comforting warm ${mealLabel} options in ${city} that fit your restrictions.`,
      `Thand ke liye garam aur comforting ${mealLabel} options ${city} mein ye hain.`,
      `ठंड के लिए ${city} में ये गर्म और आरामदायक विकल्प हैं।`
    );
  } else {
    lead = t(
      `Here are ${mealLabel} options in ${city} that fit your restrictions.`,
      `${city} mein aapke restrictions ke hisaab se ${mealLabel} options ye hain.`,
      `${city} में आपके प्रतिबंधों के अनुसार ये विकल्प हैं।`
    );
  }

  if (isFallback) {
    lead += t(
      ' No exact contextual match was found in the available results, so these are eligible alternatives.',
      ' Available results mein exact match nahi mila, ye dusre eligible alternatives hain.',
      ' उपलब्ध परिणामों में सटीक मिलान नहीं मिला, ये अन्य उपयुक्त विकल्प हैं।'
    );
  }

  return lead + '\n';
}

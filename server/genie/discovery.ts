import { normalized } from './language.ts';

export const foodPreferenceQuestion = 'What dish or cuisine are you in the mood for?';

export function lacksFoodPreference(text: string) {
  // A budget or exclusion alone does not pick a dish. Positive taste, cuisine and dish words do.
  const subject = normalized(text.split(/\s+(?:under|within|without|no|avoid)\b/i)[0]);
  return /^(?:(?:please |can you |could you )?(?:find|show me|suggest|recommend|order|get me) )?(?:something|anything)(?: (?:nice|good|tasty|to eat))?$/.test(subject);
}

export function discoveryReply(text: string, askedForFood: boolean) {
  const value = normalized(text);
  if (/\bfrom\b|\bin\s+(?!\d+\s*(?:min|minute))/i.test(value)) return;
  const lookup = /^(?:find|show me|look up|suggest|recommend) (?:some |an? )?(?:jain |vegetarian |veg )?(.+?)(?: options?)?$/.exec(value);
  const phrase = (lookup?.[1] ?? (askedForFood ? value : '')).split(/\s+(?:under|within|without|no|avoid|from|in)\b/)[0]
    .replace(/\s+please$/, '').replace(/\s+options?$/, '');
  // Keep recognized subjective/category requests and ambiguous/cart replies on their respective paths.
  if (!/^[\p{L}][\p{L}\p{N} ]{2,59}$/u.test(phrase) ||
    /\b(?:yes|no|maybe|if|unless|else|order|cart|same|it|surprise|something|anything|other|another|different|spicy|cheap|quick|light|with|and|restaurants?|cuisine|food|desserts?|lunch|dinner|meal|bhuk|bhukh|bhook|bhookh|hungry|starving|pet|khali|hai|bhai|yaar|dost|khana|khane|veg|nonveg|non veg|jain|shakahari|mansahari)\b/i.test(phrase)) return;
  return phrase;
}

export type FoodCategory = 'dessert' | 'meal';
export function foodCategory(text: string): FoodCategory | undefined {
  const subject = text.split(/\s+(?:without|no|avoid|allergic|from|bina|बिना)\b/iu)[0];
  if (/(?<![\p{L}\p{M}\p{N}])(?:desserts?|sweets?|meetha|mitha|mithai|मीठा|मिठाई)(?![\p{L}\p{M}\p{N}])/iu.test(subject)) return 'dessert';
  if (/(?<![\p{L}\p{M}\p{N}])(?:breakfast|lunch|dinner|meals?|khana|khane|खाना|खाने|filling|hearty|savou?ry|pet bhar)(?![\p{L}\p{M}\p{N}])/iu.test(subject)) return 'meal';
}

// The source catalogue has names but no course field. Classify on culinary terms, not dish IDs.
const dessert = /\b(?:gulab jamun|rasmalai|chikki|brownie|custard|cake|ice cream|kulfi|kheer|halwa|jalebi|pudding|payasam|ladoo|barfi)\b/i;
const snack = /\b(?:chaat|bhel|pani puri|dabeli|vada pav|samosa|kachori|pakora|aloo tikki)\b/i;
export function matchesFoodCategory(category: FoodCategory, name: string) {
  return category === 'dessert' ? dessert.test(name) : !dessert.test(name) && !snack.test(name);
}

const DIET_ONLY_TERMS = /^(?:desserts?|sweets?|lunch|dinner|meals?|food|khana|khane|jain|veg|vegetarian|eggetarian|non[ -]?veg(?:etarian)?|nonveg|shakahari|mansahari|light(?: food)?|healthy(?: food)?|नॉन[ -]?वेज|वेज|जैन|शाकाहारी|मांसाहारी|खाना|खाने)$/iu;

export function categoryTerm(category: FoodCategory | undefined, term: string | undefined) {
  if (!term) return undefined;
  const norm = normalized(term);
  // Always block nonveg/light-food literals; scope Jain/veg/course stripping to category lookups.
  if (/^(?:non[ -]?veg(?:etarian)?|nonveg|light(?: food)?|healthy(?: food)?|नॉन[ -]?वेज)$/iu.test(norm)) return undefined;
  return category && DIET_ONLY_TERMS.test(norm) ? undefined : term;
}

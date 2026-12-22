import type { ShoppingConstraints } from '../../shared/genie.ts';
import { budget } from '../../shared/http.ts';
import { canonicalAllergen, isKnownAllergen } from '../domain/policy.ts';
import { diets } from './shopping.ts';

const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const quantities = '(\\d{1,2}|' + words.join('|') + '|ek|do|teen)';
const wordQuantity = new Map([...words.map((word, index) => [word, index] as const), ['ek', 1], ['do', 2], ['teen', 3]]);
const allergenNames = 'peanuts?|groundnuts?|tree[ _-]nuts?|milk|dairy|eggs?|soy(?:a)?|gluten|shellfish';

function quantity(value: string) { return wordQuantity.get(value) ?? Number(value); }
export function normalized(text: string) { return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }
function command(text: string) {
  return text.trim().toLowerCase().replace(/^[\s]*(?:please |can you |could you )/i, '')
    .replace(/\s+please[.!]?$/, '').replace(/[.!]$/, '').trim();
}

const courseRequest = new RegExp(
  '^(?:(?:i want|i would like|i[’\']d like|find(?: me)?|show me|suggest|recommend|get me) )?' +
  '(?:some |an? )?(?:jain |vegetarian |veg )?(desserts?|sweets|lunch|dinner|meals?)' +
  '(?:\\s+(?:(?:without|no|avoid)\\s+(?:any\\s+)?(?:' + allergenNames + ')' +
  '|(?:under|within|up to|at most)\\s*(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d{1,10}(?: rupees)?))*\\??$'
);

const broadRecommendation = new RegExp(
  '^(?:(?:find(?: me)?|show me|suggest|recommend) )?(?:some |an? )?(?:jain |vegetarian |veg )?' +
  '(?:something(?: nice| good| tasty| to eat)?|anything(?: nice| good| tasty)?|food|dish(?:es)?|(?:food |dish |meal )?(?:ideas|recommendations)|what should i eat)' +
  '(?: jain| vegetarian| veg)?' +
  '(?:\\s+(?:(?:without|no|avoid)\\s+(?:any\\s+)?(?:' + allergenNames + ')' +
  '|(?:under|within|up to|at most)\\s*(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d{1,10}(?: rupees)?' +
  '|(?:within|under|at most|in)\\s+\\d{1,3}\\s*(?:minutes?|mins?)))*$'
);

export function preferenceRequest(text: string): { explicit: boolean; category?: ReturnType<typeof simpleCourseRequest> } | undefined {
  const value = command(text).replace(/\?$/, '').trim();
  const history = /\b(?:based on|from) (?:my (?:(?:past|previous|recent) orders|order history)|what i usually order)\b/;
  const explicit = history.test(value);
  const subject = value.replace(history, '').replace(/\s+/g, ' ').trim();
  const category = explicit ? simpleCourseRequest(subject) : undefined;
  const broadSubject = explicit ? subject.replace(
    /^(suggest|recommend|show me)(?=$| (?:jain|vegetarian|veg|no|without|avoid|under|within|up to|at most|in)\b)/,
    '$1 something'
  ) : subject;
  if (!category && !broadRecommendation.test(subject) && !broadRecommendation.test(broadSubject)) return;
  // Avoid taking over ambiguous or invalid numeric qualifiers.
  const times = /\b\d{1,3}\s*(?:minutes?|mins?)\b/g;
  const prices = subject.replace(times, '').match(/\d+/g) ?? [];
  if ([...subject.matchAll(times)].length > 1 || prices.length > 1 ||
    prices.some(price => !budget.safeParse(Number(price)).success)) return;
  return { explicit, category };
}

// Only take over course requests whose qualifiers the host can apply itself.
export function simpleCourseRequest(text: string): 'dessert' | 'meal' | undefined {
  const value = command(text);
  const match = courseRequest.exec(value);
  if (!match) return;
  const prices = value.match(/\d+/g) ?? [];
  if (prices.length > 1 || (prices.length === 1 && !budget.safeParse(Number(prices[0])).success)) return;
  return /^(?:desserts?|sweets)$/.test(match[1]) ? 'dessert' : 'meal';
}

export type MutationIntent =
  | { kind: 'add'; name: string; count: number; suggested?: boolean }
  | { kind: 'set'; name?: string; count: number }
  | { kind: 'replace'; name: string; replacement: string }
  | { kind: 'clear' }
  | { kind: 'cancel'; order: string; latest: boolean };

export function mutationIntent(text: string): MutationIntent | undefined {
  const value = command(text);
  if (value.endsWith('?')) return;
  if (/^(?:clear|empty) (?:my |the )?cart$/.test(value)) return { kind: 'clear' };
  let match = /^cancel (?:(?:my |the |that |this |last )*order)(?: ([\da-f-]{36}))?$/.exec(value);
  if (match) return { kind: 'cancel', order: match[1] ?? '', latest: /\blast\b/.test(value) };
  match = /^(?:replace|swap) (.{1,100}?) (?:with|for) (.{1,100}?)(?:, keep everything else the same)?$/.exec(value);
  if (match) return { kind: 'replace', name: match[1], replacement: match[2] };
  match = /^remove (.{1,100})(?: from (?:my |the )?cart)?$/.exec(value);
  if (match) return { kind: 'set', name: match[1].replace(/ from (?:my |the )?cart$/, ''), count: 0 };
  match = new RegExp('^(?:make|set) (.{1,100}?) (?:to )?' + quantities + '$').exec(value);
  if (match) return { kind: 'set', name: /^(?:it|this|that|quantity)$/.test(match[1]) ? undefined : match[1], count: quantity(match[2]) };
  match = new RegExp('^actually,? just ' + quantities + '$').exec(value);
  if (match) return { kind: 'set', count: quantity(match[1]) };
  match = new RegExp('^add ' + quantities + ' of (?:those|these|that|this)$').exec(value);
  if (match) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
  match = /^i(?:['’]ll| will) take (?:that|this)(?: (.{1,100}))?$/.exec(value);
  if (match) return { kind: 'add', name: match[1] ?? '', count: 1, suggested: true };
  match = new RegExp('^add (?:' + quantities + ' )?(.{1,100}?)(?: to (?:my |the )?cart)?$').exec(value);
  if (match) return { kind: 'add', name: match[2], count: match[1] ? quantity(match[1]) : 1 };
  match = new RegExp('^' + quantities + ' (.{1,100}) add karo$').exec(value);
  if (match) return { kind: 'add', name: match[2], count: quantity(match[1]) };
}

export function wantsPreview(text: string) {
  return /^(?:checkout|check out|order this(?: cart)?|preview(?: my order| my cart)?|show (?:my|the) order preview|ready to (?:order|check out))$/.test(command(text));
}

export function trackReference(text: string) {
  return /^(?:track|status of|where is) (?:my |the |that )?(?:last )?order(?: ([\da-f-]{36}))?$/.exec(command(text).replace(/\?$/, ''));
}

type OrderRequest = { tool: 'track_order' | 'cancel_order'; reference: string; latest: boolean } | { question: string };

export function orderRequest(text: string): OrderRequest | undefined {
  const track = trackReference(text);
  if (track) return { tool: 'track_order' as const, reference: track[1] ?? '', latest: /\blast\b/i.test(text) };
  const cancel = mutationIntent(text);
  if (cancel?.kind === 'cancel') return { tool: 'cancel_order' as const, reference: cancel.order, latest: cancel.latest };
  if (/\b(?:cancel|track|status of|where is)\b[^.!?]*\border\b|\border\b[^.!?]*\b(?:cancel|track)\b/i.test(text)) {
    return { question: 'Which order should I look up? For cancellation, send a direct request with the order ID.' };
  }
}

// Anchor clearly named food requests. Descriptions such as "something spicy" and meal categories
// still go through ordinary discovery with their shopping filters.
export function requestedDish(text: string) {
  const value = command(text);
  const counted = new RegExp('^(?:order|buy|get me) ' + quantities + ' (.+)$').exec(value);
  const named = /^(?:i want|i would like|i['’]d like|order|buy|get me|find|show me|look up) (?:some |an? )?(.+)$/.exec(value);
  const portions = new RegExp('^(.+?) for ' + quantities + '$').exec(value);
  const candidate = (counted?.[2] ?? named?.[1] ?? portions?.[1])?.split(/[,;?!]|\s+(?:for|from|under|within|without|in|no)\s+/)[0].trim();
  if (!candidate || !/^[\p{L}][\p{L}\p{N} ’'-]{2,99}$/u.test(candidate) ||
    /^(?:from|at|another|different|similar|more|something|anything|whatever|it|that|this|spicy|light|cheap|quick|veg(?:etarian)?|jain|nonveg|(?:gluten|dairy|peanut|egg)[ -]free)\b|\b(?:food|lunch|dinner|breakfast|meal|dessert|options?|ideas?|recommend|restaurants?|menus?|cuisines?|dishes)\b/i.test(candidate)) return;
  return { name: candidate, quantity: counted ? quantity(counted[1]) : portions ? quantity(portions[2]) : undefined };
}

export function unsupportedAllergy(text: string) {
  const declaration = /\b(?:allergic to|allerg(?:y|ens)\s*[:=]|allergy to)\s+([^.!?;]+)/i.exec(text)?.[1]
    ?? new RegExp('\\b(?:no|without|avoid)\\s+((?:' + allergenNames + ')\\b[^.!?;]*\\b(?:and|or)\\b[^.!?;]+)', 'i').exec(text)?.[1];
  if (!declaration) return false;
  const list = declaration.split(/\b(?:under|within|please|so|and i|and my)\b/i)[0];
  const entry = new RegExp('^(?:' + allergenNames + ')$', 'i');
  return list.split(/(?:,|\band\b|\bor\b)/i).some(part => part.trim() && !entry.test(part.trim()));
}

export function shoppingFromText(text: string, current: ShoppingConstraints): ShoppingConstraints {
  const value = command(text);
  const next = { ...current };
  const declared = new Set(current.allergens);
  // Only recognized catalogue labels can be materialized as hard constraints.
  for (const phrase of value.matchAll(new RegExp('(?:\\b(?:no|without|avoid|allergic to|allergy to|allergens?\\s*[:=])\\s+(?:any\\s+)?(?:' + allergenNames +
    ')(?:\\s*(?:,\\s*(?:(?:and|or)\\s+)?|(?:and|or)\\s+)(?:' + allergenNames + '))*|\\b(?:' + allergenNames + ')(?:[ -]free|\\s+allergy)\\b)', 'g'))) {
    for (const word of phrase[0].match(new RegExp('\\b(?:' + allergenNames + ')\\b', 'g')) ?? []) {
      const label = canonicalAllergen(word);
      if (isKnownAllergen(label)) declared.add(label);
    }
  }
  if (declared.size) next.allergens = [...declared];
  const requestedDiet = /\bjain\b/.test(value) ? 'jain' : /\b(?:vegetarian|veg)\b/.test(value.replace(/\bnon[ -]?veg(?:etarian)?\b/g, '')) ? 'veg' : undefined;
  if (requestedDiet && diets.indexOf(requestedDiet) < diets.indexOf(current.diet ?? 'nonveg')) next.diet = requestedDiet;
  const explicitBudget = /^(?:(?:set |raise |increase |change )(?:my |the )?(?:(?:shopping|cart|total) )?budget to |(?:my |the )?(?:shopping|cart|total) budget (?:to |is )?)(?:inr\s*|₹\s*|rs\.?\s*)?(\d{1,10})(?: rupees)?$/.exec(value);
  const price = /\b(?:under|within|up to|at most)\s*(?:inr\s*|₹\s*|rs\.?\s*)?(\d{1,10})(?![\d.,]|\s*(?:minutes?|mins?))/.exec(value);
  const limit = budget.safeParse(Number(explicitBudget?.[1] ?? price?.[1]));
  if (limit.success) {
    if (explicitBudget) {
      next.shopping_budget = limit.data;
      delete next.total_limit;
    }
    else if (/\b(?:each|per (?:dish|item))\b/.test(value)) next.max_dish_price = limit.data;
    else if (/\b(?:in total|whole cart|entire order)\b/.test(value) || /^(?:order|buy|add|get me)\b/.test(value) ||
      (!/^(?:find|show|search|suggest|recommend|list)\b/.test(value) && /\b(?:lunch|dinner|breakfast|meal|dessert)\b/.test(value))) {
      next.total_limit = Math.min(current.total_limit ?? limit.data, limit.data);
    }
    else next.discovery_budget = limit.data;
  }
  const eta = /\b(?:within|under|at most|in)\s+(\d{1,3})\s*(?:minutes?|mins?)\b/.exec(value);
  if (eta) next.max_eta_minutes = Number(eta[1]);
  if (/\b(?:spicy|teekha|tikha)\b/.test(value) && !/\b(?:not|less|no) spicy\b/.test(value)) next.min_spice = 3;
  return next;
}

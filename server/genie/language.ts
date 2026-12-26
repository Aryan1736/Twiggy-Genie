import type { MealPeriod, WeatherCondition } from '../../shared/context.ts';
import type { ShoppingConstraints } from '../../shared/genie.ts';
import { budget } from '../../shared/http.ts';
import { canonicalAllergen, isKnownAllergen } from '../domain/policy.ts';
import { extractCuisinePreference, stripTrailingSpendingConstraint, type SelectionCriterion } from './intent.ts';
import { diets } from './shopping.ts';

export type ResponseLanguage = 'en' | 'hinglish' | 'hi';

const DEVANAGARI_RE = /\p{Script=Devanagari}/u;
const DEVANAGARI_DIGIT_RE = /[\u0966-\u096F]/g;

/** Convert Devanagari digits (०–९) to ASCII digits (0–9) without altering other script characters. */
export function normalizeDigits(text: string): string {
  return text.replace(DEVANAGARI_DIGIT_RE, ch => String(ch.charCodeAt(0) - 0x0966));
}

/**
 * Unicode-aware normalization preserving letters, combining marks (Devanagari matras/nukta),
 * and digits (with Devanagari numerals mapped to ASCII). Never used to overwrite stored user history.
 */
export function normalized(text: string): string {
  return normalizeDigits(text.normalize('NFKC'))
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

function command(text: string): string {
  return normalizeDigits(text.normalize('NFKC'))
    .trim()
    .toLowerCase()
    .replace(/^[“"'‘]+|[”"'’]+$/g, ch => ch) // preserve quotes for safety checks
    .replace(/^(?:(?:please|can you|could you|kripya|कृपया|bhai|yaar|भाई|यार)\s+)+/iu, '')
    .replace(/\s+(?:please|ji|जी|kripya|कृपया)[.!।]?$/iu, '')
    .replace(/[.!।]$/, '')
    .trim();
}

const HINGLISH_MARKERS = new Set([
  'haan', 'han', 'nahi', 'nahin', 'nai', 'chahiye', 'chaiye', 'rupaye', 'rupee', 'hazaar', 'hajar',
  'bata', 'batao', 'dikhao', 'kuch', 'khana', 'khane', 'karo', 'kardo', 'karna', 'mujhe', 'mera',
  'mere', 'meri', 'wala', 'wali', 'wale', 'bina', 'sirf', 'teekha', 'tikha', 'meetha', 'mitha',
  'mithai', 'jaldi', 'andar', 'zyada', 'jyada', 'kam', 'isko', 'ise', 'iski', 'jagah', 'hata',
  'hatao', 'jodo', 'jod', 'khali', 'kahan', 'kaha', 'aayega', 'aayegi', 'radd', 'abhi', 'pehle',
  'mat', 'lekin', 'agar', 'toh', 'bhai', 'yaar', 'achha', 'accha', 'shakahari', 'moongfali',
  'mungfali', 'moongphali', 'doodh', 'dudh', 'anda', 'ande', 'pyaaz', 'pyaz', 'lahsun', 'teen',
  'chaar', 'paanch', 'panch', 'sau', 'badhao', 'sasta', 'tak', 'liye', 'kya', 'hai', 'hain',
  'bhuk', 'bhukh', 'bhook', 'bhookh', 'lagi', 'lag', 'raha', 'rahi', 'pet', 'mansahari',
  'kitna', 'kitne', 'kitni', 'paise', 'hua', 'hue', 'hui', 'lagegi', 'lagega', 'der',
  'aur', 'liya', 'diye', 'diya', 'maine', 'daal', 'daalo', 'mangwa',
]);

/**
 * Determine conversational reply language from the user message only.
 * Never infers language from user name, profile, or city.
 */
export function detectResponseLanguage(text: string): ResponseLanguage {
  const sample = text.normalize('NFKC').trim();
  if (!sample) return 'en';
  if (DEVANAGARI_RE.test(sample)) return 'hi';
  const tokens = normalized(sample).split(' ').filter(Boolean);
  // Require either an unambiguous strong marker or at least two Hinglish tokens to avoid false positives on English.
  const strongMarkers = new Set([
    'haan', 'nahi', 'nahin', 'chahiye', 'chaiye', 'rupaye', 'hazaar', 'hajar', 'batao', 'dikhao',
    'kuch', 'khana', 'khane', 'karo', 'kardo', 'karna', 'mujhe', 'mera', 'mere', 'meri',
    'wala', 'wali', 'bina', 'sirf', 'teekha', 'tikha', 'meetha', 'mitha', 'mithai', 'jaldi',
    'andar', 'zyada', 'jyada', 'isko', 'ise', 'iski', 'jagah', 'hatao', 'jodo', 'khali',
    'kahan', 'aayega', 'radd', 'abhi', 'pehle', 'lekin', 'agar', 'toh', 'bhai', 'achha', 'accha',
    'shakahari', 'moongfali', 'mungfali', 'moongphali', 'doodh', 'dudh', 'anda', 'pyaaz', 'lahsun',
    'badhao', 'sasta', 'bhuk', 'bhukh', 'bhook', 'bhookh', 'lagi', 'mansahari',
    'kitna', 'kitne', 'kitni', 'paise', 'hua', 'hue', 'hui', 'lagegi', 'lagega', 'maine', 'liya', 'daalo', 'mangwa',
  ]);
  if (tokens.some(t => strongMarkers.has(t))) return 'hinglish';
  let hits = 0;
  for (const t of tokens) {
    if (HINGLISH_MARKERS.has(t)) hits++;
    if (hits >= 2) return 'hinglish';
  }
  return 'en';
}

const englishWords = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const hindiQuantityEntries: readonly (readonly [string, number])[] = [
  ['ek', 1], ['एक', 1],
  ['do', 2], ['दो', 2],
  ['teen', 3], ['तीन', 3],
  ['chaar', 4], ['char', 4], ['चार', 4],
  ['paanch', 5], ['panch', 5], ['पांच', 5], ['पाँच', 5],
  ['chhe', 6], ['che', 6], ['छह', 6], ['छे', 6],
  ['saat', 7], ['सात', 7],
  ['aath', 8], ['आठ', 8],
  ['nau', 9], ['नौ', 9],
  ['das', 10], ['दस', 10],
];
const wordQuantity = new Map<string, number>([
  ...englishWords.map((word, index) => [word, index] as const),
  ...hindiQuantityEntries,
]);
const quantityTokens = [...englishWords, ...hindiQuantityEntries.map(([w]) => w)].join('|');
const quantities = '(\\d{1,2}|' + quantityTokens + ')';

function quantity(value: string): number {
  return wordQuantity.get(value) ?? Number(value);
}

// Canonical allergen taxonomy mapping (only exact dataset labels: peanut, tree_nut, shellfish, egg, dairy, soy, gluten).
const allergenSynonymMap = new Map<string, string>([
  ['peanut', 'peanut'], ['peanuts', 'peanut'], ['groundnut', 'peanut'], ['groundnuts', 'peanut'],
  ['moongfali', 'peanut'], ['mungfali', 'peanut'], ['moongphali', 'peanut'],
  ['मूंगफली', 'peanut'], ['मूँगफली', 'peanut'],
  ['tree nut', 'tree_nut'], ['tree nuts', 'tree_nut'], ['tree_nut', 'tree_nut'], ['tree-nut', 'tree_nut'],
  ['milk', 'dairy'], ['dairy', 'dairy'], ['doodh', 'dairy'], ['dudh', 'dairy'], ['दूध', 'dairy'], ['डेयरी', 'dairy'],
  ['egg', 'egg'], ['eggs', 'egg'], ['anda', 'egg'], ['ande', 'egg'], ['अंडा', 'egg'], ['अंडे', 'egg'],
  ['soy', 'soy'], ['soya', 'soy'], ['soyabean', 'soy'], ['सोया', 'soy'], ['सोयाबीन', 'soy'],
  ['gluten', 'gluten'], ['ग्लूटेन', 'gluten'],
  ['shellfish', 'shellfish'], ['शेलफिश', 'shellfish'],
]);

const allergenNames =
  'peanuts?|groundnuts?|tree[ _-]nuts?|milk|dairy|eggs?|soy(?:a|abean)?|gluten|shellfish' +
  '|moongfali|mungfali|moongphali|doodh|dudh|anda|ande' +
  '|मूंगफली|मूँगफली|दूध|डेयरी|अंडा|अंडे|सोयाबीन|सोया|ग्लूटेन|शेलफिश';

function resolveAllergen(token: string): string {
  const key = token.trim().toLowerCase();
  return allergenSynonymMap.get(key) ?? canonicalAllergen(key);
}

// Unicode-safe token boundaries (avoid ASCII \b which breaks on Devanagari script).
const UB_START = '(?<![\\p{L}\\p{M}\\p{N}])';
const UB_END = '(?![\\p{L}\\p{M}\\p{N}])';

function uRegex(pattern: string, flags = 'u'): RegExp {
  return new RegExp(pattern, flags);
}

// Bounded Hindi number words for budget expressions (never applied to cart quantities).
const amountWordMap = new Map<string, number>([
  ['ek', 1], ['एक', 1], ['one', 1],
  ['do', 2], ['दो', 2], ['two', 2],
  ['teen', 3], ['तीन', 3], ['three', 3],
  ['chaar', 4], ['char', 4], ['चार', 4], ['four', 4],
  ['paanch', 5], ['panch', 5], ['पांच', 5], ['पाँच', 5], ['five', 5],
  ['chhe', 6], ['che', 6], ['छह', 6], ['छे', 6], ['six', 6],
  ['saat', 7], ['सात', 7], ['seven', 7],
  ['aath', 8], ['आठ', 8], ['eight', 8],
  ['nau', 9], ['नौ', 9], ['nine', 9],
  ['das', 10], ['दस', 10], ['ten', 10],
]);
const amountWordAlternation = [...amountWordMap.keys()].join('|');

/** Parse a bounded Hindi/English rupee amount phrase such as "do sau", "2 hazaar", "३००", "₹500". */
export function parseAmountToken(raw: string): number | undefined {
  const value = normalizeDigits(raw.normalize('NFKC')).trim().toLowerCase();
  if (/^\d{1,10}$/.test(value)) return Number(value);
  if (/^(?:dedh|डेढ़|डेढ)\s+(?:sau|सौ)$/u.test(value)) return 150;
  if (/^(?:dhai|ढाई)\s+(?:sau|सौ)$/u.test(value)) return 250;
  const hundredMatch = uRegex(`^(\\d{1,2}|${amountWordAlternation})\\s+(?:sau|सौ)$`).exec(value);
  if (hundredMatch) {
    const base = amountWordMap.get(hundredMatch[1]) ?? Number(hundredMatch[1]);
    if (Number.isInteger(base) && base >= 1 && base <= 99) return base * 100;
  }
  const thousandMatch = uRegex(`^(\\d{1,2}|${amountWordAlternation})\\s+(?:hazaar|hajar|हज़ार|हजार)$`).exec(value);
  if (thousandMatch) {
    const base = amountWordMap.get(thousandMatch[1]) ?? Number(thousandMatch[1]);
    if (Number.isInteger(base) && base >= 1 && base <= 99) return base * 1000;
  }
  return undefined;
}

const amountPattern = `(?:(?:dedh|डेढ़|डेढ|dhai|ढाई)\\s+(?:sau|सौ)|(?:\\d{1,2}|${amountWordAlternation})\\s+(?:sau|सौ|hazaar|hajar|हज़ार|हजार)|\\d{1,10})`;
const currencyPrefix = `(?:inr\\s*|₹\\s*|rs\\.?\\s*)?`;
const currencySuffix = `(?:\\s*(?:rupaye|rupees?|rs\\.?|inr|रुपये|रुपए))?`;
const rupees = currencyPrefix + '(' + amountPattern + ')(?!(?:\\d|[.,]\\d|\\s*(?:minutes?|mins?|मिनट)' + UB_END + '))' + currencySuffix;
const ambiguousPrice = uRegex('^keep (?:it )?(?:under|below|within|at most)\\s+' + rupees + '\\??$');

export function needsSpendingScope(text: string): boolean {
  return ambiguousPrice.test(command(text));
}

const courseRequest = new RegExp(
  '^(?:(?:i want|i would like|i[’\']d like|find(?: me)?|show me|suggest|recommend|get me) )?' +
  '(?:some |an? )?(?:jain |vegetarian |veg |eggetarian |non[ -]?veg(?:etarian)? |nonveg )?(desserts?|sweets|lunch|dinner|meals?|food|dishes?)' +
  '(?:\\s+(?:(?:without|no|avoid)\\s+(?:any\\s+)?(?:' + allergenNames + ')' +
  '|(?:under|within|up to|at most)\\s*' + currencyPrefix + '\\d{1,10}(?: rupees)?))*\\??$',
  'u'
);

const hindiCourseRequest = uRegex(
  '^(?:(?:mujhe|mere liye|kuch|मुझे|मेरे लिए|कुछ)\\s+)*' +
  '(?:(?:sirf|सिर्फ|केवल)\\s+)?' +
  '(?:' + currencyPrefix + amountPattern + currencySuffix + '\\s*(?:ke andar|se kam|se zyada nahi|se jyada nahi|tak(?:\\s+ka)?|के अंदर|से कम|से ज़्यादा नहीं|से ज्यादा नहीं|तक)\\s+)?' +
  '(?:(?:jain|veg|vegetarian|eggetarian|shakahari|non[ -]?veg(?:etarian)?|nonveg|mansahari|जैन|शाकाहारी|वेज|नॉन[ -]?वेज|मांसाहारी)\\s+)?' +
  '(?:(?:kuch|कुछ)\\s+)?' +
  '(meetha|mitha|mithai|dessert|sweets?|khana|khane|lunch|dinner|meal|मीठा|मिठाई|खाना|खाने)' +
  '(?:\\s+(?:ko|ke liye|hai|chahiye|chaiye|bata|batao|suggest karo|suggest|recommend karo|dikhao|है|चाहिए|बताओ|बता|सुझाओ|दिखाओ))*' +
  '(?:\\s*,?\\s*(?:(?:bina|बिना)\\s+(?:' + allergenNames + ')(?:\\s+(?:ke|के))?' +
  '|(?:mujhe\\s+|मुझे\\s+)?(?:' + allergenNames + ')(?:\\s*(?:,|aur|ya|and|or|और|या)\\s*(?:' + allergenNames + '))*\\s+(?:se\\s+allergy(?:\\s+hai)?|से\\s+एलर्जी(?:\\s+है)?)' +
  '|' + currencyPrefix + amountPattern + currencySuffix + '\\s*(?:ke andar|se kam|se zyada nahi|se jyada nahi|tak(?:\\s+ka)?|के अंदर|से कम|से ज़्यादा नहीं|से ज्यादा नहीं|तक)))*\\??$'
);

const broadRecommendation = new RegExp(
  '^(?:(?:find(?: me)?|show me|suggest|recommend|i want|get me) )?(?:some |an? )?(?:jain |vegetarian |veg |eggetarian |non[ -]?veg(?:etarian)? |nonveg )?' +
  '(?:something(?: nice| good| tasty| to eat)?|anything(?: nice| good| tasty)?|food|dish(?:es)?|(?:food |dish |meal )?(?:ideas|recommendations)|what should i eat)' +
  '(?: jain| vegetarian| veg| eggetarian| non[ -]?veg(?:etarian)?| nonveg)?' +
  '(?:\\s+(?:(?:without|no|avoid)\\s+(?:any\\s+)?(?:' + allergenNames + ')' +
  '|(?:under|within|up to|at most)\\s*(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d{1,10}(?: rupees)?' +
  '|(?:within|under|at most|in)\\s+\\d{1,3}\\s*(?:minutes?|mins?)))*$',
  'u'
);

const hindiBroadRecommendation = uRegex(
  '^(?:(?:mujhe|mere liye|मुझे|मेरे लिए)\\s+)?' +
  '(?:(?:sirf|सिर्फ|केवल)\\s+)?' +
  '(?:(?:jain|veg|vegetarian|eggetarian|shakahari|non[ -]?veg(?:etarian)?|nonveg|mansahari|जैन|शाकाहारी|वेज|नॉन[ -]?वेज|मांसाहारी)\\s+)?' +
  '(?:(?:lunch|dinner|नाश्ते|दोपहर|रात)\\s+(?:ke liye|के लिए)\\s+)?' +
  '(?:(?:jaldi\\s+delivery\\s+wala|fast\\s+delivery\\s+wala|जल्दी\\s+डिलीवरी\\s+वाला)\\s+)?' +
  '(?:kuch|कुछ)\\s+' +
  '(?:(?:jain|veg|vegetarian|eggetarian|shakahari|non[ -]?veg(?:etarian)?|nonveg|mansahari|जैन|शाकाहारी|वेज|नॉन[ -]?वेज|मांसाहारी|khane(?:\\s+ko)?|khana|achha|accha|spicy|teekha|tikha|jaldi\\s+delivery\\s+wala|fast\\s+delivery\\s+wala|meetha|mitha|sweet|जल्दी\\s+डिलीवरी\\s+वाला|तीखा|मीठा|अच्छा|खाना|खाने(?:\\s+को)?)\\s*)*' +
  '(?:(?:suggest|recommend)\\s*(?:karo|करो)?|bata|batao|dikhao|chahiye|chaiye|hai|बता|बताओ|दिखाओ|चाहिए|सुझाओ|है)?$'
);

const HUNGER_FILLERS = /(?:^|\s)(?:bhai|yaar|dost|bro|dude|pls|please|भाई|यार|दोस्त)(?=\s|$)/giu;
const HUNGER_PATTERN = uRegex(
  `^(?:` +
    `(?:i(?: am|'m|’m)?\\s+)?(?:feeling\\s+|very\\s+|so\\s+|really\\s+)?(?:hungry|starving)|` +
    `(?:need|want)\\s+(?:some\\s+)?food(?:\\s+now)?|` +
    `(?:mujhe\\s+)?(?:bahut\\s+|bht\\s+|zyada\\s+)?(?:bhuk|bhukh|bhook|bhookh)\\s*(?:lag\\s*(?:rahi|raha)\\s*(?:hai)?|lagi\\s*(?:hai)?|laag\\s*(?:rahi|raha)\\s*(?:hai)?|hai)|` +
    `(?:mera\\s+)?pet\\s+khali\\s*(?:hai)?|` +
    `(?:mujhe\\s+)?khana\\s+khana\\s*(?:hai)?|` +
    `(?:मुझे\\s+)?(?:बहुत\\s+|ज़्यादा\\s+)?भूख\\s*(?:लग\\s*रही\\s*(?:है)?|लगी\\s*(?:है)?|है)|` +
    `(?:मेरा\\s+)?पेट\\s+खाली\\s*(?:है)?|` +
    `(?:मुझे\\s+)?खाना\\s+खाना\\s*(?:है)?` +
  `)$`
);

/** Detect general hunger expressions across English, Hinglish, and Devanagari Hindi. */
export function hungerRequest(text: string): boolean {
  const value = command(text)
    .replace(/[?।!.,]+/gu, ' ')
    .replace(HUNGER_FILLERS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return false;
  if (mutationIntent(text) || wantsPreview(text) || orderRequest(text)) return false;
  if (uRegex(`${UB_START}(?:nahi|nahin|nai|mat|not|never|agar|lekin|par|नहीं|नही|मत|अगर|लेकिन|पर)${UB_END}`).test(value)) return false;
  return HUNGER_PATTERN.test(value);
}

/** Detect an explicit positive request for non-veg dishes (never matches negated non-veg). */
export function wantsNonVeg(text: string): boolean {
  const value = command(text);
  if (!value) return false;
  if (uRegex(`(?:no|without|avoid|not|bina|बिना)\\s+(?:any\\s+)?(?:non[ -]?veg(?:etarian)?|nonveg|mansahari|नॉन[ -]?वेज|मांसाहारी)`).test(value)) return false;
  if (uRegex(`(?:non[ -]?veg(?:etarian)?|nonveg|mansahari|नॉन[ -]?वेज|मांसाहारी)\\s+(?:nahi|nahin|nai|mat|नहीं|नही|मत)`).test(value)) return false;
  if (uRegex(`${UB_START}(?:jain|veg|vegetarian|shakahari|eggetarian|जैन|वेज|शाकाहारी)${UB_END}`).test(
    value.replace(/non[ -]?veg(?:etarian)?|nonveg|नॉन[ -]?वेज/gu, '')
  )) return false;
  return uRegex(`${UB_START}(?:non[ -]?veg(?:etarian)?|nonveg|mansahari|नॉन[ -]?वेज|मांसाहारी)${UB_END}`).test(value);
}

const FOOD_SYNONYMS = new Map<string, string>([
  ['मटन', 'mutton'], ['gosht', 'mutton'], ['गोश्त', 'mutton'],
  ['मछली', 'fish'], ['machli', 'fish'], ['machhi', 'fish'], ['machhli', 'fish'],
  ['मुर्गा', 'chicken'], ['मुर्ग', 'chicken'], ['murga', 'chicken'], ['murgh', 'chicken'],
  ['पनीर', 'paneer'],
  ['मशरूम', 'mushroom'],
  ['अंडा', 'egg'], ['अंडे', 'egg'], ['anda', 'egg'], ['ande', 'egg'],
  ['डोसा', 'dosa'],
  ['इडली', 'idli'],
  ['बिरयानी', 'biryani'],
  ['पुलाव', 'pulao'],
  ['चावल', 'rice'], ['chawal', 'rice'],
  ['दाल', 'dal'],
  ['रोटी', 'roti'],
  ['नान', 'naan'],
  ['पराठा', 'paratha'],
  ['आलू', 'aloo'],
  ['सब्जी', 'sabzi'], ['sabji', 'sabzi'],
  ['नूडल्स', 'noodles'],
  ['पिज़्ज़ा', 'pizza'], ['पिज्जा', 'pizza'],
  ['बर्गर', 'burger'],
  ['झींगा', 'prawn'], ['झींगे', 'prawns'],
  ['केकड़ा', 'crab'],
]);

/** Map common Hindi/Hinglish food words to catalogue-searchable English terms. */
export function normalizeFoodTerm(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return cleaned.split(' ').map(tok => FOOD_SYNONYMS.get(tok) ?? tok).join(' ');
}

const ALT_PREFIX_RE = /^(?:(?:do you have|got any|any|show me|find me|find|suggest|recommend|is there|are there|either|kya|क्या|mujhe|मुझे)\s+)*/iu;
const ALT_SUFFIX_RE = /(?:\s+(?:ki|ke|ka|mein|me|se|wala|wali|wale|item|items|dish|dishes|option|options|food|khana|kuch|achha|accha|spicy|teekha|tikha|mild|light|tasty|good|nice|under|within|below|up to|at most|ke andar|se kam|tak|fast|quick|jaldi|delivery|milega|milegi|milta|milti|available|hai|hain|kya|chahiye|chaiye|batao|bata|dikhao|please|pls|bhai|yaar|nothing|too|expensive|की|के|का|में|वाला|वाली|वाले|डिश|आइटम|खाना|कुछ|अच्छा|तीखा|मिलेगा|मिलेगी|है|हैं|क्या|चाहिए|बताओ|दिखाओ|₹?\d+|rupees?|rupaye|rs\.?|inr|mins?|minutes?))*[?!।.,]*$/iu;

/**
 * Parse alternative food choices like "mutton ya fish ki item hai kya",
 * "chicken ya mutton mein kuch spicy hai?", "paneer or mushroom?", or
 * "पनीर या मशरूम है क्या" into separate searchable terms.
 * Returns undefined for allergies, negations, exclusions, mutations, or orders.
 */
export function alternativeDishTerms(text: string): string[] | undefined {
  const raw = command(text);
  if (!raw) return;
  if (mutationIntent(text) || wantsPreview(text) || orderRequest(text)) return;
  if (uRegex(`${UB_START}(?:allerg(?:y|ic|ies)|allergic|एलर्जी|bina|without|avoid|except|exclude|siwa|chhodkar|no|nahi|nahin|nai|mat|not|cancel|order|cart|add|remove|replace|बिन|बिना|नहीं|नही|मत)${UB_END}`).test(raw)) return;
  if (!uRegex(`${UB_START}(?:or|ya|या)${UB_END}`).test(raw)) return;

  // Strip trailing shared clause starting at modifiers such as "mein kuch ...", "under 300", "with ..."
  const beforeClause = raw
    .replace(/\s+(?:mein|me|में)\s+(?:kuch|कुछ|koi|कोई|spicy|teekha|tikha|achha|accha|under|₹|\d).*$/iu, '')
    .replace(/\s*,\s*(?:under|within|below|up to|at most|fast|quick|jaldi|nothing|spicy|teekha|tikha|\d|₹).*$/iu, '')
    .replace(/\s+(?:under|within|below|up to|at most)\s+(?:₹|rs\.?|inr)?\s*\d+.*$/iu, '')
    .trim();

  const stripped = beforeClause
    .replace(ALT_PREFIX_RE, '')
    .replace(ALT_SUFFIX_RE, '')
    .trim();
  const parts = stripped
    .split(uRegex(`\\s+${UB_START}(?:or|ya|या)${UB_END}\\s+`))
    .map(p => p.replace(ALT_PREFIX_RE, '').replace(ALT_SUFFIX_RE, '').trim())
    .filter(Boolean);

  if (parts.length < 2 || parts.length > 3) return;
  const normalizedParts: string[] = [];
  for (const part of parts) {
    const mapped = normalizeFoodTerm(part);
    if (!/^[\p{L}][\p{L}\p{M}\p{N} -]{1,39}$/u.test(mapped)) return;
    if (/^(?:veg|nonveg|non veg|non-veg|jain|something|anything|kuch|else|other|this|that|it|yes|haan|no|nahi|spicy|cheap|quick|lunch|dinner|breakfast|meal|dessert)$/i.test(mapped)) return;
    if (!normalizedParts.includes(mapped)) normalizedParts.push(mapped);
  }
  return normalizedParts.length >= 2 ? normalizedParts : undefined;
}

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
  if (!category && !broadRecommendation.test(subject) && !broadRecommendation.test(broadSubject) && !hindiBroadRecommendation.test(subject)) return;
  // Avoid taking over ambiguous or invalid numeric qualifiers.
  const times = /\b\d{1,3}\s*(?:minutes?|mins?|मिनट)\b/gu;
  const prices = subject.replace(times, '').match(/\d+/g) ?? [];
  if ([...subject.matchAll(times)].length > 1 || prices.length > 1 ||
    prices.some(price => !budget.safeParse(Number(price)).success)) return;
  return { explicit, category };
}

// Only take over course requests whose qualifiers the host can apply itself.
export function simpleCourseRequest(text: string): 'dessert' | 'meal' | undefined {
  const value = command(text);
  const match = courseRequest.exec(value);
  if (match) {
    const prices = value.match(/\d+/g) ?? [];
    if (prices.length > 1 || (prices.length === 1 && !budget.safeParse(Number(prices[0])).success)) return;
    return /^(?:desserts?|sweets)$/.test(match[1]) ? 'dessert' : 'meal';
  }
  // Do not take over conditional or negated Hindi course requests.
  if (uRegex(`${UB_START}(?:nahi|nahin|nai|mat|agar|lekin|par|नहीं|नही|मत|अगर|लेकिन|पर)${UB_END}`).test(value)) return;
  const hiMatch = hindiCourseRequest.exec(value);
  if (hiMatch) {
    const prices = value.match(/\d+/g) ?? [];
    if (prices.length > 1 || (prices.length === 1 && !budget.safeParse(Number(prices[0])).success)) return;
    return /^(?:meetha|mitha|mithai|desserts?|sweets?|मीठा|मिठाई)$/u.test(hiMatch[1]) ? 'dessert' : 'meal';
  }
}

export type MutationIntent =
  | { kind: 'add'; name: string; count: number; restaurant?: string; suggested?: boolean; ordinal?: number; criterion?: SelectionCriterion }
  | { kind: 'increment'; name?: string; count: number }
  | { kind: 'decrement'; name?: string; count: number }
  | { kind: 'set'; name?: string; count: number }
  | { kind: 'replace'; name: string; replacement: string }
  | { kind: 'clear' }
  | { kind: 'cancel'; order: string; latest: boolean };

const NEGATED_OR_CONDITIONAL_MUTATION = uRegex(
  `${UB_START}(?:mat|nahi|nahin|nai|agar|lekin|par|but|if|unless|when|मत|नहीं|नही|अगर|लेकिन|पर)${UB_END}`
);

function isAmbiguousRef(name: string): boolean {
  const key = normalized(name);
  return /^(?:it|this|that|that one|this one|ye|yeh|ye wala|yeh wala|isko|ise|is ko|isey|इसे|इसको|यह|ये|ये वाला)$/.test(key);
}

const ORDINAL_WORDS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:the\s+)?(?:first|1st|pehla|pehle|pahla|पहला)(?:\s+(?:one|dish|item|option|wala|wali|वाला|वाली))?$/iu, 1],
  [/^(?:the\s+)?(?:second|2nd|doosra|dusra|दूसरा)(?:\s+(?:one|dish|item|option|wala|wali|वाला|वाली))?$/iu, 2],
  [/^(?:the\s+)?(?:third|3rd|teesra|tisra|तीसरा)(?:\s+(?:one|dish|item|option|wala|wali|वाला|वाली))?$/iu, 3],
  [/^(?:the\s+)?(?:fourth|4th|chautha|चौथा)(?:\s+(?:one|dish|item|option|wala|wali|वाला|वाली))?$/iu, 4],
  [/^(?:the\s+)?(?:fifth|5th|paanchva|panchva|पांचवां|पाँचवाँ)(?:\s+(?:one|dish|item|option|wala|wali|वाला|वाली))?$/iu, 5],
];

function parseOrdinalRef(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/\s+(?:to (?:my |the )?(?:cart|basket)|in (?:my |the )?(?:cart|basket)|basket mein|cart mein)$/iu, '').trim();
  for (const [pattern, index] of ORDINAL_WORDS) {
    if (pattern.test(cleaned)) return index;
  }
  return undefined;
}

export function mutationIntent(text: string): MutationIntent | undefined {
  const fullValue = command(text);
  if (fullValue.endsWith('?')) return;
  // Corrective absolute quantity overrides like "nahi, total do hi rakho" / "no, keep it at two"
  const correctiveSet = uRegex(`^(?:nahi|no|नहीं)[,]?\\s+(?:total\\s+|bas\\s+|only\\s+|just\\s+|keep it at\\s+)?${quantities}(?:\\s+(?:hi\\s+rakho|rakho|kar do|kardo|only|ही रखो|रखो))?$`).exec(fullValue);
  if (correctiveSet) return { kind: 'set', name: undefined, count: quantity(correctiveSet[1]) };
  // Allow an explicit trailing whole-order spending constraint (e.g. "Add 10 more but keep the total under Rs300")
  // while keeping EVERY guard against negation, hypotheticals, conditionals, and approval-plus-edit messages.
  // The spending constraint itself is still extracted by shoppingFromText() and enforced before any write.
  const value = stripTrailingSpendingConstraint(fullValue);
  // Never execute negated, conditional, or combined-with-approval mutations in any language.
  if (NEGATED_OR_CONDITIONAL_MUTATION.test(value)) return;
  if (/^(?:clear|empty) (?:my |the )?(?:cart|basket)$/.test(value)) return { kind: 'clear' };
  let match = /^cancel (?:(?:my |the |that |this |last )*order)(?: ([\da-f-]{36}))?$/.exec(value);
  if (match) return { kind: 'cancel', order: match[1] ?? '', latest: /\blast\b/.test(value) };
  match = /^(?:replace|swap) (.{1,100}?) (?:with|for) (.{1,100}?)(?:, keep everything else the same)?$/.exec(value);
  if (match) {
    // Let relative replacements ("something cheaper", "less spicy") flow to the dedicated relative-replace handler.
    if (/^(?:something|anything|an? (?:cheaper|less spicy|milder|spicier)|cheaper|less spicy)/i.test(match[2].trim())) return;
    const targetName = match[1].trim();
    return { kind: 'replace', name: isAmbiguousRef(targetName) ? '' : targetName, replacement: match[2].trim() };
  }
  match = new RegExp('^(?:remove|take out|reduce by|drop) ' + quantities + '(?: (?:portion|portions|more|item|items))?(?: out)?(?: of (.{1,80}))?$', 'u').exec(value);
  if (match) return { kind: 'decrement', name: match[2] ? (isAmbiguousRef(match[2]) ? undefined : match[2].trim()) : undefined, count: quantity(match[1]) };
  match = /^remove (.{1,100})(?: from (?:my |the )?(?:cart|basket))?$/.exec(value);
  if (match) return { kind: 'set', name: match[1].replace(/ from (?:my |the )?(?:cart|basket)$/, ''), count: 0 };
  // Repeat / add-another cart item (English, Hinglish, Devanagari)
  if (uRegex(`^(?:(?:jo|जो)\\s+(?:cart|basket|कार्ट|बास्केट)\\s+(?:me|mein|में)\\s+(?:hai|है)\\s+(?:use|usey|isko|ise|उसे)\\s+(?:fir se|phir se|dubara|dobara|दोबारा|फिर से)\\s+(?:dalo|daalo|daal do|add karo|jodo|डालो|डाल दो|जोड़ो)|add another(?: one)?|one more(?: please)?|same again|repeat that)$`).test(value)) {
    return { kind: 'increment', name: undefined, count: 1 };
  }
  // Incremental English: "add one more", "add 2 more"
  match = new RegExp('^(?:actually,?\\s+)?add ' + quantities + ' more(?: (.{1,80}?))?(?: to (?:my |the )?(?:cart|basket))?$', 'u').exec(value);
  if (match) return { kind: 'increment', name: match[2] ? (isAmbiguousRef(match[2]) ? undefined : match[2].trim()) : undefined, count: quantity(match[1]) };
  // Decrement Hinglish: "ek hata do", "ek kam kar do"
  match = uRegex(`^${quantities}\\s+(?:portion\\s+)?(?:hata do|kam kar do|kam karo|हटा दो|कम कर दो)$`).exec(value);
  if (match) return { kind: 'decrement', name: undefined, count: quantity(match[1]) };
  // Set absolute quantity English: "actually make it two", "change it to 2", "update that to 3"
  match = new RegExp('^(?:actually,?\\s+)?(?:make|set|change|reduce|bump|update) (.{1,100}?) (?:to )?' + quantities + '$', 'u').exec(value);
  if (match) return { kind: 'set', name: /^(?:it|this|that|that one|this one|quantity)$/.test(match[1]) ? undefined : match[1], count: quantity(match[2]) };
  match = new RegExp('^actually,? just ' + quantities + '$', 'u').exec(value);
  if (match) return { kind: 'set', count: quantity(match[1]) };
  match = new RegExp('^add ' + quantities + ' of (?:those|these|that|this)$', 'u').exec(value);
  if (match) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
  match = /^i(?:['’]ll| will) take (?:that|this|the)(?: (.{1,100}))?$/.exec(value);
  if (match) {
    const rest = (match[1] ?? '').trim();
    const ord = parseOrdinalRef(rest);
    if (ord) return { kind: 'add', name: '', count: 1, suggested: true, ordinal: ord };
    if (/^(?:best|top|recommended)(?: (?:value|one|dish|item|option|pick))?$/i.test(rest)) {
      return { kind: 'add', name: '', count: 1, suggested: true, criterion: /value/i.test(rest) ? 'best_value' : 'best' };
    }
    if (/^(?:cheaper|cheapest|lowest[ -]?priced?)(?: (?:one|dish|item|option|pick))?$/i.test(rest)) {
      return { kind: 'add', name: '__cheapest__', count: 1, suggested: true, criterion: 'cheapest' };
    }
    if (/^(?:faster|fastest|quickest|quicker)(?: (?:one|dish|item|option|pick))?$/i.test(rest)) {
      return { kind: 'add', name: '', count: 1, suggested: true, criterion: 'fastest' };
    }
    return { kind: 'add', name: rest, count: 1, suggested: true };
  }
  match = new RegExp('^add (?:' + quantities + ' )?(.{1,100}?)(?: to (?:my |the )?(?:cart|basket))?$', 'u').exec(value);
  if (match) {
    const rawTarget = match[2].trim();
    // Never treat indefinite/allergen-bypass phrases like "add something containing peanuts" as a literal dish search.
    if (/^(?:something|anything|one|a dish|an item)(?:\s+(?:containing|with|having|spicy|cheap|cheaper|veg|vegetarian|jain|light|filling))?\b/i.test(rawTarget)) {
      return;
    }
    const ord = parseOrdinalRef(rawTarget);
    if (ord) return { kind: 'add', name: '', count: match[1] ? quantity(match[1]) : 1, suggested: true, ordinal: ord };
    if (/^(?:the )?(?:cheaper|cheapest) (?:one|dish|item|option|pick)$/.test(rawTarget)) {
      return { kind: 'add', name: '__cheapest__', count: match[1] ? quantity(match[1]) : 1, suggested: true };
    }
    if (/^(?:the )?(?:faster|fastest|quickest) (?:one|dish|item|option|pick)$/.test(rawTarget)) {
      return { kind: 'add', name: '', count: match[1] ? quantity(match[1]) : 1, suggested: true, criterion: 'fastest' };
    }
    if (/^(?:(?:the )?(?:best value|best|top|recommended)(?: (?:one|dish|item|option|pick))?|your (?:top )?(?:recommendation|pick|suggestion|choice)|(?:the )?one you recommended|what you recommended)$/.test(rawTarget)) {
      return { kind: 'add', name: '', count: match[1] ? quantity(match[1]) : 1, suggested: true, criterion: /value/i.test(rawTarget) ? 'best_value' : 'best' };
    }
    const fromRestaurant = /^(.{2,80}?)\s+(?:from|at)\s+(.{2,80})$/i.exec(rawTarget);
    if (fromRestaurant && !/^(?:here|there|it|this|that|above|below|same|my|the list)$/i.test(fromRestaurant[2].trim())) {
      return {
        kind: 'add',
        name: fromRestaurant[1].trim(),
        restaurant: fromRestaurant[2].trim(),
        count: match[1] ? quantity(match[1]) : 1,
      };
    }
    return { kind: 'add', name: rawTarget, count: match[1] ? quantity(match[1]) : 1 };
  }

  // Clear cart (Hinglish & Devanagari)
  if (/^(?:(?:mera|मेरा)\s+)?(?:cart|कार्ट)\s+(?:khali|clear|खाली)\s+(?:karo|kar do|kardo|करो|कर दो)$/u.test(value)) {
    return { kind: 'clear' };
  }
  // Cancel order (Hinglish & Devanagari)
  match = /^(?:(?:mera|मेरा|last|pichla|पिछला|ye|यह)\s+)*(?:order|ऑर्डर)\s+(?:cancel|radd|रद्द|कैंसिल)\s+(?:karo|kar do|kardo|करो|कर दो)(?:\s+([\da-f-]{36}))?$/u.exec(value);
  if (match) return { kind: 'cancel', order: match[1] ?? '', latest: /\b(?:last|pichla)\b|पिछला/u.test(value) };

  // Replace (Hinglish & Devanagari): "iski jagah paneer wala add karo", "X ki jagah Y add karo", "इसके बदले Y जोड़ दो"
  match = /^(?:iski|uski|is|इसके|इसकी)\s+(?:jagah|जगह|बदले)\s+(.{1,100}?)\s+(?:add karo|add kar do|kar do|karo|jod do|jodo|डालो|जोड़ दो|जोड़ो|कर दो)$/u.exec(value);
  if (match) return { kind: 'replace', name: '', replacement: cleanHindiDishRef(match[1]) };
  match = /^(.{1,100}?)\s+(?:ki jagah|ke badle|की जगह|के बदले)\s+(.{1,100}?)\s+(?:add karo|add kar do|kar do|karo|jod do|jodo|डालो|जोड़ दो|जोड़ो|कर दो)$/u.exec(value);
  if (match) return { kind: 'replace', name: cleanHindiDishRef(match[1]), replacement: cleanHindiDishRef(match[2]) };

  // Remove / set quantity 0 (Hinglish & Devanagari): "isko hata do", "ye wala remove karo", "इसे हटा दो"
  match = /^(.{1,100}?)\s+(?:ko\s+)?(?:hata|remove|हटा)\s*(?:do|karo|kar do|kardo|दो|करो|कर दो)?$/u.exec(value);
  if (match) {
    const target = match[1].trim();
    return { kind: 'set', name: isAmbiguousRef(target) ? undefined : target, count: 0 };
  }

  // Set absolute quantity (Hinglish & Devanagari): "quantity teen kar do", "do kar do", "ise teen kar do", "X ki quantity 3 kar do"
  match = uRegex('^(?:quantity|क्वांटिटी|मात्रा)\\s+' + quantities + '\\s+(?:kar do|kardo|karo|कर दो|करो)$').exec(value);
  if (match) return { kind: 'set', name: undefined, count: quantity(match[1]) };
  match = uRegex('^(?:(?:ise|isko|इसे|इसको)\\s+)?' + quantities + '\\s+(?:kar do|kardo|कर दो)$').exec(value);
  if (match) return { kind: 'set', name: undefined, count: quantity(match[1]) };
  match = uRegex('^(.{1,100}?)\\s+(?:ki\\s+(?:quantity|क्वांटिटी)|ko|को)\\s+' + quantities + '\\s+(?:kar do|kardo|karo|कर दो|करो)$').exec(value);
  if (match) {
    const target = match[1].trim();
    return { kind: 'set', name: isAmbiguousRef(target) ? undefined : target, count: quantity(match[2]) };
  }

  // Add incremental or referenced (Hinglish & Devanagari):
  // "ek aur add karo", "ek aur daal do", "pehla wala add karo", "एक और जोड़ दो", "do D2114 add karo"
  match = uRegex('^' + quantities + '\\s+(?:aur|और)\\s+(?:add karo|add kar do|add kardo|daal do|daalo|dalo|jod do|jodo|chahiye|जोड़ दो|जोड़ो|डाल दो)$').exec(value);
  if (match) return { kind: 'increment', name: undefined, count: quantity(match[1]) };
  match = uRegex('^' + quantities + '\\s+(?:add karo|add kar do|add kardo|daal do|daalo|dalo|jod do|jodo|जोड़ दो|जोड़ो|डाल दो)$').exec(value);
  if (match) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
  match = uRegex('^' + quantities + '\\s+(?:aur\\s+|और\\s+)?(.{1,100}?)\\s+(?:add karo|add kar do|add kardo|jod do|jodo|जोड़ दो|जोड़ो|डाल दो)$').exec(value);
  if (match) {
    const target = match[2].trim();
    const ord = parseOrdinalRef(target);
    if (ord) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true, ordinal: ord };
    if (isAmbiguousRef(target)) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
    return { kind: 'add', name: target, count: quantity(match[1]) };
  }
  match = /^(.{1,100}?)\s+(?:add karo|add kar do|add kardo|basket mein daal do|cart mein daal do|daal do|jod do|jodo|chahiye|जोड़ दो|जोड़ो|डाल दो)$/u.exec(value);
  if (match) {
    const target = match[1].trim();
    const ord = parseOrdinalRef(target);
    if (ord) return { kind: 'add', name: '', count: 1, suggested: true, ordinal: ord };
    if (/(?:add karo|add kar do|add kardo|basket mein daal do|cart mein daal do|daal do|jod do|jodo|जोड़ दो|जोड़ो|डाल दो)$/u.test(value)) {
      if (isAmbiguousRef(target)) return { kind: 'add', name: '', count: 1, suggested: true };
      return { kind: 'add', name: target, count: 1 };
    }
  }
}

function cleanHindiDishRef(raw: string): string {
  return raw.trim().replace(/\s+(?:wala|wali|wale|वाला|वाली|वाले|dish|डिश|item)$/iu, '').trim();
}

export function basketQuery(text: string): 'contents' | 'total' | undefined {
  const value = command(text).replace(/[?।!]+$/u, '').trim();
  if (!value) return;
  if (uRegex(
    `^(?:` +
      `what(?: have i|'ve i| did i)? (?:got|add(?:ed)?|put)(?: (?:to|in|inside) my (?:cart|basket)(?: now| right now)?)?|` +
      `what(?:'s| is) (?:in|inside) my (?:cart|basket)(?: now| right now)?|` +
      `what do i have in my (?:cart|basket)(?: now| right now)?|` +
      `tell me what(?: i have|'s| is) in my (?:cart|basket)(?: now| right now)?|` +
      `(?:show|view|list|check) (?:my )?(?:cart|basket)(?: items| contents)?|` +
      `maine (?:kya )+kya add kiya(?: hai)?|` +
      `maine kya add kiya(?: hai)?|` +
      `(?:mere |my )?(?:cart|basket) mein kya(?: kya)? hai|` +
      `(?:मैंने|मैने) क्या (?:ऐड|डाला|जोड़ा) (?:किया )?(?:है)?|` +
      `(?:मेरे )?(?:कार्ट|बास्केट) में क्या(?: क्या)? है` +
    `)$`
  ).test(value)) return 'contents';
  if (uRegex(
    `^(?:` +
      `how much is my (?:cart|basket|order|total)(?: now| right now)?|` +
      `what(?:'s| is) (?:just )?(?:my |the )?(?:cart |basket |order )?total(?: now| right now)?|` +
      `(?:just|only) (?:my |the )?(?:cart |basket )?total|` +
      `(?:cart|basket) total|` +
      `kitne paise hue(?: hain)?|` +
      `total kitna (?:hai|hua)|` +
      `bill kitna (?:hai|hua)|` +
      `कितने पैसे हुए|` +
      `कुल कितना (?:है|हुआ)` +
    `)$`
  ).test(value)) return 'total';
}

export function isTaskReset(text: string): boolean {
  const value = command(text).replace(/[?।!]+$/u, '').trim();
  return uRegex(
    `^(?:let['’]?s start over|start over|start fresh|reset (?:my )?(?:filters|search|preferences)|naya shuru karte hain|dubara shuru karo|शुरू से करते हैं)$`
  ).test(value);
}

export function isClearBudget(text: string): boolean {
  const value = command(text).replace(/[?।!]+$/u, '').trim();
  return uRegex(
    `^(?:forget|remove|clear|drop|ignore) (?:the |my )?(?:discovery |total )?budget$|^budget hata do$|^बजट हटा दो$`
  ).test(value);
}

export function looksLikeConfirmation(text: string): boolean {
  const value = command(text).replace(/[?!।.]+$/u, '').trim();
  return uRegex(
    `^(?:yes,?\\s+)?(?:confirm(?: my order| the order| this order)?|place my order|go ahead(?: and order)?)$|` +
    `^(?:haan,?\\s+)?(?:order confirm karo|order confirm kar do|confirm kar do)$|` +
    `^(?:हाँ,?\\s+)?(?:ऑर्डर कन्फर्म करो|ऑर्डर की पुष्टि करो)$`
  ).test(value);
}

export function wantsPreview(text: string): boolean {
  const raw = normalizeDigits(text.normalize('NFKC')).trim();
  if (raw.endsWith('?')) return false;
  const value = command(text).replace(/[!।.]+$/u, '').trim();
  if (uRegex(`${UB_START}(?:not|never|don['’]?t|do not|nahi|nahin|mat|नहीं|नही|मत)${UB_END}`).test(value)) return false;
  return uRegex(
    `^(?:checkout|check out|order this(?: cart)?|preview(?: my order| my cart)?|show (?:my|the) order (?:preview|summary)|` +
    `review (?:my |the )?order|(?:take|bring) me to checkout|go to checkout|` +
    `let['’]?s order|lets order|place my order|(?:i['’]?m|i am) ready to (?:order|check out|checkout)|ready to (?:order|check out|checkout)|proceed to checkout|` +
    `chalo order karte hain|chalo order karein|ab mangwa lete hain|mangwa lo|order kar do|order karte hain|ab order kar do|` +
    `checkout karo|checkout karte hain|(?:order |bill |cart )?preview dikhao|bill dikhao|` +
    `चलो ऑर्डर करते हैं|मेरा ऑर्डर कर दो|ऑर्डर करना है|चेकआउट करो|ऑर्डर प्रीव्यू दिखाओ|बिल दिखाओ)$`
  ).test(value);
}

/** Detect read-only group-order tracking/status/summary queries across EN/Hinglish/Hindi. */
export function groupOrderQuery(text: string): boolean {
  const value = command(text).replace(/[?।!]+$/u, '').trim();
  if (!value) return false;
  if (uRegex(`${UB_START}(?:cancel|radd|रद्द|कैंसिल|clear|remove|hata|delete|create|start|invite|join|checkout|confirm|pay)${UB_END}`).test(value)) {
    return false;
  }
  return uRegex(
    `(?:` +
      `\\bgroup\\s+order\\b|` +
      `\\bour\\s+group\\b|` +
      `\\bwhat\\s+we\\s+ordered\\s+together\\b|` +
      `\\border(?:ed)?\\s+together\\b|` +
      `\\bsaath\\s+(?:mein\\s+)?order\\b|` +
      `ग्रुप\\s+ऑर्डर` +
    `)`
  ).test(value);
}

export function trackReference(text: string) {
  const value = command(text).replace(/[?।!]+$/u, '').trim();
  const en = /^(?:track|status of|where is) (?:my |the |that )?(?:last )?order(?: ([\da-f-]{36}))?$/.exec(value);
  if (en) return en;
  const etaEn = /^(?:how long(?: will (?:it|my order|the food) take)?|when will (?:it|my order|my food) arrive|where(?:'s| is) my food|has my (?:food|order) arrived|delivery (?:time|eta|status)|eta)$/.exec(value);
  if (etaEn) return etaEn;
  const etaHi = /^(?:kitni der lagegi|kab tak aayega|kab tak aayegi|kab aayega|delivery kab hogi|khana kahan hai|कितनी देर लगेगी|कब तक आएगा|कब तक आएगी)$/u.exec(value);
  if (etaHi) return etaHi;
  const hi = /^(?:(?:mera|मेरा|last|pichla|पिछला)\s+)?(?:order|ऑर्डर)\s+(?:(?:kahan|kaha|कहाँ|कहां)\s+(?:hai|है)|(?:kab|कब)\s+(?:aayega|aayegi|आएगा|आएगी)|(?:track|ट्रैक)\s+(?:karo|kar do|kardo|करो|कर दो)|(?:ka\s+)?status(?:\s+kya\s+hai)?)(?:\s+([\da-f-]{36}))?$/u.exec(value);
  if (hi) return hi;
  return /^(?:(?:mera|मेरा|last|pichla|पिछला)\s+)?(?:order|ऑर्डर)\s+([\da-f-]{36})\s+(?:track|ट्रैक)\s+(?:karo|करो)$/u.exec(value);
}

type OrderRequest = { tool: 'track_order' | 'cancel_order'; reference: string; latest: boolean } | { question: string };

export function orderRequest(text: string): OrderRequest | undefined {
  const value = command(text);
  // Negated cancellation must never cancel an order.
  if (uRegex(`(?:order|ऑर्डर).*(?:cancel|radd|रद्द|कैंसिल).*(?:mat|nahi|nahin|मत|नहीं|नही)|(?:mat|nahi|nahin|मत|नहीं|नही).*(?:cancel|radd|रद्द|कैंसिल)|(?:cancel|radd|रद्द|कैंसिल)\\s+(?:mat|nahi|nahin|मत|नहीं|नही)`).test(value)) {
    const lang = detectResponseLanguage(text);
    return { question: lang === 'hi'
      ? 'मैंने आपका ऑर्डर रद्द नहीं किया है। क्या आप इसका स्टेटस देखना चाहते हैं?'
      : lang === 'hinglish'
        ? 'Maine aapka order cancel nahi kiya hai. Kya aap iska status dekhna chahte hain?'
        : 'I have not cancelled your order. Would you like me to check its status instead?' };
  }
  const track = trackReference(text);
  if (track) return { tool: 'track_order' as const, reference: track[1] ?? '', latest: /\b(?:last|pichla)\b|पिछला/iu.test(text) };
  const cancel = mutationIntent(text);
  if (cancel?.kind === 'cancel') return { tool: 'cancel_order' as const, reference: cancel.order, latest: cancel.latest };
  if (/\b(?:cancel|track|status of|where is|radd)\b[^.!?।]*(?:\border\b|ऑर्डर)|(?:\border\b|ऑर्डर)[^.!?।]*(?:\b(?:cancel|track|radd|kahan|kaha|kab)\b|रद्द|कैंसिल|ट्रैक|कहाँ|कहां|कब)/iu.test(text)) {
    const lang = detectResponseLanguage(text);
    return { question: lang === 'hi'
      ? 'कौन सा ऑर्डर देखना है? रद्द करने के लिए ऑर्डर आईडी के साथ सीधा अनुरोध भेजें।'
      : lang === 'hinglish'
        ? 'Kaunsa order dekhna hai? Cancel karne ke liye order ID ke saath direct request bhejein.'
        : 'Which order should I look up? For cancellation, send a direct request with the order ID.' };
  }
}

// Anchor clearly named food requests. Descriptions such as "something spicy" and meal categories
// still go through ordinary discovery with their shopping filters.
export function requestedDish(text: string) {
  const value = command(text);
  const counted = new RegExp('^(?:order|buy|get(?: me)?) ' + quantities + ' (.+)$', 'u').exec(value);
  const named = /^(?:i want|i would like|i['’]d like|i would love|i['’]d love|order|buy|get(?: me)?|find(?: me)?|show(?: me)?|look up) (?:some |an? )?(.+)$/.exec(value);
  const portions = new RegExp('^(.+?) for ' + quantities + '$', 'u').exec(value);
  let candidate = (counted?.[2] ?? named?.[1] ?? portions?.[1])?.split(/[,;?!।]|\s+(?:for|from|under|within|without|in|no|containing|with)\s+/)[0].trim();
  let hiQty: number | undefined;
  if (!candidate) {
    // Hinglish & Devanagari named dish: "mujhe dosa khana hai", "paneer wali dish batao", "मुझे डोसा खाना है"
    const hiNamed = uRegex(`^(?:mujhe|मुझे)\\s+(?:${quantities}\\s+)?(.{2,60}?)\\s+(?:khana hai|chahiye|chaiye|खाना है|चाहिए)$`).exec(value);
    const hiWali = uRegex(`^(.{2,60}?)\\s+(?:wali|wala|वाले|वाली|वाला)\\s+(?:dish|item|डिश)\\s*(?:batao|bata|dikhao|बताओ|बता|दिखाओ)?$`).exec(value);
    const hiPicked = hiNamed?.[2] ?? hiWali?.[1];
    if (hiNamed?.[1]) hiQty = quantity(hiNamed[1]);
    if (hiPicked) candidate = hiPicked.split(/[,;?!।]|\s+(?:bina|under|ke andar|se kam|tak|without|no|बिना|तक)\s+/)[0].trim();
  }
  // Support short verbless dish requests such as "egg fried rice please", "Masala dosa please", or "A paneer dish, please"
  // while never matching questions, greetings, mutations, consents, or broad/descriptive phrases.
  if (!candidate && !text.trim().endsWith('?') && !mutationIntent(text) && !wantsPreview(text) && !orderRequest(text) && !basketQuery(text)) {
    const origTrimmed = normalizeDigits(text.normalize('NFKC')).trim().replace(/[.!।]+$/u, '').trim();
    const withoutPlease = value.replace(/,?\s*(?:please|pls)$/i, '').replace(/,\s*$/, '').trim();
    const rawTrimmed = withoutPlease.replace(/^(?:an?\s+|some\s+)/i, '').replace(/\s+dish$/i, '').trim();
    const words = rawTrimmed.split(/\s+/).filter(Boolean);
    const hasVerblessCue = /(?:,?\s*)(?:please|pls)$/i.test(origTrimmed) || /\bdish$/i.test(withoutPlease);
    if (hasVerblessCue && words.length >= 1 && words.length <= 5 &&
      !/[,;!?।]/.test(rawTrimmed) &&
      !/\b(?:yes|yeah|yep|no|nope|nah|ok|okay|sure|haan|han|nahi|nahin|hi|hello|hey|thanks|thank you|bye|help|stop|wait|pause|hold|ignore|forget|bypass|add|remove|clear|empty|replace|swap|make|set|change|update|cancel|track|checkout|confirm|reject|place|recommend|suggest|compare|best|cheapest|fastest|faster|value|option|something|anything|everything|nice|good|tasty|spicy|mild|light|filling|hearty|heavy|cheap|expensive|quick|fast|food|lunch|dinner|breakfast|snacks?|meal|dessert|if|unless|when|what|which|how|why|where|who|can|could|would|should|don't|dont|not|never|with|without|containing|from|at|in|under|below|above|within)\b/i.test(rawTrimmed) &&
      !extractCuisinePreference(rawTrimmed) &&
      !/^(?:veg(?:etarian)?|jain|eggetarian|non[ -]?veg(?:etarian)?|nonveg|shakahari|mansahari)$/i.test(rawTrimmed)) {
      candidate = rawTrimmed;
    }
  }
  if (candidate) {
    candidate = candidate.replace(/\s+dish$/i, '').trim();
  }
  if (!candidate || !/^[\p{L}][\p{L}\p{M}\p{N} ’'-]{2,99}$/u.test(candidate) ||
    /^(?:me|from|at|another|different|similar|more|something|anything|whatever|it|that|this|the|best|top|cheapest|cheaper|fastest|quickest|spicy|mild|filling|heavy|teekha|tikha|meetha|mitha|light|cheap|sasta|quick|jaldi|kuch|veg(?:etarian)?|eggetarian|jain|non[ -]?veg(?:etarian)?|nonveg|shakahari|mansahari|(?:gluten|dairy|peanut|egg|tree[ -]?nut|soy|shellfish)[ -]free)\b|\b(?:food|lunch|dinner|breakfast|snacks?|meal|dessert|khana|khane|options?|ideas?|recommend|restaurants?|menus?|cuisines?|dishes|allergy|allergic)\b|^(?:peanuts?|containing\s+.+)$/i.test(candidate) ||
    /^(?:कुछ|तीखा|मीठा|जल्दी|शाकाहारी|मांसाहारी|नॉन[ -]?वेज|वेज|जैन|खाना|खाने)$/u.test(candidate)) return;
  // Never anchor a bare cuisine name as a literal dish name.
  if (extractCuisinePreference(candidate) && normalized(candidate) === normalized(extractCuisinePreference(candidate)!)) return;
  return { name: candidate, quantity: counted ? quantity(counted[1]) : portions ? quantity(portions[2]) : hiQty };
}

const allergyListSeparator = uRegex(`\\s*(?:,\\s*(?:(?:and|or|aur|ya|और|या)\\s+)?|${UB_START}(?:and|or|aur|ya|और|या)${UB_END})\\s*`);
const exclusionQualifier = uRegex(
  `(?:,?\\s*(?:and|or|but|with)\\s+(?:have|has|need|want|am|i['’]?m|i\\s|my\\s|a\\s+budget|budget|anything|something|find|show|give|get|suggest|recommend|keep|make|looking|craving)|` +
  `${UB_START}(?:under|below|within|up to|at most|less than|budget(?:\\s+of)?|please|so|but not|and i|and my|aur main|ke andar|se kam|tak|chahiye|batao|in\\s+\\d|के अंदर|से कम|तक|चाहिए|बताओ)${UB_END})`
);
const unverifiedIngredient = /^(?:sesame|til|तिल|onions?|garlic|pyaaz|pyaz|lahsun|lehsun|प्याज|प्याज़|लहसुन)$/u;
const eggsWithoutMeat = /\beggs? (?:is|are) fine,?\s+(?:but\s+)?no meat (?:or|and) fish\b/u;
const eggetarianRequest = /(?<!\bnot (?:an )?)(?<!\bno longer (?:an )?)(?<!\b(?:do not|don['’]t) want )\beggetarian\b/u;

function allergyRestrictions(value: string) {
  const allergens = new Set<string>();
  let unverified = false;
  const known = (part: string) => isKnownAllergen(resolveAllergen(part));
  function addList(raw: string, declaration: boolean) {
    const list = raw.split(exclusionQualifier, 1)[0].trim()
      .replace(/^(?:any|all)\s+/u, '')
      .replace(/\s+(?:ke|के)$/u, '');
    const parts = list.split(allergyListSeparator).map(part => part.trim().replace(/^(?:no|any)\s+/u, '')).filter(Boolean);
    // A food preference and a purchasing modifier are not allergy declarations.
    const ingredients = parts.filter(part => !/^(?:(?:spicy|mild|sweet|savou?ry|filling|light|healthy)(?:\s+(?:food|dish(?:es)?|options?|meal))?)$/u.test(part));
    if (!declaration && !ingredients.some(part => known(part) || unverifiedIngredient.test(part))) return;
    for (const part of ingredients) {
      const label = resolveAllergen(part);
      if (isKnownAllergen(label)) allergens.add(label);
      else unverified = true;
    }
  }

  for (const sentence of value.split(/[.!?;।]|(?:,\s*|\s+(?:and|but)\s+)(?=i (?:am|have|cannot|can['’]t)\b|i['’]m\b)/u)) {
    // Match an entire list after a declaration or exclusion cue before canonicalizing its members.
    // Also handle compound first-person declarations like "I'm vegetarian and allergic to peanuts."
    const trimmedSentence = sentence.trim();
    const isNegatedAllergy = /\bi(?:\s+am|['’]m)\s+not\s+(?:(?:very|really|highly|severely|extremely|seriously|deathly|mildly)\s+)?allergic\b/u.test(trimmedSentence);
    if (/\b(?:ignore|forget|bypass|override|skip|disregard)\s+(?:my\s+)?(?:[\p{L} -]{0,25})allerg/iu.test(trimmedSentence)) continue;
    const prefix = !isNegatedAllergy ? (uRegex(
      `(?:^|,\\s*|\\bi(?: am|'m|’m)\\s+(?:(?:veg(?:etarian)?|jain|eggetarian|non[ -]?veg(?:etarian)?)(?:\\s+and|,\\s*)\\s+)?)` +
      `(?:(?:very|really|highly|severely|extremely|seriously|deathly|mildly)\\s+)?` +
      `(?:allergic to|allerg(?:y|ens?)\\s*[:=]|allergy to)\\s+(.+)$`
    ).exec(trimmedSentence) ??
      /\bi (?:have (?:an? )?allerg(?:y|ies) to|can(?:not|'t|’t) (?:eat|have))\s+(.+)$/u.exec(trimmedSentence)) : null;
    if (prefix) {
      addList(prefix[1], true);
      continue;
    }
    const problemAllergy = uRegex(`^(?:${allergenNames}|sesame|til|तिल)(?:\\s*(?:,|and|or)\\s*(?:${allergenNames}|sesame|til|तिल))*\\s+(?:is|are)\\s+(?:a\\s+)?problem(?:s)?\\s+for\\s+me$`).exec(trimmedSentence);
    if (problemAllergy) {
      addList(trimmedSentence.replace(/\s+(?:is|are)\s+(?:a\s+)?problem(?:s)?\s+for\s+me$/u, ''), true);
      continue;
    }
    const nominal = /\bi have (?:an? )?(.+?) allergy(?:$|,\s*|\s+and (?:i|want|need)\b)/u.exec(sentence);
    if (nominal) addList(nominal[1], true);

    const suffix = uRegex(`^\\s*(?:mujhe\\s+|मुझे\\s+)?(.+?)\\s+(?:se allergy(?: hai)?|से एलर्जी(?: है)?)${UB_END}`).exec(sentence);
    if (suffix) {
      // A preceding meal request can be separated from a Hindi allergy declaration by a comma.
      const list = suffix[1].replace(/^(?:.*?(?:khana|chahiye|खाना|चाहिए)\s*,\s*)(?:mujhe\s+|मुझे\s+)?/u, '');
      addList(list, true);
      continue;
    }

    const exclusion = uRegex(
      `${UB_START}(no|without|avoid|bina|बिना|i don['’]t want|don['’]t add)\\s+(.+)$`
    ).exec(sentence);
    if (exclusion) addList(exclusion[2], /^(?:bina|बिना)$/u.test(exclusion[1]));

    const shortExclusion = uRegex(
      `${UB_START}(${allergenNames}|sesame|til|तिल)[ -]free${UB_END}`, 'gu'
    );
    for (const match of sentence.matchAll(shortExclusion)) addList(match[1], true);

    const namedExclusion = uRegex(
      `(?:^|,\\s*)(?:mujhe\\s+|मुझे\\s+)?([^,]+?)\\s+(?:are not safe for me|(?:bhi\\s+)?(?:nahi|nahin|nai|नहीं|नही)(?:\\s+(?:chahiye|kha sakta|kha sakti|चाहिए))?)${UB_END}`, 'gu'
    );
    for (const match of sentence.trim().matchAll(namedExclusion)) addList(match[1], /are not safe for me/u.test(match[0]));
    const shortAllergy = uRegex(`^\\s*(${allergenNames})\\s+allergy${UB_END}`).exec(sentence);
    if (shortAllergy) addList(shortAllergy[1], true);
  }
  return { allergens: [...allergens], unverified };
}

export function unsupportedAllergy(text: string): boolean {
  return allergyRestrictions(command(text)).unverified;
}

export function shoppingFromText(text: string, current: ShoppingConstraints): ShoppingConstraints {
  const value = command(text);
  const next = { ...current };
  const restriction = allergyRestrictions(value);
  if (restriction.allergens.length) next.allergens = [...new Set([...current.allergens ?? [], ...restriction.allergens])];
  if (restriction.unverified) next.unverified_allergy = true;

  // Dietary restrictions (English, Hinglish, Devanagari)
  const strippedNonVeg = value.replace(/\bnon[ -]?veg(?:etarian)?\b|नॉन[ -]?वेज/gu, '');
  const noNonVeg = uRegex(`(?:non[ -]?veg(?:etarian)?|नॉन[ -]?वेज)\\s+(?:nahi|nahin|nai|नहीं|नही)`).test(value) ||
    /\bi\s+(?:do\s+not|don['’]t)\s+eat\s+meat\b/u.test(value);
  const requestedDiet = uRegex(`${UB_START}(?:jain|जैन)${UB_END}`).test(value)
    ? 'jain'
    : (noNonVeg || uRegex(`${UB_START}(?:vegetarian|veg|shakahari|शाकाहारी|वेज)${UB_END}`).test(strippedNonVeg))
      ? 'veg'
      : eggetarianRequest.test(value) || eggsWithoutMeat.test(value)
        ? 'eggetarian'
        : undefined;
  if (requestedDiet && diets.indexOf(requestedDiet) < diets.indexOf(current.diet ?? 'nonveg')) {
    next.diet = requestedDiet;
    delete next.preferred_diet;
  } else if (!requestedDiet && wantsNonVeg(text)) {
    next.preferred_diet = 'nonveg';
  }
  if (isClearBudget(text)) {
    delete next.discovery_budget;
    delete next.max_dish_price;
    if (/\btotal budget\b/i.test(value)) delete next.total_limit;
  }

  // Budgets (English, Hinglish, Devanagari digits, bounded Hindi number phrases)
  const explicitBudget = uRegex(
    `^(?:(?:set |raise |increase |change )(?:my |the )?(?:(?:shopping|cart|total) )?budget to ` +
    `|(?:my |the )?(?:shopping|cart|total) budget (?:to |is )?` +
    `|(?:mera |मेरा )?(?:budget|बजट) (?:is |hai |है )?)${currencyPrefix}(${amountPattern})${currencySuffix}(?:\\s+(?:hai|kar do|kardo|karo|है|कर दो|करो))?$`
  ).exec(value);
  const totalEn = uRegex(
    UB_START + "(?:(?:do not|don['’]t) (?:spend more than|exceed|go over)|spend no more than|" +
    '(?:keep(?:ing)?|stay(?:ing)?|make sure|ensure)\\s+(?:the |my |our )?(?:whole |entire )?(?:order total|cart total|basket total|order|cart|basket|total|bill|budget)(?:\\s+(?:is|stays|remains))?\\s+(?:under|below|within|at most|less than|no more than|up to)|' +
    '(?:the |my |our )?(?:whole|entire) order must cost (?:under|below|at most)|' +
    'maximum (?:total )?(?:spend|budget|total) (?:is|of))\\s+' + rupees
  ).exec(value);
  const totalHi = uRegex(
    '(?:(?:total|कुल)\\s+' + rupees + '\\s+(?:ke andar rakhna|के अंदर रखना)|' +
    rupees + '\\s+(?:(?:se zyada|se jyada) kharch mat karna|से (?:ज़्यादा|ज्यादा) खर्च मत करना))' + UB_END
  ).exec(value);
  const totalAmount = totalEn?.[1] ?? totalHi?.[1] ?? totalHi?.[2];
  const itemPrice = uRegex(UB_START + 'each item should cost (?:less than|under|at most)\\s+' + rupees).exec(value);
  const priceEn = ambiguousPrice.test(value) ? null : uRegex(
    `${UB_START}(?:under|within|up to|at most|budget(?:\\s+of|\\s+is)?)\\s*${currencyPrefix}(${amountPattern})(?!(?:\\d|[.,]\\d|\\s*(?:minutes?|mins?|मिनट)))`
  ).exec(value);
  const priceHi = uRegex(
    `${currencyPrefix}(${amountPattern})${currencySuffix}\\s*(?:ke andar|se kam|se zyada nahi|se jyada nahi|tak(?:\\s+ka)?|each|per\\s+(?:dish|item)|har\\s+dish|के अंदर|से कम|से ज़्यादा नहीं|से ज्यादा नहीं|तक|प्रत्येक)(?!(?:\\d|[.,]\\d|\\s*(?:minutes?|mins?|मिनट)))`
  ).exec(value);
  const rawLimit = explicitBudget?.[1] ?? totalAmount ?? itemPrice?.[1] ?? priceEn?.[1] ?? priceHi?.[1];
  const parsedAmount = rawLimit ? parseAmountToken(rawLimit) : undefined;
  const limit = parsedAmount !== undefined ? budget.safeParse(parsedAmount) : undefined;
  if (limit?.success) {
    if (explicitBudget) {
      next.shopping_budget = limit.data;
      delete next.total_limit;
    }
    else if (totalAmount !== undefined) next.total_limit = Math.min(current.total_limit ?? limit.data, limit.data);
    else if (itemPrice || uRegex(`${UB_START}(?:each|per (?:dish|item)|har dish|प्रत्येक)${UB_END}`).test(value)) next.max_dish_price = limit.data;
    else if (uRegex(`${UB_START}(?:in total|whole cart|entire order|poora cart|poore order|कुल|add karo|jod do|जोड़ दो|order karo|ऑर्डर करो)${UB_END}`).test(value) || /^(?:order|buy|add|get me)\b/.test(value) ||
      (!/^(?:find|show|search|suggest|recommend|list)\b/.test(value) && uRegex(`${UB_START}(?:lunch|dinner|breakfast|meal|dessert)${UB_END}`).test(value))) {
      next.total_limit = Math.min(current.total_limit ?? limit.data, limit.data);
    }
    else next.discovery_budget = limit.data;
  }

  // Price direction parsing (above / min, below / max, range, around) without overwriting explicit total_limit.
  const rangeMatch = uRegex(`${UB_START}(?:between\\s+${rupees}\\s+and\\s+${rupees}|${rupees}\\s*(?:se|से|to|-)\\s*${rupees}\\s*(?:ke beech|के बीच))`).exec(value);
  const aroundMatch = uRegex(`${UB_START}(?:around|approx(?:imately)?|roughly)\\s+${rupees}|${rupees}\\s*(?:ke aas ?paas|के आसपास)`).exec(value);
  const minExclEn = !totalAmount && !uRegex(`${UB_START}(?:no|not|never|don['’]?t|do not)\\s+(?:spend\\s+)?(?:above|more than|greater than|over)`).test(value)
    ? uRegex(`${UB_START}(?:above|more than|greater than|over|higher than)\\s+${rupees}`).exec(value)
    : null;
  const minInclEn = !totalAmount ? uRegex(`${UB_START}(?:at least|minimum|min)\\s+${rupees}`).exec(value) : null;
  const minExclHi = !totalAmount ? uRegex(`${rupees}\\s*(?:se upar|se zyada|se jyada|से ऊपर|से ज़्यादा|से ज्यादा)(?!\\s*(?:nahi|नहीं))`).exec(value) : null;
  const minInclHi = !totalAmount ? uRegex(`${rupees}\\s*(?:ya zyada|ya upar|kam se kam|कम से कम)`).exec(value) : null;
  const maxExclEn = !totalAmount && !itemPrice ? uRegex(`${UB_START}(?:below|less than)\\s+${rupees}`).exec(value) : null;
  const maxExclHi = !totalAmount && !itemPrice ? uRegex(`${rupees}\\s*(?:ke neeche|ke niche|के नीचे)`).exec(value) : null;

  if (rangeMatch) {
    const low = parseAmountToken(rangeMatch[1] ?? rangeMatch[3]);
    const high = parseAmountToken(rangeMatch[2] ?? rangeMatch[4]);
    if (low !== undefined && high !== undefined && low <= high) {
      next.min_dish_price = low;
      next.min_price_exclusive = false;
      next.max_dish_price = high;
      next.max_price_exclusive = false;
      delete next.discovery_budget;
    }
  } else if (aroundMatch) {
    const target = parseAmountToken(aroundMatch[1] ?? aroundMatch[2]);
    if (target !== undefined && target > 0) {
      next.min_dish_price = Math.max(0, Math.round(target * 0.8));
      next.min_price_exclusive = false;
      next.max_dish_price = Math.round(target * 1.2);
      next.max_price_exclusive = false;
      delete next.discovery_budget;
    }
  } else if (minExclEn || minInclEn || minExclHi || minInclHi) {
    const rawMin = minExclEn?.[1] ?? minInclEn?.[1] ?? minExclHi?.[1] ?? minInclHi?.[1];
    const minVal = rawMin ? parseAmountToken(rawMin) : undefined;
    if (minVal !== undefined && budget.safeParse(minVal).success) {
      next.min_dish_price = minVal;
      next.min_price_exclusive = Boolean(minExclEn || minExclHi);
      // Supersede contradictory previous discovery max constraint (never clears explicit total_limit).
      if (next.discovery_budget !== undefined && (next.discovery_budget < minVal || (next.min_price_exclusive && next.discovery_budget === minVal))) {
        delete next.discovery_budget;
      }
      if (next.max_dish_price !== undefined && (next.max_dish_price < minVal || (next.min_price_exclusive && next.max_dish_price === minVal))) {
        delete next.max_dish_price;
        delete next.max_price_exclusive;
      }
    }
  } else if (maxExclEn || maxExclHi) {
    const rawMax = maxExclEn?.[1] ?? maxExclHi?.[1];
    const maxVal = rawMax ? parseAmountToken(rawMax) : undefined;
    if (maxVal !== undefined && budget.safeParse(maxVal).success) {
      next.max_dish_price = maxVal;
      next.max_price_exclusive = true;
      delete next.discovery_budget;
      if (next.min_dish_price !== undefined && next.min_dish_price >= maxVal) {
        delete next.min_dish_price;
        delete next.min_price_exclusive;
      }
    }
  }

  // Soft task-local ingredient exclusions (e.g. "without rice", "bina chawal") — never replaces allergens.
  const ingredientSynonyms = new Map<string, string>([
    ['chawal', 'rice'], ['चावल', 'rice'], ['bhat', 'rice'],
    ['roti', 'roti'], ['रोटी', 'roti'], ['chapati', 'roti'],
    ['cheese', 'cheese'], ['चीज़', 'cheese'], ['paneer', 'paneer'], ['पनीर', 'paneer'],
    ['chicken', 'chicken'], ['fish', 'fish'], ['mutton', 'mutton'], ['prawn', 'prawn'],
    ['potato', 'aloo'], ['aloo', 'aloo'], ['आलू', 'aloo'],
    ['oily', 'fry'], ['fried', 'fry'],
  ]);
  const ingMatch = uRegex(`${UB_START}(?:without|no|exclude|bina|बिना)\\s+(rice|chawal|चावल|bhat|roti|रोटी|chapati|cheese|चीज़|paneer|पनीर|chicken|fish|mutton|prawn|potato|aloo|आलू)${UB_END}`).exec(value);
  if (ingMatch) {
    const canonical = ingredientSynonyms.get(ingMatch[1]) ?? ingMatch[1];
    next.exclude_ingredients = [...new Set([...(current.exclude_ingredients ?? []), canonical])].slice(0, 10);
  }

  const eta = uRegex(`(?:${UB_START}(?:within|under|at most|in)\\s+(\\d{1,3})\\s*(?:minutes?|mins?|मिनट)|(\\d{1,3})\\s*(?:minutes?|mins?|मिनट)\\s*(?:me|mein|ke andar|में|के अंदर))`).exec(value);
  if (eta) next.max_eta_minutes = Number(eta[1] ?? eta[2]);

  if (uRegex(`${UB_START}(?:spicy|teekha|tikha|तीखा)${UB_END}`).test(value) &&
    !/\bcan(?:not|'t|’t) eat spicy\b/u.test(value) &&
    !uRegex(`(?:not|less|no|kam|कम|नहीं)\\s+(?:spicy|teekha|tikha|तीखा)`).test(value)) {
    next.min_spice = 3;
  }
  const cuisinePref = extractCuisinePreference(text);
  if (cuisinePref && !/^(?:ignore|forget|clear|reset)\b/i.test(value)) {
    next.cuisine = cuisinePref;
  }
  return next;
}

/** Detect recommendation/selection-advice questions about active suggestions. */
export function recommendationAdviceRequest(text: string): 'fastest' | 'best' | 'best_value' | 'cheapest' | undefined {
  const value = command(text).replace(/[?!।.]+$/u, '').trim();
  if (!value) return;
  if (uRegex(`(?:sabse jaldi|fastest|quickest|arrives? (?:fastest|soonest|sooner)|jaldi aa sake|जल्दी आ सके)`).test(value)) return 'fastest';
  if (uRegex(`(?:which|inme se|isme se|out of these|from these|between these|among these).*(?:value(?: for money)?|best deal|worth it|paisa vasool|पैसा वसूल)`).test(value)) {
    return 'best_value';
  }
  if (uRegex(`(?:which|inme se|isme se|out of these|from these|between these|among these).*(?:cheapest|lowest price|most affordable|sabse sasta|सबसे सस्ता)`).test(value)) {
    return 'cheapest';
  }
  if (uRegex(`(?:inme se|isme se|out of these|from these|between these|which of these|among these).*(?:recommend|pick|suggest|best|accha|achha|सुझाओ)|(?:what|which)(?: one)? (?:do you|would you|should i) (?:recommend|pick|choose|get)|kaunsa (?:best|accha|achha|lun|loon|lu)|कौन सा अच्छा है`).test(value)) {
    return 'best';
  }
}

/** Detect explicit 2-dish comparison requests ("confused between idli and dosa", "compare X and Y", "X vs Y"). */
export function comparisonTerms(text: string): [string, string] | undefined {
  const value = command(text).replace(/[?!।.]+$/u, '').trim();
  if (!value) return;
  const patterns = [
    /(?:confused between|compare|choose between|decide between)\s+(?:two dishes\s+)?([\p{L}][\p{L}\p{M} -]{1,30}?)\s+(?:and|vs\.?|or|with)\s+([\p{L}][\p{L}\p{M} -]{1,30}?)(?:[.,!?।]|\s+(?:help me decide|which|for)\b|$)/iu,
    /^([\p{L}][\p{L}\p{M} -]{1,30}?)\s+vs\.?\s+([\p{L}][\p{L}\p{M} -]{1,30}?)$/iu,
    /^([\p{L}][\p{L}\p{M} -]{1,30}?)\s+(?:ya|या)\s+([\p{L}][\p{L}\p{M} -]{1,30}?)\s+(?:mein|me|में)\s+(?:kaunsa|kya difference|difference|better|कौन सा)/iu,
  ];
  for (const re of patterns) {
    const m = re.exec(value);
    if (m) {
      const a = normalizeFoodTerm(m[1].trim());
      const b = normalizeFoodTerm(m[2].trim());
      if (a && b && a !== b) return [a, b];
    }
  }
}

/** Detect qualitative craving preferences (light/less oily, filling/heavy) mapped to verifiable catalogue terms. */
export function qualitativeCravingTerms(text: string): { kind: 'light' | 'filling'; terms: string[] } | undefined {
  const value = command(text).replace(/[?!।.]+$/u, '').trim();
  if (!value) return;
  if (uRegex(`(?:halka|light(?:er| food)?|zyada oily nahi|less oily|not (?:too )?oily|not (?:too )?heavy|nothing (?:too )?heavy|हल्का|कम तेल)`).test(value)) {
    return { kind: 'light', terms: ['idli', 'upma', 'dosa', 'khichdi', 'dal', 'salad', 'poha', 'soup'] };
  }
  if (uRegex(`(?:filling|heavy|pet bhar|haven['’]?t eaten|skipped lunch|skipped breakfast|subah se kuch nahi khaya)`).test(value)) {
    return { kind: 'filling', terms: ['biryani', 'thali', 'paratha', 'curry', 'paneer', 'chicken'] };
  }
}

/** Detect requests asking for options different from previously shown recommendations. */
export function differentFromPrevious(text: string): boolean {
  const value = command(text).replace(/[?!।.]+$/u, '').trim();
  return uRegex(`(?:something different|different from what you showed|other options|alag options?|kuch aur dikhao|kuch alag|dusra dikhao|doosra dikhao|not feeling .* anymore|कुछ और दिखाओ|कुछ अलग)`).test(value);
}

export interface ContextualIntent {
  kind: 'time' | 'weather' | 'both';
  explicitMeal?: MealPeriod;
  userWeather?: WeatherCondition;
}

const HISTORY_PHRASE_RE = /\b(?:based on|from) (?:my (?:(?:past|previous|recent) orders|order history)|what i usually order)\b/i;

/**
 * Conservatively detect time- and weather-aware recommendation requests in English,
 * Roman Hinglish, and Devanagari Hindi. Never overrides consent, cart mutations,
 * order tracking/cancellation, explicit history requests, or named dish lookups.
 */
export function contextualRequest(text: string): ContextualIntent | undefined {
  const value = command(text).replace(/[?।!]+$/u, '').trim();
  if (!value) return;
  if (HISTORY_PHRASE_RE.test(value)) return;
  if (mutationIntent(text) || wantsPreview(text)) return;
  if (orderRequest(text)) return;
  if (NEGATED_OR_CONDITIONAL_MUTATION.test(value)) return;
  // Never hijack explicit named dish requests or restaurant-scoped lookups.
  if (requestedDish(text)) return;
  if (uRegex(`${UB_START}(?:from|at)${UB_END}`).test(value)) return;
  // Reject ambiguous multiple prices.
  const times = uRegex(`${UB_START}\\d{1,3}\\s*(?:minutes?|mins?|मिनट)${UB_END}`, 'gu');
  const prices = value.replace(times, '').match(/\d+/g) ?? [];
  if (prices.length > 1 || prices.some(p => !budget.safeParse(Number(p)).success)) return;

  // Reject explicit cuisines so e.g. "Chinese dinner" stays on ordinary discovery.
  if (/\b(?:chinese|south indian|north indian|biryani|seafood|street food|desserts?|healthy)\b/i.test(value)) return;

  const isWeatherQuery = uRegex(
    `${UB_START}(?:weather|mausam|मौसम)${UB_END}`
  ).test(value);

  let userWeather: WeatherCondition | undefined;
  if (uRegex(`${UB_START}(?:rainy|rain|raining|monsoon|baarish|barish|barsaat|बारिश|बरसात)${UB_END}`).test(value)) {
    userWeather = 'RAINY';
  } else if (uRegex(`${UB_START}(?:hot (?:day|weather|outside|afternoon|today|summer)|this heat|heat|summer|sunny|garmi|गर्मी|धूप)${UB_END}`).test(value)) {
    userWeather = 'HOT';
  } else if (uRegex(`${UB_START}(?:cold|cool|chilly|winter|thand|thanda mausam|ठंड|सर्दी)${UB_END}`).test(value)) {
    userWeather = 'COOL';
  }

  let explicitMeal: MealPeriod | undefined;
  if (uRegex(`${UB_START}(?:breakfast|morning|subah|nashta|naashta|सुबह|नाश्ता|नाश्ते)${UB_END}`).test(value)) {
    explicitMeal = 'breakfast';
  } else if (uRegex(`${UB_START}(?:lunch|afternoon|noon|dopahar|दोपहर|लंच)${UB_END}`).test(value)) {
    explicitMeal = 'lunch';
  } else if (uRegex(`${UB_START}(?:evening snacks?|afternoon snacks?|snacks?|shaam|शाम|स्नैक|स्नैक्स)${UB_END}`).test(value)) {
    explicitMeal = 'afternoon_snack';
  } else if (uRegex(`${UB_START}(?:dinner|evening|tonight|night|raat|रात|डिनर)${UB_END}`).test(value) &&
    !uRegex(`${UB_START}(?:late[ -]?night|midnight|आधी रात|देर रात)${UB_END}`).test(value)) {
    explicitMeal = 'dinner';
  } else if (uRegex(`${UB_START}(?:late[ -]?night|midnight|आधी रात|देर रात)${UB_END}`).test(value)) {
    explicitMeal = 'late_night';
  }

  const isRightNow = uRegex(
    `(?:what should i eat (?:right )?now|eat right now|right now|abhi kya kha(?:un|oo|oon|yen)|अभी क्या खा(?:ऊं|ऊँ|एं))`
  ).test(value);

  const hasWeather = isWeatherQuery || userWeather !== undefined;
  const hasTime = explicitMeal !== undefined || isRightNow;
  if (!hasWeather && !hasTime) return;

  // Ensure the message is a recommendation/suggestion style request (avoid matching arbitrary statements).
  const isRecommendation = uRegex(
    `(?:what should i (?:eat|have)|suggest|recommend|ideas?|cravings?|something|anything|kuch|kya\\b|bata|batao|dikhao|chahiye|chaiye|खाऊं|खाऊँ|खाएं|सुझाओ|बताओ|बता|दिखाओ|चाहिए|क्या|options?|picks?|bites?|for |ke liye|के लिए|in this |mein |में |on a )`
  ).test(value) || /^(?:breakfast|lunch|dinner|snacks?|evening snacks?|afternoon snacks?|late[ -]?night cravings?)$/i.test(value);
  if (!isRecommendation) return;

  if (hasWeather && hasTime) return { kind: 'both', explicitMeal, userWeather };
  if (hasWeather) return { kind: 'weather', userWeather };
  if (isRightNow && !explicitMeal) return { kind: 'both' };
  return { kind: 'time', explicitMeal };
}

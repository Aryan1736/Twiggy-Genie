import type { MealPeriod, WeatherCondition } from '../../shared/context.ts';
import type { ShoppingConstraints } from '../../shared/genie.ts';
import { budget } from '../../shared/http.ts';
import { canonicalAllergen, isKnownAllergen } from '../domain/policy.ts';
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
    'badhao', 'sasta',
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
const rupees = currencyPrefix + '(' + amountPattern + ')(?![\\d.,]|\\s*(?:minutes?|mins?|मिनट)' + UB_END + ')' + currencySuffix;
const ambiguousPrice = uRegex('^keep (?:it )?(?:under|below|within|at most)\\s+' + rupees + '\\??$');

export function needsSpendingScope(text: string): boolean {
  return ambiguousPrice.test(command(text));
}

const courseRequest = new RegExp(
  '^(?:(?:i want|i would like|i[’\']d like|find(?: me)?|show me|suggest|recommend|get me) )?' +
  '(?:some |an? )?(?:jain |vegetarian |veg |eggetarian )?(desserts?|sweets|lunch|dinner|meals?)' +
  '(?:\\s+(?:(?:without|no|avoid)\\s+(?:any\\s+)?(?:' + allergenNames + ')' +
  '|(?:under|within|up to|at most)\\s*' + currencyPrefix + '\\d{1,10}(?: rupees)?))*\\??$',
  'u'
);

const hindiCourseRequest = uRegex(
  '^(?:(?:mujhe|mere liye|kuch|मुझे|मेरे लिए|कुछ)\\s+)*' +
  '(?:(?:sirf|सिर्फ|केवल)\\s+)?' +
  '(?:' + currencyPrefix + amountPattern + currencySuffix + '\\s*(?:ke andar|se kam|se zyada nahi|se jyada nahi|tak(?:\\s+ka)?|के अंदर|से कम|से ज़्यादा नहीं|से ज्यादा नहीं|तक)\\s+)?' +
  '(?:(?:jain|veg|vegetarian|eggetarian|shakahari|जैन|शाकाहारी|वेज)\\s+)?' +
  '(?:(?:kuch|कुछ)\\s+)?' +
  '(meetha|mitha|mithai|dessert|sweets?|khana|khane|lunch|dinner|meal|मीठा|मिठाई|खाना|खाने)' +
  '(?:\\s+(?:ko|ke liye|chahiye|chaiye|bata|batao|suggest karo|suggest|recommend karo|dikhao|चाहिए|बताओ|बता|सुझाओ|दिखाओ))*' +
  '(?:\\s*,?\\s*(?:(?:bina|बिना)\\s+(?:' + allergenNames + ')(?:\\s+(?:ke|के))?' +
  '|(?:mujhe\\s+|मुझे\\s+)?(?:' + allergenNames + ')(?:\\s*(?:,|aur|ya|and|or|और|या)\\s*(?:' + allergenNames + '))*\\s+(?:se\\s+allergy(?:\\s+hai)?|से\\s+एलर्जी(?:\\s+है)?)' +
  '|' + currencyPrefix + amountPattern + currencySuffix + '\\s*(?:ke andar|se kam|se zyada nahi|se jyada nahi|tak(?:\\s+ka)?|के अंदर|से कम|से ज़्यादा नहीं|से ज्यादा नहीं|तक)))*\\??$'
);

const broadRecommendation = new RegExp(
  '^(?:(?:find(?: me)?|show me|suggest|recommend) )?(?:some |an? )?(?:jain |vegetarian |veg )?' +
  '(?:something(?: nice| good| tasty| to eat)?|anything(?: nice| good| tasty)?|food|dish(?:es)?|(?:food |dish |meal )?(?:ideas|recommendations)|what should i eat)' +
  '(?: jain| vegetarian| veg)?' +
  '(?:\\s+(?:(?:without|no|avoid)\\s+(?:any\\s+)?(?:' + allergenNames + ')' +
  '|(?:under|within|up to|at most)\\s*(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d{1,10}(?: rupees)?' +
  '|(?:within|under|at most|in)\\s+\\d{1,3}\\s*(?:minutes?|mins?)))*$',
  'u'
);

const hindiBroadRecommendation = uRegex(
  '^(?:(?:mujhe|mere liye|मुझे|मेरे लिए)\\s+)?' +
  '(?:(?:sirf|सिर्फ|केवल)\\s+)?' +
  '(?:(?:jain|veg|vegetarian|shakahari|जैन|शाकाहारी|वेज)\\s+)?' +
  '(?:(?:lunch|dinner|नाश्ते|दोपहर|रात)\\s+(?:ke liye|के लिए)\\s+)?' +
  '(?:(?:jaldi\\s+delivery\\s+wala|fast\\s+delivery\\s+wala|जल्दी\\s+डिलीवरी\\s+वाला)\\s+)?' +
  '(?:kuch|कुछ)\\s+' +
  '(?:(?:jain|veg|vegetarian|shakahari|जैन|शाकाहारी|वेज|khane(?:\\s+ko)?|khana|achha|accha|spicy|teekha|tikha|jaldi\\s+delivery\\s+wala|fast\\s+delivery\\s+wala|meetha|mitha|sweet|जल्दी\\s+डिलीवरी\\s+वाला|तीखा|मीठा|अच्छा|खाना|खाने(?:\\s+को)?)\\s*)*' +
  '(?:(?:suggest|recommend)\\s*(?:karo|करो)?|bata|batao|dikhao|chahiye|chaiye|बता|बताओ|दिखाओ|चाहिए|सुझाओ)?$'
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
  | { kind: 'add'; name: string; count: number; suggested?: boolean }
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

export function mutationIntent(text: string): MutationIntent | undefined {
  const value = command(text);
  if (value.endsWith('?')) return;
  // Never execute negated, conditional, or combined-with-approval mutations in any language.
  if (NEGATED_OR_CONDITIONAL_MUTATION.test(value)) return;
  if (/^(?:clear|empty) (?:my |the )?cart$/.test(value)) return { kind: 'clear' };
  let match = /^cancel (?:(?:my |the |that |this |last )*order)(?: ([\da-f-]{36}))?$/.exec(value);
  if (match) return { kind: 'cancel', order: match[1] ?? '', latest: /\blast\b/.test(value) };
  match = /^(?:replace|swap) (.{1,100}?) (?:with|for) (.{1,100}?)(?:, keep everything else the same)?$/.exec(value);
  if (match) return { kind: 'replace', name: match[1], replacement: match[2] };
  match = /^remove (.{1,100})(?: from (?:my |the )?cart)?$/.exec(value);
  if (match) return { kind: 'set', name: match[1].replace(/ from (?:my |the )?cart$/, ''), count: 0 };
  match = new RegExp('^(?:make|set) (.{1,100}?) (?:to )?' + quantities + '$', 'u').exec(value);
  if (match) return { kind: 'set', name: /^(?:it|this|that|quantity)$/.test(match[1]) ? undefined : match[1], count: quantity(match[2]) };
  match = new RegExp('^actually,? just ' + quantities + '$', 'u').exec(value);
  if (match) return { kind: 'set', count: quantity(match[1]) };
  match = new RegExp('^add ' + quantities + ' of (?:those|these|that|this)$', 'u').exec(value);
  if (match) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
  match = /^i(?:['’]ll| will) take (?:that|this)(?: (.{1,100}))?$/.exec(value);
  if (match) return { kind: 'add', name: match[1] ?? '', count: 1, suggested: true };
  match = new RegExp('^add (?:' + quantities + ' )?(.{1,100}?)(?: to (?:my |the )?cart)?$', 'u').exec(value);
  if (match) return { kind: 'add', name: match[2], count: match[1] ? quantity(match[1]) : 1 };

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

  // Set absolute quantity (Hinglish & Devanagari): "quantity teen kar do", "X ki quantity 3 kar do"
  match = uRegex('^(?:quantity|क्वांटिटी|मात्रा)\\s+' + quantities + '\\s+(?:kar do|kardo|karo|कर दो|करो)$').exec(value);
  if (match) return { kind: 'set', name: undefined, count: quantity(match[1]) };
  match = uRegex('^(.{1,100}?)\\s+(?:ki\\s+(?:quantity|क्वांटिटी)|ko|को)\\s+' + quantities + '\\s+(?:kar do|kardo|karo|कर दो|करो)$').exec(value);
  if (match) {
    const target = match[1].trim();
    return { kind: 'set', name: isAmbiguousRef(target) ? undefined : target, count: quantity(match[2]) };
  }

  // Add incremental or referenced (Hinglish & Devanagari):
  // "ek add karo", "do aur add karo", "एक और जोड़ दो", "do D2114 add karo"
  match = uRegex('^' + quantities + '(?:\\s+(?:aur|और))?\\s+(?:add karo|add kar do|add kardo|jod do|jodo|जोड़ दो|जोड़ो|डाल दो)$').exec(value);
  if (match) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
  match = uRegex('^' + quantities + '\\s+(?:aur\\s+|और\\s+)?(.{1,100}?)\\s+(?:add karo|add kar do|add kardo|jod do|jodo|जोड़ दो|जोड़ो|डाल दो)$').exec(value);
  if (match) {
    const target = match[2].trim();
    if (isAmbiguousRef(target)) return { kind: 'add', name: '', count: quantity(match[1]), suggested: true };
    return { kind: 'add', name: target, count: quantity(match[1]) };
  }
  match = /^(.{1,100}?)\s+(?:add karo|add kar do|add kardo|jod do|jodo|जोड़ दो|जोड़ो|डाल दो)$/u.exec(value);
  if (match) {
    const target = match[1].trim();
    if (isAmbiguousRef(target)) return { kind: 'add', name: '', count: 1, suggested: true };
    return { kind: 'add', name: target, count: 1 };
  }
}

function cleanHindiDishRef(raw: string): string {
  return raw.trim().replace(/\s+(?:wala|wali|wale|वाला|वाली|वाले|dish|डिश|item)$/iu, '').trim();
}

export function wantsPreview(text: string): boolean {
  const value = command(text);
  return /^(?:checkout|check out|order this(?: cart)?|preview(?: my order| my cart)?|show (?:my|the) order preview|ready to (?:order|check out)|(?:order |bill |cart )?preview dikhao|bill dikhao|ऑर्डर प्रीव्यू दिखाओ|बिल दिखाओ)$/.test(value);
}

export function trackReference(text: string) {
  const value = command(text).replace(/\?$/, '').trim();
  const en = /^(?:track|status of|where is) (?:my |the |that )?(?:last )?order(?: ([\da-f-]{36}))?$/.exec(value);
  if (en) return en;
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
  const counted = new RegExp('^(?:order|buy|get me) ' + quantities + ' (.+)$', 'u').exec(value);
  const named = /^(?:i want|i would like|i['’]d like|order|buy|get me|find|show me|look up) (?:some |an? )?(.+)$/.exec(value);
  const portions = new RegExp('^(.+?) for ' + quantities + '$', 'u').exec(value);
  let candidate = (counted?.[2] ?? named?.[1] ?? portions?.[1])?.split(/[,;?!।]|\s+(?:for|from|under|within|without|in|no)\s+/)[0].trim();
  let hiQty: number | undefined;
  if (!candidate) {
    // Hinglish & Devanagari named dish: "mujhe dosa khana hai", "paneer wali dish batao", "मुझे डोसा खाना है"
    const hiNamed = uRegex(`^(?:mujhe|मुझे)\\s+(?:${quantities}\\s+)?(.{2,60}?)\\s+(?:khana hai|chahiye|chaiye|खाना है|चाहिए)$`).exec(value);
    const hiWali = uRegex(`^(.{2,60}?)\\s+(?:wali|wala|वाले|वाली|वाला)\\s+(?:dish|item|डिश)\\s*(?:batao|bata|dikhao|बताओ|बता|दिखाओ)?$`).exec(value);
    const hiPicked = hiNamed?.[2] ?? hiWali?.[1];
    if (hiNamed?.[1]) hiQty = quantity(hiNamed[1]);
    if (hiPicked) candidate = hiPicked.split(/[,;?!।]|\s+(?:bina|under|ke andar|se kam|tak|without|no|बिना|तक)\s+/)[0].trim();
  }
  if (!candidate || !/^[\p{L}][\p{L}\p{M}\p{N} ’'-]{2,99}$/u.test(candidate) ||
    /^(?:from|at|another|different|similar|more|something|anything|whatever|it|that|this|spicy|teekha|tikha|meetha|mitha|light|cheap|sasta|quick|jaldi|kuch|veg(?:etarian)?|jain|nonveg|shakahari|(?:gluten|dairy|peanut|egg)[ -]free)\b|\b(?:food|lunch|dinner|breakfast|meal|dessert|khana|khane|options?|ideas?|recommend|restaurants?|menus?|cuisines?|dishes)\b/i.test(candidate) ||
    /^(?:कुछ|तीखा|मीठा|जल्दी|शाकाहारी|जैन|खाना|खाने)$/u.test(candidate)) return;
  return { name: candidate, quantity: counted ? quantity(counted[1]) : portions ? quantity(portions[2]) : hiQty };
}

const allergyListSeparator = uRegex(`\\s*(?:,\\s*(?:(?:and|or|aur|ya|और|या)\\s+)?|${UB_START}(?:and|or|aur|ya|और|या)${UB_END})\\s*`);
const exclusionQualifier = uRegex(
  `${UB_START}(?:under|within|up to|at most|please|so|but not|and i|and my|aur main|ke andar|se kam|tak|chahiye|batao|in\\s+\\d|के अंदर|से कम|तक|चाहिए|बताओ)${UB_END}`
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
    const ingredients = parts.filter(part => !/^(?:spicy food|spicy dishes)$/u.test(part));
    if (!declaration && !ingredients.some(part => known(part) || unverifiedIngredient.test(part))) return;
    for (const part of ingredients) {
      const label = resolveAllergen(part);
      if (isKnownAllergen(label)) allergens.add(label);
      else unverified = true;
    }
  }

  for (const sentence of value.split(/[.!?;।]|(?:,\s*|\s+(?:and|but)\s+)(?=i (?:am|have|cannot|can['’]t)\b|i['’]m\b)/u)) {
    // Match an entire list after a declaration or exclusion cue before canonicalizing its members.
    const prefix = uRegex(
      `(?:^|,\\s*|\\bi(?: am|'m|’m)\\s+)(?:(?:very|really|highly|severely|extremely|seriously|deathly|mildly)\\s+)?` +
      `(?:allergic to|allerg(?:y|ens?)\\s*[:=]|allergy to)\\s+(.+)$`
    ).exec(sentence.trim()) ??
      /\bi (?:have (?:an? )?allerg(?:y|ies) to|can(?:not|'t|’t) eat)\s+(.+)$/u.exec(sentence);
    if (prefix) {
      addList(prefix[1], true);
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
  const noNonVeg = uRegex(`(?:non[ -]?veg(?:etarian)?|नॉन[ -]?वेज)\\s+(?:nahi|nahin|nai|नहीं|नही)`).test(value);
  const requestedDiet = uRegex(`${UB_START}(?:jain|जैन)${UB_END}`).test(value)
    ? 'jain'
    : (noNonVeg || uRegex(`${UB_START}(?:vegetarian|veg|shakahari|शाकाहारी|वेज)${UB_END}`).test(strippedNonVeg))
      ? 'veg'
      : eggetarianRequest.test(value) || eggsWithoutMeat.test(value)
        ? 'eggetarian'
        : undefined;
  if (requestedDiet && diets.indexOf(requestedDiet) < diets.indexOf(current.diet ?? 'nonveg')) next.diet = requestedDiet;

  // Budgets (English, Hinglish, Devanagari digits, bounded Hindi number phrases)
  const explicitBudget = uRegex(
    `^(?:(?:set |raise |increase |change )(?:my |the )?(?:(?:shopping|cart|total) )?budget to ` +
    `|(?:my |the )?(?:shopping|cart|total) budget (?:to |is )?` +
    `|(?:mera |मेरा )?(?:budget|बजट) (?:is |hai |है )?)${currencyPrefix}(${amountPattern})${currencySuffix}(?:\\s+(?:hai|kar do|kardo|karo|है|कर दो|करो))?$`
  ).exec(value);
  const totalEn = uRegex(
    UB_START + "(?:(?:do not|don['’]t) spend more than|spend no more than|" +
    '(?:keep (?:the )?(?:whole order|entire order|order total|cart total|order|total)|(?:the )?(?:whole|entire) order must cost) (?:under|below|at most)|' +
    'maximum total spend (?:is|of))\\s+' + rupees
  ).exec(value);
  const totalHi = uRegex(
    '(?:(?:total|कुल)\\s+' + rupees + '\\s+(?:ke andar rakhna|के अंदर रखना)|' +
    rupees + '\\s+(?:(?:se zyada|se jyada) kharch mat karna|से (?:ज़्यादा|ज्यादा) खर्च मत करना))' + UB_END
  ).exec(value);
  const totalAmount = totalEn?.[1] ?? totalHi?.[1] ?? totalHi?.[2];
  const itemPrice = uRegex(UB_START + 'each item should cost (?:less than|under|at most)\\s+' + rupees).exec(value);
  const priceEn = ambiguousPrice.test(value) ? null : uRegex(
    `${UB_START}(?:under|within|up to|at most)\\s*${currencyPrefix}(${amountPattern})(?![\\d.,]|\\s*(?:minutes?|mins?|मिनट))`
  ).exec(value);
  const priceHi = uRegex(
    `${currencyPrefix}(${amountPattern})${currencySuffix}\\s*(?:ke andar|se kam|se zyada nahi|se jyada nahi|tak(?:\\s+ka)?|each|per\\s+(?:dish|item)|har\\s+dish|के अंदर|से कम|से ज़्यादा नहीं|से ज्यादा नहीं|तक|प्रत्येक)(?![\\d.,]|\\s*(?:minutes?|mins?|मिनट))`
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

  const eta = uRegex(`(?:${UB_START}(?:within|under|at most|in)\\s+(\\d{1,3})\\s*(?:minutes?|mins?|मिनट)|(\\d{1,3})\\s*(?:minutes?|mins?|मिनट)\\s*(?:me|mein|ke andar|में|के अंदर))`).exec(value);
  if (eta) next.max_eta_minutes = Number(eta[1] ?? eta[2]);

  if (uRegex(`${UB_START}(?:spicy|teekha|tikha|तीखा)${UB_END}`).test(value) &&
    !/\bcan(?:not|'t|’t) eat spicy\b/u.test(value) &&
    !uRegex(`(?:not|less|no|kam|कम|नहीं)\\s+(?:spicy|teekha|tikha|तीखा)`).test(value)) {
    next.min_spice = 3;
  }
  return next;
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
  } else if (uRegex(`${UB_START}(?:hot|heat|summer|sunny|garmi|गर्मी|धूप)${UB_END}`).test(value)) {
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

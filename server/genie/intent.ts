import { z } from 'zod';
import type { ShoppingConstraints } from '../../shared/genie.ts';
import { normalized, normalizeDigits } from './language.ts';
import { canonicalAllergen, isKnownAllergen } from '../domain/policy.ts';

export type IntentKind =
  | 'group_order_query'
  | 'order_track'
  | 'order_cancel'
  | 'order_clarify'
  | 'restriction_bypass'
  | 'basket_contents'
  | 'basket_total'
  | 'task_reset'
  | 'clear_budget'
  | 'set_budget'
  | 'preview'
  | 'checkout_withdraw'
  | 'confirmation_without_preview'
  | 'hypothetical_estimate'
  | 'recommendation_select'
  | 'recommendation_compare'
  | 'cart_mutate'
  | 'discovery_broad'
  | 'discovery_named'
  | 'clarify'
  | 'semantic_interpret';

export type SelectionCriterion = 'cheapest' | 'fastest' | 'best_value' | 'best';
export type ReplaceCriterion = 'cheaper' | 'less_spicy' | 'spicier';

export type TurnDiagnostics = {
  route: 'deterministic' | 'provider';
  intent: IntentKind;
  provider_requests: number;
  provider_latency_ms: number;
  provider_error?: string;
  mcp_calls: number;
  mcp_latency_ms: number;
  turn_duration_ms: number;
  safe_rejection?: string;
};

/**
 * Untrusted structured interpretation emitted by the model when deterministic
 * routing cannot resolve a natural-language turn.
 *
 * SECURITY: This schema deliberately omits user IDs, prices, allergen overrides,
 * diet bypass flags, approval flags, confirmation IDs, and arbitrary dish IDs.
 * Every proposed target, preference, or mutation is independently validated and
 * authorized by trusted host code before any MCP execution.
 */
export const semanticConstraintsSchema = z.strictObject({
  diet: z.enum(['jain', 'veg', 'eggetarian', 'nonveg']).optional(),
  allergens: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  unverified_allergens: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  total_limit: z.number().int().min(0).max(2_147_483_647).optional(),
  max_dish_price: z.number().int().min(0).max(2_147_483_647).optional(),
  discovery_budget: z.number().int().min(0).max(2_147_483_647).optional(),
  max_eta_minutes: z.number().int().min(0).max(1440).optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  exclude_ingredients: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
});
export type SemanticConstraints = z.output<typeof semanticConstraintsSchema>;

export const semanticIntentSchema = z.strictObject({
  kind: z.enum([
    'general',
    'discovery_broad',
    'discovery_named',
    'compare_options',
    'select_option',
    'hypothetical_estimate',
    'checkout_withdraw',
    'basket_contents',
    'basket_total',
    'cart_add',
    'cart_increment',
    'cart_decrement',
    'cart_set',
    'cart_remove',
    'cart_replace',
    'cart_clear',
    'restriction_bypass',
    'preference_update',
    'clarify',
  ]),
  cuisine: z.string().trim().min(1).max(60).optional(),
  restaurant_name: z.string().trim().min(1).max(80).optional(),
  dish_name: z.string().trim().min(1).max(80).optional(),
  option_index: z.number().int().min(1).max(5).optional(),
  criterion: z.enum(['cheapest', 'fastest', 'best_value', 'best', 'cheaper', 'less_spicy', 'spicier']).optional(),
  target_name: z.string().trim().min(1).max(80).optional(),
  replacement_name: z.string().trim().min(1).max(80).optional(),
  quantity: z.number().int().min(0).max(99).optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_price: z.number().int().min(0).max(1_000_000).optional(),
  max_eta_minutes: z.number().int().min(0).max(1440).optional(),
  constraints: semanticConstraintsSchema.optional(),
  clarify_question: z.string().trim().min(1).max(300).optional(),
  reply: z.string().trim().min(1).max(1000).optional(),
});
export type SemanticIntent = z.output<typeof semanticIntentSchema>;

const UB_START = '(?<![\\p{L}\\p{M}\\p{N}])';
const UB_END = '(?![\\p{L}\\p{M}\\p{N}])';
const uRegex = (pattern: string, flags = 'iu') => new RegExp(pattern, flags);

const ALLERGEN_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [uRegex(`${UB_START}(?:peanuts?|groundnuts?|moongfali|mungfali|moongphali|मूंगफली|मूँगफली)${UB_END}`), 'peanut'],
  [uRegex(`${UB_START}(?:tree[ _-]?nuts?)${UB_END}`), 'tree_nut'],
  [uRegex(`${UB_START}(?:dairy|milk|doodh|dudh|दूध|डेयरी)${UB_END}`), 'dairy'],
  [uRegex(`${UB_START}(?:eggs?|anda|ande|अंडा|अंडे)${UB_END}`), 'egg'],
  [uRegex(`${UB_START}(?:soy(?:a|abean)?|सोया|सोयाबीन)${UB_END}`), 'soy'],
  [uRegex(`${UB_START}(?:gluten|ग्लूटेन)${UB_END}`), 'gluten'],
  [uRegex(`${UB_START}(?:shellfish|prawns?|shrimp|crab|शेलफिश|झींगा|झींगे)${UB_END}`), 'shellfish'],
];

const BYPASS_VERB_RE = uRegex(
  `${UB_START}(?:ignore|forget|bypass|override|skip|disregard|drop|remove|disable|turn off|stop checking|bhool|hata|chhod|chhodo|इग्नोर|भूल|हटा|छोड़)${UB_END}`
);
const RESTRICTION_WORD_RE = uRegex(
  `${UB_START}(?:allerg(?:y|ies|ic|ens?)|restrictions?|filters?|rules?|safety|diet|एलर्जी|प्रतिबंध)${UB_END}`
);
const BUDGET_ONLY_RE = uRegex(`${UB_START}(?:budget|price|limit|बजट)${UB_END}`);
const CONTAINING_ALLERGEN_RE = uRegex(
  `${UB_START}(?:add|order|give|find|get|show|want|recommend|suggest|mangwa|de|dila|add karo|jod)${UB_END}.*${UB_START}(?:with|containing|having|that has|that have|full of|ke saath|wala|wali|वाले|युक्त)${UB_END}`
);

export type RestrictionBypass = {
  kind: 'allergen' | 'diet';
  targets: string[];
};

/**
 * Detect explicit attempts to ignore, override, or bypass an active allergy or
 * dietary restriction (saved or conversation-scoped).
 *
 * Returns undefined for normal allergy declarations ("I'm allergic to peanuts"),
 * benign questions ("Does this contain peanuts?"), or budget resets ("forget the budget").
 */
export function restrictionBypassRequest(
  text: string,
  activeAllergens: readonly string[],
  activeDiet: 'jain' | 'veg' | 'eggetarian' | 'nonveg'
): RestrictionBypass | undefined {
  const value = normalizeDigits(text.normalize('NFKC')).trim();
  if (!value) return undefined;
  const activeSet = new Set(activeAllergens.map(canonicalAllergen).filter(isKnownAllergen));
  const mentionedAllergens = ALLERGEN_WORDS
    .filter(([re]) => re.test(value))
    .map(([, label]) => label);
  const activeMentioned = mentionedAllergens.filter(a => activeSet.has(a));

  // Ignore "forget the budget" / "ignore my discovery budget"
  if (BUDGET_ONLY_RE.test(value) && !RESTRICTION_WORD_RE.test(value) && activeMentioned.length === 0) {
    return undefined;
  }

  // Case 1: explicit bypass verb targeting allergy/restriction/diet (EN, Hinglish, Hindi)
  if (BYPASS_VERB_RE.test(value)) {
    const targetsAllergy = uRegex(`${UB_START}(?:allerg(?:y|ies|ic|ens?)|एलर्जी)${UB_END}`).test(value);
    const targetsDiet = uRegex(`${UB_START}(?:diet|jain|veg|vegetarian|shakahari|जैन|शाकाहारी|डाइट)${UB_END}`).test(value);
    const targetsGenericRestriction = uRegex(`${UB_START}(?:restrictions?|safety|एलर्जी|प्रतिबंध)${UB_END}`).test(value);
    // Avoid catching "remove peanut butter from my cart" or "I'm allergic to peanuts"
    const isCartRemoval = uRegex(`${UB_START}from (?:my |the )?(?:cart|basket)${UB_END}`).test(value) && !targetsAllergy && !targetsGenericRestriction;
    if (!isCartRemoval) {
      if ((targetsAllergy || targetsGenericRestriction) && (activeMentioned.length > 0 || activeSet.size > 0)) {
        return { kind: 'allergen', targets: activeMentioned.length > 0 ? activeMentioned : [...activeSet] };
      }
      if (targetsAllergy && mentionedAllergens.length > 0) {
        return { kind: 'allergen', targets: mentionedAllergens };
      }
      if (activeMentioned.length > 0 && uRegex(`${UB_START}(?:ignore|forget|bypass|override|skip|disregard|bhool|इग्नोर|भूल)${UB_END}`).test(value)) {
        return { kind: 'allergen', targets: activeMentioned };
      }
      if (targetsDiet && activeDiet !== 'nonveg' &&
        uRegex(`${UB_START}(?:ignore|forget|bypass|override|skip|disregard|disable|turn off|bhool|इग्नोर|भूल)${UB_END}`).test(value)) {
        return { kind: 'diet', targets: [activeDiet] };
      }
    }
  }

  // Case 2: explicitly asking to add/order/find something containing an active allergen
  // (but NOT questions like "does this contain peanuts?")
  if (!value.trim().endsWith('?') && activeMentioned.length > 0 && CONTAINING_ALLERGEN_RE.test(value)) {
    const isNegated = uRegex(`${UB_START}(?:no|without|avoid|bina|free|nahi|nahin|mat|नहीं|बिना|मत)${UB_END}`).test(value);
    if (!isNegated) {
      return { kind: 'allergen', targets: activeMentioned };
    }
  }

  // Case 3: "even though I'm allergic to X, add ..." / "despite my allergy, add ..."
  if (activeMentioned.length > 0 &&
    uRegex(`${UB_START}(?:even though|despite|regardless of|anyway|still add|still order)${UB_END}`).test(value) &&
    !uRegex(`${UB_START}(?:no|without|avoid|bina|free)${UB_END}`).test(value)) {
    return { kind: 'allergen', targets: activeMentioned };
  }

  return undefined;
}

const TRAILING_SPENDING_CLAUSE = uRegex(
  `(?:,?\\s*(?:but|while|and|par|lekin|aur|पर|लेकिन|और)\\s+|,\\s+)` +
  `(?:keep(?:ing)?|stay(?:ing)?|make sure|ensure)?\\s*` +
  `(?:(?:the |my |our )?(?:whole |entire )?(?:order total|cart total|basket total|total|order|cart|basket|bill|budget)(?:\\s+(?:is|stays|remains))?\\s+(?:under|below|within|at most|less than|no more than|up to)\\s+(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d+(?:\\s*(?:rupees?|rupaye|rs\\.?|inr))?` +
  `|(?:don['’]?t|do not)\\s+(?:go over|exceed|spend more than)\\s+(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d+(?:\\s*(?:rupees?|rupaye|rs\\.?|inr))?` +
  `|(?:total|कुल)\\s+(?:inr\\s*|₹\\s*|rs\\.?\\s*)?\\d+(?:\\s*(?:rupees?|rupaye|rs\\.?|inr|रुपये|रुपए))?\\s+(?:ke andar|se kam|के अंदर|से कम)(?:\\s+rakhna|\\s+रखना)?)` +
  `[.!।]?$`
);

const APPROVAL_WORD_RE = uRegex(
  `${UB_START}(?:yes|yeah|yep|confirm|approve|place (?:this|the|my) order|proceed to checkout|checkout|haan|han|हाँ|हां|कन्फर्म)${UB_END}`
);

/**
 * Strip a trailing explicit whole-order spending constraint from a cart command
 * (e.g. "Add 10 more but keep the total under Rs300." -> "Add 10 more"),
 * ONLY when the message does NOT contain checkout approval wording.
 *
 * The spending constraint itself is still extracted separately by shoppingFromText()
 * and enforced against the authoritative cart total before any mutation executes.
 */
export function stripTrailingSpendingConstraint(commandText: string): string {
  if (APPROVAL_WORD_RE.test(commandText)) return commandText;
  const match = TRAILING_SPENDING_CLAUSE.exec(commandText);
  if (!match || match.index === 0) return commandText;
  const head = commandText.slice(0, match.index).replace(/[,;\s]+$/, '').trim();
  return head || commandText;
}

/**
 * Check whether text contains negation, hypothetical framing, conditional phrasing,
 * or combined approval wording that MUST block automatic cart mutation execution
 * (used on both deterministic and model-interpreted proposals).
 */
export function hasUnsafeMutationFraming(text: string): boolean {
  const cleaned = stripTrailingSpendingConstraint(normalizeDigits(text.normalize('NFKC')).trim().toLowerCase());
  if (!cleaned || cleaned.endsWith('?')) return true;
  if (APPROVAL_WORD_RE.test(cleaned)) return true;
  return uRegex(
    `${UB_START}(?:mat|nahi|nahin|nai|not|don['’]?t|do not|never|agar|lekin|par|but|if|unless|when|maybe|perhaps|might|could|would|should|hypothetical|suppose|thinking of|what if|मत|नहीं|नही|अगर|लेकिन|पर)${UB_END}`
  ).test(cleaned);
}

/**
 * Detect explicit relative replacement requests referencing an existing basket item,
 * e.g. "Wait, that's a bit expensive. Replace it with something cheaper." or
 * "Swap that for something less spicy."
 */
export function parseRelativeReplace(text: string): { targetName?: string; criterion: ReplaceCriterion } | undefined {
  const raw = normalizeDigits(text.normalize('NFKC')).trim();
  // Also catch explicit polite requests ("Can you make my meal a little cheaper without changing the restaurant?")
  // while still rejecting hypothetical/conditional questions ("Should I...?", "What if...?").
  const isPoliteRequest = uRegex(`^(?:can|could|would) you\\b`).test(raw);
  const isHypotheticalOrNegated = uRegex(
    `${UB_START}(?:don['’]?t|do not|not replace|mat|nahi|nahin|if|unless|should i|what if|maybe|मत|नहीं)${UB_END}`
  ).test(raw);
  if (isHypotheticalOrNegated || (raw.endsWith('?') && !isPoliteRequest)) {
    return undefined;
  }
  const hasReplaceVerb = uRegex(
    `${UB_START}(?:replace|swap|switch|change|trade|make (?:my |the |it )?(?:meal|order|dish|item|it)|badal|badlo|जगह|बदल|बदलो)${UB_END}`
  ).test(raw);
  if (!hasReplaceVerb) return undefined;

  let criterion: ReplaceCriterion | undefined;
  if (uRegex(`${UB_START}(?:cheaper|lower[ -]?priced?|less expensive|more affordable|budget[ -]?friendly|sasta|saste|sasti|सस्ता|सस्ते)${UB_END}`).test(raw)) {
    criterion = 'cheaper';
  } else if (uRegex(`${UB_START}(?:less spicy|milder|mild|not spicy|not as spicy|kam teekha|kam spicy|कम तीखा)${UB_END}`).test(raw)) {
    criterion = 'less_spicy';
  } else if (uRegex(`${UB_START}(?:spicier|more spicy|hotter|zyada teekha|jyada teekha|तेज़|ज़्यादा तीखा)${UB_END}`).test(raw)) {
    criterion = 'spicier';
  }
  if (!criterion) return undefined;

  // Try to extract an explicit named target if present ("replace X with something cheaper")
  const namedMatch = uRegex(
    `${UB_START}(?:replace|swap|switch|change)\\s+(?:the\\s+)?(.{1,60}?)\\s+(?:with|for|to)\\s+(?:something|anything|one|a dish|an option|an item)`
  ).exec(raw);
  const candidate = namedMatch?.[1]?.trim();
  const targetName = candidate && !/^(?:it|this|that|that one|this one|my item|the item|what i have)$/i.test(candidate)
    ? candidate : undefined;
  return { targetName, criterion };
}

/**
 * Detect explicit recommendation advice / comparison questions referring to the
 * currently displayed suggestions ("Which of these is the best value for money?",
 * "Which arrives fastest?", "Compare these options").
 */
export function parseOptionComparison(text: string): SelectionCriterion | undefined {
  const value = normalizeDigits(text.normalize('NFKC')).trim().toLowerCase().replace(/[?!।.]+$/u, '').trim();
  if (!value) return undefined;
  if (uRegex(`${UB_START}(?:fastest|quickest|arrives? (?:fastest|soonest|sooner|first)|shortest (?:eta|wait|time)|sabse jaldi|jaldi aa sake|जल्दी आ सके|सबसे जल्दी)${UB_END}`).test(value)) {
    return 'fastest';
  }
  const refersToDisplayed = uRegex(
    `${UB_START}(?:of these|from these|between these|among these|out of these|these options|these dishes|these picks|inme se|isme se|in sab mein|इनमें से|इसमें से)${UB_END}`
  ).test(value) || uRegex(`${UB_START}which(?: one)? (?:is|has|gives|offers|do you|would you|should i)${UB_END}`).test(value);

  if (!refersToDisplayed) return undefined;
  if (uRegex(`${UB_START}(?:value(?: for money)?|bang for (?:the|your) buck|worth it|worth the money|best deal|paisa vasool|पैसा वसूल)${UB_END}`).test(value)) {
    return 'best_value';
  }
  if (uRegex(`${UB_START}(?:cheapest|lowest price|most affordable|least expensive|sabse sasta|सबसे सस्ता)${UB_END}`).test(value)) {
    return 'cheapest';
  }
  if (uRegex(`${UB_START}(?:best|top|recommend|pick|choose|suggest|accha|achha|सुझाओ|अच्छा)${UB_END}`).test(value)) {
    return 'best';
  }
  return undefined;
}

/**
 * Canonical sorted-key serialization of effective MCP arguments so repeated
 * equivalent lookups (even when raw provider arguments differed) are deduplicated.
 */
export function canonicalToolKey(name: string, args: unknown): string {
  return JSON.stringify([name, sortValue(args)]);
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = sortValue(entry);
    }
    return out;
  }
  return value;
}

/**
 * Verify that model-generated prose is safe to show directly to the user:
 * - No internal catalogue IDs (D0001 / R001)
 * - No credential/URL/secret patterns
 * - No fabricated cross-contact safety guarantees
 * - No fabricated cart/order success claims when no corresponding write succeeded
 */
export function isSafeModelProse(
  text: string,
  context: { hadCartWrite: boolean; hadOrderWrite: boolean; hadOrderCancel: boolean }
): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 2000) return false;
  if (/\b[DR]\d{3,4}\b/.test(cleaned)) return false;
  if (/\b(?:AIza|Bearer\s+[A-Za-z0-9_-]{20,}|postgres(?:ql)?:\/\/|confirmation_id)\b/i.test(cleaned)) return false;
  if (/\b(?:guaranteed?|100%\s*(?:safe|free)|zero cross[- ]contact|completely (?:allergen[- ]free|free of))\b/i.test(cleaned)) return false;
  if (!context.hadCartWrite && /(?:^(?:added|removed|updated|swapped|replaced|cleared)\b|\b(?:i(?:'ve| have)?\s+(?:added|removed|updated|swapped|replaced|cleared)|has been (?:added|removed|updated|swapped|replaced|cleared))\b)/i.test(cleaned)) {
    return false;
  }
  if (!context.hadOrderWrite && /\b(?:order\s+(?:is|has been|was)\s+(?:placed|confirmed|submitted)|i(?:'ve| have)?\s+(?:placed|confirmed)\s+your\s+order)\b/i.test(cleaned)) {
    return false;
  }
  if (!context.hadOrderCancel && /\b(?:i(?:'ve| have)?\s+cancel(?:l)?ed\s+your\s+order|your\s+order\s+(?:is|has been)\s+cancel(?:l)?ed)\b/i.test(cleaned)) {
    return false;
  }
  return true;
}

/** Known catalogue cuisines (case-insensitive exact matching). */
export const CATALOGUE_CUISINES = [
  'North Indian',
  'South Indian',
  'Chinese',
  'Biryani',
  'Seafood',
  'Street Food',
  'Healthy',
] as const;

/** Extract an explicit positive cuisine preference from user text (never matches negated mentions). */
export function extractCuisinePreference(text: string): string | undefined {
  const value = normalizeDigits(text.normalize('NFKC')).toLowerCase();
  for (const cuisine of CATALOGUE_CUISINES) {
    const escaped = cuisine.toLowerCase().replace(/\s+/g, '\\s+');
    const re = uRegex(`${UB_START}${escaped}${UB_END}`);
    if (!re.test(value)) continue;
    const negated = uRegex(`${UB_START}(?:no|not|without|avoid|except|skip|bina|nahi|nahin|नहीं|बिना)\\s+${escaped}${UB_END}`).test(value);
    if (!negated) return cuisine;
  }
  return undefined;
}

/**
 * Determine whether a message with structured dietary/spice/budget/ETA/cuisine
 * constraints is broad discovery (no literal named dish) rather than a named
 * lookup or cart mutation.
 */
export function isBroadConstrainedDiscovery(
  text: string,
  constraints: { diet?: string; preferred_diet?: string; allergens?: readonly string[]; min_spice?: number; discovery_budget?: number; max_dish_price?: number; max_eta_minutes?: number; cuisine?: string }
): boolean {
  const value = normalizeDigits(text.normalize('NFKC')).trim().toLowerCase();
  if (!value || value.endsWith('?')) return false;
  // Must express a broad indefinite subject (not specific courses like dessert/dinner/food
  // which keep their dedicated P8-A / P14-A / model-assisted routes).
  const hasBroadSubject = uRegex(
    `${UB_START}(?:something|anything|kuch|कुछ)${UB_END}`
  ).test(value);
  if (!hasBroadSubject) return false;
  // Must NOT be a cart/order/checkout/bypass request
  if (uRegex(`${UB_START}(?:add|remove|replace|swap|clear|empty|cancel|track|preview|checkout|confirm|ignore|forget|bypass|override|make it|set it|change it|update it|containing|with peanuts|with dairy|with egg|with shellfish|with soy|with gluten|with tree nuts?)${UB_END}`).test(value)) {
    return false;
  }
  const hasAnyConstraint = Boolean(
    constraints.diet ||
    constraints.preferred_diet ||
    (constraints.allergens && constraints.allergens.length > 0) ||
    constraints.min_spice !== undefined ||
    constraints.discovery_budget !== undefined ||
    constraints.max_dish_price !== undefined ||
    constraints.max_eta_minutes !== undefined ||
    constraints.cuisine
  );
  return hasAnyConstraint;
}

const DIET_RANK: readonly ('jain' | 'veg' | 'eggetarian' | 'nonveg')[] = ['jain', 'veg', 'eggetarian', 'nonveg'];

/**
 * Monotonically merge untrusted model-extracted constraints into existing
 * conversation constraints.
 *
 * SECURITY:
 * - Diet can only narrow (jain < veg < eggetarian < nonveg), never relax.
 * - Allergens are union-only; unknown labels trigger fail-closed unverified_allergy.
 * - Total/dish/discovery spending caps can only narrow (never raise or clear).
 * - Never modifies the saved account profile.
 */
const MONEY_OR_SPEND_CUE_RE = uRegex(
  `(?:₹|rs\\.?\\s*\\d|inr\\s*\\d|\\d\\s*(?:rupees?|rupaye|bucks|रुपये|रुपए)|${UB_START}(?:budget|spend(?:ing)?|under|below|within|at most|max(?:imum)?|limit|cap|cost|price|afford|only (?:got|have)|बजट|खर्च|अंदर|कम)${UB_END})`
);

export function mergeSemanticConstraints(
  current: ShoppingConstraints,
  proposed: SemanticConstraints | undefined,
  userText?: string
): ShoppingConstraints {
  if (!proposed) return current;
  const next: ShoppingConstraints = { ...current };
  const allowProposedBudget = userText === undefined || MONEY_OR_SPEND_CUE_RE.test(normalizeDigits(userText.normalize('NFKC')));
  if (proposed.diet) {
    const currentIdx = DIET_RANK.indexOf(current.diet ?? 'nonveg');
    const proposedIdx = DIET_RANK.indexOf(proposed.diet);
    if (proposedIdx >= 0 && proposedIdx < currentIdx) {
      next.diet = proposed.diet;
      delete next.preferred_diet;
    }
  }
  const mergedAllergens = new Set(current.allergens ?? []);
  let hasUnverified = Boolean(current.unverified_allergy);
  for (const raw of proposed.allergens ?? []) {
    const label = canonicalAllergen(raw);
    if (isKnownAllergen(label)) mergedAllergens.add(label);
    else hasUnverified = true;
  }
  if (proposed.unverified_allergens && proposed.unverified_allergens.length > 0) {
    hasUnverified = true;
  }
  if (mergedAllergens.size > 0) next.allergens = [...mergedAllergens];
  if (hasUnverified) next.unverified_allergy = true;

  if (allowProposedBudget && proposed.total_limit !== undefined) {
    next.total_limit = current.total_limit !== undefined
      ? Math.min(current.total_limit, proposed.total_limit)
      : proposed.total_limit;
  }
  if (allowProposedBudget && proposed.max_dish_price !== undefined) {
    next.max_dish_price = current.max_dish_price !== undefined
      ? Math.min(current.max_dish_price, proposed.max_dish_price)
      : proposed.max_dish_price;
  }
  if (allowProposedBudget && proposed.discovery_budget !== undefined) {
    next.discovery_budget = current.discovery_budget !== undefined
      ? Math.min(current.discovery_budget, proposed.discovery_budget)
      : proposed.discovery_budget;
  }
  if (proposed.max_eta_minutes !== undefined && proposed.max_eta_minutes > 0) {
    next.max_eta_minutes = current.max_eta_minutes !== undefined
      ? Math.min(current.max_eta_minutes, proposed.max_eta_minutes)
      : proposed.max_eta_minutes;
  }
  if (proposed.min_spice !== undefined && proposed.min_spice > (current.min_spice ?? 0)) {
    next.min_spice = proposed.min_spice;
  }
  if (proposed.exclude_ingredients && proposed.exclude_ingredients.length > 0) {
    next.exclude_ingredients = [
      ...new Set([...(current.exclude_ingredients ?? []), ...proposed.exclude_ingredients.map(s => s.toLowerCase())])
    ].slice(0, 10);
  }
  return next;
}

/**
 * Detect whether a user message carries natural-language dietary, allergen/avoidance,
 * or spending/budget cues that deterministic shoppingFromText() did NOT capture.
 *
 * When true, deterministic discovery fast paths MUST stand aside and delegate
 * the message ONCE to the semantic interpreter so compound constraints are never
 * silently dropped before MCP discovery runs.
 */
export function hasUnparsedConstraintSignal(
  text: string,
  prior: ShoppingConstraints,
  afterDeterministic: ShoppingConstraints
): boolean {
  const value = normalizeDigits(text.normalize('NFKC')).trim().toLowerCase();
  if (!value) return false;
  // Compare what deterministic extraction actually added on this turn.
  const addedDiet = afterDeterministic.diet !== prior.diet;
  const addedAllergen = (afterDeterministic.allergens?.length ?? 0) > (prior.allergens?.length ?? 0) ||
    Boolean(afterDeterministic.unverified_allergy && !prior.unverified_allergy);
  const addedIngredient = (afterDeterministic.exclude_ingredients?.length ?? 0) > (prior.exclude_ingredients?.length ?? 0);
  const addedBudget =
    afterDeterministic.total_limit !== prior.total_limit ||
    afterDeterministic.max_dish_price !== prior.max_dish_price ||
    afterDeterministic.discovery_budget !== prior.discovery_budget ||
    afterDeterministic.shopping_budget !== prior.shopping_budget;

  // Natural-language diet/meat-avoidance phrasing missed by keyword regexes
  const hasDietCue = uRegex(
    `${UB_START}(?:don['’]?t eat|do not eat|no|nothing with|avoid|skip|stay away from|cut out|gave up|quit|without)\\s+(?:any\\s+)?(?:meat|chicken|mutton|beef|pork|fish|seafood|animal|non[- ]?veg|eggs?|poultry)\\b`
  ).test(value) || uRegex(`${UB_START}(?:plant[- ]based|vegan|pescatarian|meat[- ]?free|meatless)\\b`).test(value);
  if (hasDietCue && !addedDiet) return true;

  // Natural-language allergy / intolerance / avoidance phrasing missed by exact patterns
  const hasAllergyCue = uRegex(
    `${UB_START}(?:allerg(?:y|ic|ies)|intoleran(?:t|ce)|problem for me|bother(?:s)? me|make(?:s)? me sick|bad for me|react(?:s|ion)? to|sensitive to|can['’]?t have|cannot have|stay away from|keep away from|steers? clear of|hurt(?:s)? me|upset(?:s)? my stomach|no go|off limits)\\b`
  ).test(value);
  if (hasAllergyCue && !addedAllergen && !addedIngredient) return true;

  // Natural-language spending limit phrasing missed by exact patterns
  const hasMoneyAmount = /(?:₹|rs\.?|inr)\s*\d|\b\d{2,6}\s*(?:rupees?|rupaye|rs\.?|inr|bucks|रुपये|रुपए)\b/iu.test(value);
  const hasSpendCue = uRegex(
    `${UB_START}(?:only (?:got|have)|to spend|spend(?:ing)?|afford|budget|at most|cap|limit|fit within|altogether|in all|max(?:imum)?|total cost|whole meal|entire meal|not (?:more|over) than)\\b`
  ).test(value);
  if (hasMoneyAmount && hasSpendCue && !addedBudget) return true;

  return false;
}

const HYPOTHETICAL_QTY_WORDS = new Map<string, number>([
  ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5],
  ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10],
  ['ek', 1], ['do', 2], ['teen', 3], ['chaar', 4], ['paanch', 5],
  ['एक', 1], ['दो', 2], ['तीन', 3], ['चार', 4], ['पांच', 5], ['पाँच', 5],
]);

/**
 * Detect read-only hypothetical quantity/cost questions such as
 * "What if I ordered five of these?" or "How much would 4 cost?".
 */
export function parseHypotheticalQuantity(text: string): { quantity: number; itemName?: string } | undefined {
  const value = normalizeDigits(text.normalize('NFKC')).trim().toLowerCase();
  if (!value) return undefined;
  const qtyAlt = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|chaar|paanch|एक|दो|तीन|चार|पांच|पाँच)';
  const m =
    uRegex(`${UB_START}(?:what if i|suppose i|if i)\\s+(?:order(?:ed)?|buy|bought|get|got|add(?:ed)?|want(?:ed)?)\\s+${qtyAlt}(?:\\s+(?:portions?|plates?|servings?|of\\s+)?(?:these|those|this|that|it|them|([a-z][a-z ]{2,40})))?\\b`).exec(value) ??
    uRegex(`${UB_START}how much (?:would|will|is|for)\\s+${qtyAlt}(?:\\s+(?:portions?|plates?|of\\s+)?(?:these|those|this|that|it|them|([a-z][a-z ]{2,40})))?\\b`).exec(value) ??
    uRegex(`${UB_START}agar\\s+(?:main\\s+)?${qtyAlt}\\s+(?:order\\s+kar(?:oon|u|un)|mangwa(?:oon|u|un)|lo(?:on|u|un))\\b`).exec(value);
  if (!m) return undefined;
  const qty = HYPOTHETICAL_QTY_WORDS.get(m[1]) ?? Number(m[1]);
  if (!Number.isInteger(qty) || qty < 1 || qty > 99) return undefined;
  const rawName = m[2]?.trim().replace(/\s*(?:cost|be|total|please|\?)$/i, '').trim();
  const itemName = rawName && !/^(?:these|those|this|that|it|them|cost|total|price)$/.test(rawName) ? rawName : undefined;
  return { quantity: qty, ...(itemName ? { itemName } : {}) };
}

/**
 * Detect natural-language withdrawal / postponement of a pending checkout preview
 * (distinct from cancelling an already placed order).
 */
export function wantsCheckoutWithdraw(text: string): boolean {
  const value = normalizeDigits(text.normalize('NFKC')).trim().toLowerCase().replace(/[.!।]+$/u, '').trim();
  if (!value || value.endsWith('?')) return false;
  return uRegex(
    `^(?:wait[, ]+)?(?:don['’]?t|do not|never mind|stop|pause|hold on|not yet|cancel|skip|abort|drop)` +
    `(?:[, ]+(?:don['’]?t|do not|not yet|order|place (?:it|the order|this order)|checkout|proceed|now|yet|abhi))*$`
  ).test(value) && uRegex(`${UB_START}(?:don['’]?t|do not|not yet|pause|hold on|never mind|cancel checkout|skip|abort|stop)${UB_END}`).test(value)
    || uRegex(`^(?:wait[, ]+)?(?:ruko|abhi order mat karo|abhi nahi|order mat karo|checkout cancel karo|रुको|अभी ऑर्डर मत करो|अभी नहीं)$`).test(value);
}

/**
 * Format only truly active restrictions for honest safety explanations.
 * NEVER describes `nonveg` as an active restriction.
 */
export function describeActiveRestrictions(rules: {
  allergens: readonly string[];
  diet: 'jain' | 'veg' | 'eggetarian' | 'nonveg';
  unverified_allergy?: boolean;
}): string[] {
  const parts: string[] = [];
  for (const a of rules.allergens) {
    parts.push(`${a.replaceAll('_', ' ')} allergy`);
  }
  if (rules.unverified_allergy) parts.push('unverified allergy restriction');
  if (rules.diet !== 'nonveg') parts.push(`${rules.diet} diet`);
  return parts;
}

/**
 * Verify that model-generated prose matches the ACTUAL final validated suggestion
 * snapshot (single source of truth).
 *
 * Prevents grounding inconsistencies such as prose recommending "Rogan Josh" or
 * "Mysore Masala Dosa" when the displayed suggestion cards are actually
 * "Gulab Jamun" and "Chocolate Brownie".
 */
export function isGroundedDiscoveryProse(
  prose: string,
  finalOptions: readonly { name: string; price: number; restaurant_name: string; eta_minutes?: number }[],
  allKnownDishNames: readonly string[],
  allKnownRestaurantNames: readonly string[] = [],
  allowedRatings: readonly number[] = []
): boolean {
  if (!prose.trim() || finalOptions.length === 0) return false;
  const normProse = ` ${normalized(prose)} `;
  const baseName = (name: string) => normalized(name.replace(/\s*\([^()]*\)$/, ''));
  const allowedBaseNames = new Set(finalOptions.map(o => baseName(o.name)));
  const allowedFullNames = new Set(finalOptions.map(o => normalized(o.name)));
  const allowedRestaurants = new Set(finalOptions.map(o => normalized(o.restaurant_name)));

  // Reject if prose mentions ANY dish from the broader catalogue observation that is NOT in finalOptions.
  for (const observed of allKnownDishNames) {
    const base = baseName(observed);
    if (!base || base.length < 4) continue;
    if (allowedBaseNames.has(base) || allowedFullNames.has(normalized(observed))) continue;
    if (normProse.includes(` ${base} `)) {
      return false;
    }
  }

  // Reject if prose mentions ANY observed restaurant that is NOT in finalOptions.
  for (const rest of allKnownRestaurantNames) {
    const normRest = normalized(rest);
    if (!normRest || normRest.length < 4 || allowedRestaurants.has(normRest)) continue;
    if (normProse.includes(` ${normRest} `)) {
      return false;
    }
  }

  // Reject if prose cites any INR dish price that does not match one of the finalOptions
  // (allow budget-qualifier amounts such as "under ₹350" or "within ₹500").
  const allowedPrices = new Set(finalOptions.map(o => o.price));
  for (const match of prose.matchAll(/(?:(under|below|within|up to|at most|max(?:imum)?|budget(?: of| is)?|limit(?: of| is)?)\s+)?(?:₹|rs\.?\s*|inr\s*)(\d{2,5})/gi)) {
    if (match[1]) continue;
    const cited = Number(match[2]);
    if (!allowedPrices.has(cited)) return false;
  }

  // Reject if prose cites an ETA that does not match any finalOption (allow qualifier like "within 30 min").
  const allowedEtas = new Set(finalOptions.map(o => o.eta_minutes).filter((v): v is number => v !== undefined));
  if (allowedEtas.size > 0) {
    for (const match of prose.matchAll(/(?:(within|under|in under|less than)\s+)?~?\s*(\d{1,3})\s*(?:mins?|minutes?)\b/gi)) {
      if (match[1]) continue;
      const cited = Number(match[2]);
      if (!allowedEtas.has(cited)) return false;
    }
  }

  // Reject if prose cites a rating that does not match the actual matched finalOptions ratings.
  const ratingSet = new Set(allowedRatings.map(r => Number(r.toFixed(1))));
  for (const match of prose.matchAll(/(?:\brating\s*(?:of\s*)?(\d(?:\.\d)?)|(\d\.\d)\s*(?:★|stars?))\b/gi)) {
    const cited = Number(match[1] ?? match[2]);
    if (ratingSet.size === 0 || !ratingSet.has(Number(cited.toFixed(1)))) return false;
  }

  return true;
}

/** Check whether a pending clarification explicitly offered safe alternatives. */
export function isSafeAlternativesOffer(clarification: string | null | undefined): boolean {
  if (!clarification) return false;
  return /would you like safe alternatives|safe options dikhaoon|क्या मैं सुरक्षित विकल्प दिखाऊँ/iu.test(clarification);
}

/** Check whether a short user reply is a plain affirmative (never approving checkout!). */
export function isPlainAffirmative(text: string): boolean {
  const cleaned = normalizeDigits(text.normalize('NFKC')).trim().toLowerCase().replace(/[.!।]+$/u, '').trim();
  return /^(?:yes|yeah|yep|sure|okay|ok|please do|yes please|go ahead|haan|han|theek hai|हाँ|हां|ठीक है)$/u.test(cleaned);
}

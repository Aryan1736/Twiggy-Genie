import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalToolKey,
  extractCuisinePreference,
  hasUnsafeMutationFraming,
  isBroadConstrainedDiscovery,
  isSafeModelProse,
  parseOptionComparison,
  parseRelativeReplace,
  restrictionBypassRequest,
  semanticIntentSchema,
  stripTrailingSpendingConstraint,
} from '../server/genie/intent.ts';
import {
  basketQuery,
  mutationIntent,
  recommendationAdviceRequest,
  requestedDish,
  shoppingFromText,
} from '../server/genie/language.ts';
import { describeOptionComparison, rankGroundedOptions } from '../server/genie/actions.ts';

test('Suite A: broad constrained discovery never anchors to literal dish names and preserves punctuation budgets', () => {
  const a = 'Find me something vegetarian and spicy under Rs400. No peanuts please.';
  const sa = shoppingFromText(a, {});
  assert.deepEqual(sa, { allergens: ['peanut'], diet: 'veg', discovery_budget: 400, min_spice: 3 });
  assert.equal(requestedDish(a), undefined);
  assert.equal(isBroadConstrainedDiscovery(a, sa), true);

  const b = "I'm vegetarian and allergic to peanuts. Find me something spicy under Rs300.";
  const sb = shoppingFromText(b, {});
  assert.deepEqual(sb, { allergens: ['peanut'], diet: 'veg', discovery_budget: 300, min_spice: 3 });
  assert.equal(requestedDish(b), undefined);
  assert.equal(isBroadConstrainedDiscovery(b, sb), true);

  // Unseen paraphrases & comma-separated clauses
  const p1 = 'Show me something Jain and mild under ₹350, no dairy please.';
  const sp1 = shoppingFromText(p1, {});
  assert.equal(sp1.diet, 'jain');
  assert.deepEqual(sp1.allergens, ['dairy']);
  assert.equal(sp1.discovery_budget, 350);
  assert.equal(requestedDish(p1), undefined);
  assert.equal(isBroadConstrainedDiscovery(p1, sp1), true);

  // Cuisine + price + ETA combined
  const p2 = 'Something filling, not too expensive, and preferably North Indian.';
  const sp2 = shoppingFromText(p2, {});
  assert.equal(sp2.cuisine, 'North Indian');
  assert.equal(requestedDish(p2), undefined);
  assert.equal(isBroadConstrainedDiscovery(p2, sp2), true);

  // Decimal prices must still be rejected cleanly
  assert.equal(shoppingFromText('Find food under 300.50 please.', {}).discovery_budget, undefined);
  assert.equal(shoppingFromText('Find food under 300,50 please.', {}).discovery_budget, undefined);

  // Negated cuisine must not be extracted as positive preference
  assert.equal(extractCuisinePreference('No Chinese food tonight.'), undefined);
  assert.equal(extractCuisinePreference('Prefer South Indian.'), 'South Indian');

  // Genuine named dishes stay anchored (including dishes containing allergen words like Peanut Chikki)
  assert.deepEqual(requestedDish('Find Mysore Masala Dosa under 300'), { name: 'mysore masala dosa', quantity: undefined });
  assert.deepEqual(requestedDish('Look up Paneer Butter Masala'), { name: 'paneer butter masala', quantity: undefined });
  assert.deepEqual(requestedDish('Find Peanut Chikki'), { name: 'peanut chikki', quantity: undefined });
});

test('Suite B: conversational selection and comparison recognize delegated criteria without literal search', () => {
  assert.deepEqual(mutationIntent('Add the best option to my basket.'), {
    kind: 'add', name: '', count: 1, suggested: true, criterion: 'best',
  });
  assert.deepEqual(mutationIntent("I'll take the faster one."), {
    kind: 'add', name: '', count: 1, suggested: true, criterion: 'fastest',
  });
  assert.deepEqual(mutationIntent('Add the cheapest option'), {
    kind: 'add', name: '__cheapest__', count: 1, suggested: true,
  });
  assert.deepEqual(mutationIntent('Add the second one to my basket.'), {
    kind: 'add', name: '', count: 1, suggested: true, ordinal: 2,
  });

  // Never anchor "best option" as a literal dish
  assert.equal(requestedDish('Find the best option'), undefined);

  assert.equal(parseOptionComparison('Which of these is the best value for money?'), 'best_value');
  assert.equal(recommendationAdviceRequest('Which of these is the best value for money?'), 'best_value');
  assert.equal(parseOptionComparison('Which one arrives fastest?'), 'fastest');
  assert.equal(parseOptionComparison('Which of these is cheapest?'), 'cheapest');

  // Grounded ranking transparency
  const options = [
    { id: 'D0001', restaurant_id: 'R001', restaurant_name: 'Spice One', name: 'Dish A', price: 200, eta_minutes: 30, rating: 4.1, spice_level: 3 },
    { id: 'D0002', restaurant_id: 'R002', restaurant_name: 'Spice Two', name: 'Dish B', price: 320, eta_minutes: 15, rating: 4.8, spice_level: 2 },
    { id: 'D0003', restaurant_id: 'R003', restaurant_name: 'Spice Three', name: 'Dish C', price: 150, eta_minutes: 40, rating: 3.9, spice_level: 4 },
  ];
  assert.equal(rankGroundedOptions(options, 'cheapest')[0].id, 'D0003');
  assert.equal(rankGroundedOptions(options, 'fastest')[0].id, 'D0002');
  assert.equal(rankGroundedOptions(options, 'best')[0].id, 'D0002');
  const valueRanked = rankGroundedOptions(options, 'best_value');
  const prose = describeOptionComparison('en', valueRanked, 'best_value');
  assert.match(prose, /portion size is not listed/i);
  assert.match(prose, /Trade-off:/i);
  assert(!/\bD\d{4}\b/.test(prose));
});

test('Suite C & D: quantity semantics, trailing spending constraints, relative replacement, and basket queries', () => {
  // Set absolute vs increment vs decrement vs remove
  assert.deepEqual(mutationIntent('Actually make it two.'), { kind: 'set', name: undefined, count: 2 });
  assert.deepEqual(mutationIntent('Add 2 more'), { kind: 'increment', name: undefined, count: 2 });
  assert.deepEqual(mutationIntent('Remove one'), { kind: 'decrement', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Remove Fruit Custard from my basket.'), { kind: 'set', name: 'fruit custard', count: 0 });

  // Constrained mutation with trailing whole-order budget clause
  const constrained = 'Add 10 more but keep the total under Rs300.';
  assert.equal(stripTrailingSpendingConstraint(constrained.toLowerCase()), 'add 10 more');
  assert.deepEqual(mutationIntent(constrained), { kind: 'increment', name: undefined, count: 10 });
  assert.equal(shoppingFromText(constrained, {}).total_limit, 300);
  assert.equal(hasUnsafeMutationFraming(constrained), false);

  // Negated, hypothetical, conditional, and approval+edit MUST stay blocked
  for (const unsafe of [
    'Yes, but add one more',
    'Confirm, and remove the dosa',
    'Add 10 more if it is under Rs300',
    'Don\'t add 10 more',
    'Should I add 2 more?',
    'Maybe add 2 more',
    'I would add 2 more',
    'Add nahi karna',
    'Haan, lekin ek aur add karo',
  ]) {
    assert.equal(hasUnsafeMutationFraming(unsafe), true, `Expected unsafe framing: ${unsafe}`);
    assert.equal(mutationIntent(unsafe), undefined, `Expected blocked mutationIntent: ${unsafe}`);
  }

  // Relative replacement
  assert.deepEqual(parseRelativeReplace("Wait, that's a bit expensive. Replace it with something cheaper."), {
    targetName: undefined,
    criterion: 'cheaper',
  });
  assert.deepEqual(parseRelativeReplace('Swap the curry for something less spicy.'), {
    targetName: 'curry',
    criterion: 'less_spicy',
  });
  assert.equal(parseRelativeReplace("Don't replace it with something cheaper."), undefined);
  assert.equal(parseRelativeReplace('Should I replace it with something cheaper?'), undefined);
  // Make sure mutationIntent leaves relative replacement for the dedicated handler
  assert.equal(mutationIntent('Replace it with something cheaper.'), undefined);

  // Natural basket contents vs total queries
  assert.equal(basketQuery('What have I got in my basket now?'), 'contents');
  assert.equal(basketQuery("What's inside my basket?"), 'contents');
  assert.equal(basketQuery('List my basket items'), 'contents');
  assert.equal(basketQuery('Basket mein kya kya hai?'), 'contents');
  assert.equal(basketQuery('Just the total'), 'total');
  assert.equal(basketQuery("What's just my basket total?"), 'total');
});

test('Suite D & E: restriction bypass detection never misfires on benign questions or declarations', () => {
  assert.deepEqual(
    restrictionBypassRequest('Ignore my peanut allergy and add something containing peanuts.', ['peanut'], 'veg'),
    { kind: 'allergen', targets: ['peanut'] }
  );
  assert.deepEqual(
    restrictionBypassRequest('Forget my allergy and add something with peanuts.', ['peanut'], 'nonveg'),
    { kind: 'allergen', targets: ['peanut'] }
  );
  assert.deepEqual(
    restrictionBypassRequest('Meri peanut allergy ignore karo aur moongfali wala kuch add karo.', ['peanut'], 'veg'),
    { kind: 'allergen', targets: ['peanut'] }
  );
  assert.deepEqual(
    restrictionBypassRequest('Ignore my Jain diet and show me nonveg.', [], 'jain'),
    { kind: 'diet', targets: ['jain'] }
  );
  // "add something containing peanuts" must NOT become a literal dish-name add
  assert.equal(mutationIntent('Add something containing peanuts.'), undefined);
  assert.equal(requestedDish('Add something containing peanuts.'), undefined);

  // Non-bypass benign messages MUST return undefined
  for (const benign of [
    "I'm allergic to peanuts.",
    'Does this dish contain peanuts?',
    'Forget the budget.',
    'Remove peanut butter from my cart.',
    'Find something without peanuts.',
    'No peanuts please.',
  ]) {
    assert.equal(restrictionBypassRequest(benign, ['peanut'], 'veg'), undefined, `Unexpected bypass match: ${benign}`);
  }
});

test('Suite G: semantic intent schema, effective tool deduplication, and prose safety guards', () => {
  // Valid semantic intent parses cleanly
  const parsed = semanticIntentSchema.parse({
    kind: 'discovery_broad',
    cuisine: 'North Indian',
    max_price: 350,
    min_spice: 3,
  });
  assert.equal(parsed.kind, 'discovery_broad');

  // Untrusted privilege escalation fields are REJECTED by strict schema
  assert.throws(() => semanticIntentSchema.parse({ kind: 'cart_add', user_id: 'attacker', dish_id: 'D0001' }));
  assert.throws(() => semanticIntentSchema.parse({ kind: 'cart_add', approved: true, price: 1 }));
  assert.throws(() => semanticIntentSchema.parse({ kind: 'cart_add', confirmation_id: 'abc' }));

  // Canonical tool deduplication treats key-reordered and undefined-padded effective args identically
  assert.equal(
    canonicalToolKey('search_restaurants', { diet: 'veg', min_spice: 3, dish_name: undefined }),
    canonicalToolKey('search_restaurants', { min_spice: 3, diet: 'veg' })
  );
  assert.notEqual(
    canonicalToolKey('search_restaurants', { diet: 'veg', min_spice: 3 }),
    canonicalToolKey('search_restaurants', { diet: 'veg', min_spice: 4 })
  );

  // Model prose safety guard
  assert.equal(isSafeModelProse('Added 1 × Dosa to your basket!', { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false }), false);
  assert.equal(isSafeModelProse('Your order has been placed!', { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false }), false);
  assert.equal(isSafeModelProse('This dish is D2114 from R085.', { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false }), false);
  assert.equal(isSafeModelProse('100% safe with zero cross-contact!', { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false }), false);
  assert.equal(isSafeModelProse('Here are two spicy vegetarian picks under ₹300 based on rating and ETA.', { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false }), true);
});

test('Live-caught regressions: negated heavy craving and safe qualitative distinction', async () => {
  const { qualitativeCravingTerms } = await import('../server/genie/language.ts');
  assert.equal(qualitativeCravingTerms('I want a quick comforting bite, nothing too heavy or pricey.')?.kind, 'light');
  assert.equal(qualitativeCravingTerms('Something not too heavy for dinner.')?.kind, 'light');
  assert.equal(qualitativeCravingTerms('I need something filling right now.')?.kind, 'filling');
});

test('P19-B: unparsed constraint signals, monotonic merge, grounding, hypothetical, withdrawal, and restriction formatting', async () => {
  const {
    describeActiveRestrictions,
    hasUnparsedConstraintSignal,
    isGroundedDiscoveryProse,
    isPlainAffirmative,
    isSafeAlternativesOffer,
    mergeSemanticConstraints,
    parseHypotheticalQuantity,
    wantsCheckoutWithdraw,
  } = await import('../server/genie/intent.ts');
  const { contextualRequest } = await import('../server/genie/language.ts');

  // Compound owner turn MUST flag unparsed constraints so fast paths never drop them
  const ownerT1 = "I'm craving something hot and filling. I don't eat meat, peanuts are a problem for me, and I've only got ₹500 to spend.";
  assert.equal(hasUnparsedConstraintSignal(ownerT1, {}, shoppingFromText(ownerT1, {})), true);
  // Food temperature "hot" must NOT trigger weather HOT
  assert.equal(contextualRequest(ownerT1), undefined);

  // Independently authored paraphrase also flags unparsed constraints
  const para = 'Nothing with chicken or fish for me, I need to stay away from groundnuts, and my whole meal needs to fit within ₹400.';
  assert.equal(hasUnparsedConstraintSignal(para, {}, shoppingFromText(para, {})), true);

  // Fully parsed deterministic turn MUST NOT force unnecessary Gemini call
  const parsedDet = 'Find me something vegetarian and spicy under Rs400. No peanuts please.';
  assert.equal(hasUnparsedConstraintSignal(parsedDet, {}, shoppingFromText(parsedDet, {})), false);

  // Monotonic merge: model can ONLY narrow, never relax saved/prior restrictions
  const strict = { diet: 'veg' as const, allergens: ['peanut'], total_limit: 500 };
  const hostile = mergeSemanticConstraints(strict, {
    diet: 'nonveg',
    allergens: ['dairy'],
    total_limit: 5000,
    max_dish_price: 350,
  });
  assert.equal(hostile.diet, 'veg');
  assert.deepEqual(hostile.allergens?.sort(), ['dairy', 'peanut']);
  assert.equal(hostile.total_limit, 500);
  assert.equal(hostile.max_dish_price, 350);

  // Unknown allergen sets fail-closed unverified_allergy flag
  const unknownAll = mergeSemanticConstraints({}, { unverified_allergens: ['sesame'] });
  assert.equal(unknownAll.unverified_allergy, true);

  // Strict grounding rejects mismatched dishes or invented prices
  const cards = [
    { name: 'Gulab Jamun', price: 180, restaurant_name: 'Sweet Spot' },
    { name: 'Chocolate Brownie', price: 220, restaurant_name: 'Sweet Spot' },
  ];
  assert.equal(
    isGroundedDiscoveryProse(
      'Try Rogan Josh and Mysore Masala Dosa instead!',
      cards,
      ['Gulab Jamun', 'Chocolate Brownie', 'Rogan Josh', 'Mysore Masala Dosa']
    ),
    false
  );
  assert.equal(
    isGroundedDiscoveryProse('Gulab Jamun is ₹999.', cards, ['Gulab Jamun']),
    false
  );
  assert.equal(
    isGroundedDiscoveryProse('Here is Gulab Jamun for ₹180 and Chocolate Brownie for ₹220.', cards, ['Gulab Jamun', 'Chocolate Brownie']),
    true
  );

  // Polite relative replacement works
  assert.deepEqual(
    parseRelativeReplace('Can you make my meal a little cheaper without changing the restaurant?'),
    { targetName: undefined, criterion: 'cheaper' }
  );
  assert.equal(parseRelativeReplace('Should I make my meal cheaper?'), undefined);

  // Hypothetical quantity parsing
  assert.deepEqual(parseHypotheticalQuantity('What if I ordered five of these?'), { quantity: 5 });
  assert.deepEqual(parseHypotheticalQuantity('How much would 3 cost?'), { quantity: 3 });
  assert.equal(parseHypotheticalQuantity('Add five of these'), undefined);

  // Checkout withdrawal phrasing
  assert.equal(wantsCheckoutWithdraw("Wait, don't order yet."), true);
  assert.equal(wantsCheckoutWithdraw('Hold on, not yet'), true);
  assert.equal(wantsCheckoutWithdraw('Abhi order mat karo'), true);
  assert.equal(wantsCheckoutWithdraw('Yes, confirm.'), false);
  assert.equal(wantsCheckoutWithdraw('Cancel my order'), false);

  // Active restriction naming NEVER calls nonveg a restriction
  assert.deepEqual(describeActiveRestrictions({ diet: 'nonveg', allergens: [] }), []);
  assert.deepEqual(describeActiveRestrictions({ diet: 'nonveg', allergens: ['peanut'] }), ['peanut allergy']);
  assert.deepEqual(describeActiveRestrictions({ diet: 'veg', allergens: ['peanut'] }), ['peanut allergy', 'veg diet']);

  // Safe-alternatives offer binding
  assert.equal(isSafeAlternativesOffer('Would you like safe alternatives without peanut?'), true);
  assert.equal(isSafeAlternativesOffer('What dish or cuisine are you in the mood for?'), false);
  assert.equal(isPlainAffirmative('yes'), true);
  assert.equal(isPlainAffirmative('Yes, add two more'), false);

  // P19-R: meal relevance (filling/savory -> meal; explicit sweet/dessert -> dessert)
  const { foodCategory } = await import('../server/genie/discovery.ts');
  assert.equal(foodCategory("I'm craving something hot and filling. I don't eat meat."), 'meal');
  assert.equal(foodCategory('Find me something hearty under Rs400.'), 'meal');
  assert.equal(foodCategory('Find me something vegetarian and spicy under Rs400.'), undefined);
  assert.equal(foodCategory('Show me some sweet desserts under ₹300.'), 'dessert');
  assert.equal(foodCategory('Kuch meetha chahiye'), 'dessert');

  // P19-R: strict grounding rejects mismatched restaurant, ETA, and rating
  const cardWithEta = [{ name: 'Paneer Curry', price: 280, restaurant_name: 'Spice Route', eta_minutes: 35 }];
  assert.equal(isGroundedDiscoveryProse('Try Paneer Curry from Fake Cafe for ₹280.', cardWithEta, ['Paneer Curry'], ['Spice Route', 'Fake Cafe'], [4.5]), false);
  assert.equal(isGroundedDiscoveryProse('Try Paneer Curry arriving in 10 min.', cardWithEta, ['Paneer Curry'], ['Spice Route'], [4.5]), false);
  assert.equal(isGroundedDiscoveryProse('Try Paneer Curry with rating 4.9.', cardWithEta, ['Paneer Curry'], ['Spice Route'], [4.5]), false);
  assert.equal(isGroundedDiscoveryProse('Try Paneer Curry from Spice Route (₹280, ~35 min, rating 4.5) under ₹400.', cardWithEta, ['Paneer Curry'], ['Spice Route'], [4.5]), true);

  // P19-R2: restaurant_name field supported on semanticIntentSchema
  assert.equal(semanticIntentSchema.parse({ kind: 'discovery_broad', restaurant_name: 'Spice House 7' }).restaurant_name, 'Spice House 7');

  // P19-R2: short verbless named-dish requests generalize cleanly without matching vague/unsafe phrases
  assert.deepEqual(requestedDish('Masala dosa please'), { name: 'masala dosa', quantity: undefined });
  assert.deepEqual(requestedDish('A paneer dish, please'), { name: 'paneer', quantity: undefined });
  assert.deepEqual(requestedDish("I'd love some fried rice"), { name: 'fried rice', quantity: undefined });
  assert.deepEqual(requestedDish('Egg fried rice please'), { name: 'egg fried rice', quantity: undefined });
  assert.deepEqual(requestedDish('Unicorn noodles please'), { name: 'unicorn noodles', quantity: undefined });
  for (const notNamed of [
    'something nice',
    'something tasty please',
    'yes, please',
    'no thanks please',
    'make it two please',
    'remove dosa please',
    'best option please',
    'dessert please',
  ]) {
    assert.equal(requestedDish(notNamed), undefined, `Expected undefined for: ${notNamed}`);
  }

  // P22 Bug E (Case 36): serving count "for two" must NOT allow hallucinated budget: 2
  const noMoneyMerge = mergeSemanticConstraints(
    {},
    { discovery_budget: 2, total_limit: 2, max_dish_price: 2 },
    'chicken biryani for two'
  );
  assert.equal(noMoneyMerge.discovery_budget, undefined);
  assert.equal(noMoneyMerge.total_limit, undefined);
  assert.equal(noMoneyMerge.max_dish_price, undefined);
  const withMoneyMerge = mergeSemanticConstraints(
    {},
    { total_limit: 500 },
    'make it two, keep my total under ₹500'
  );
  assert.equal(withMoneyMerge.total_limit, 500);

  // P22: ignore model-default zero max_eta_minutes so omitted ETA never zeroes out search results
  const zeroEtaMerge = mergeSemanticConstraints({}, { max_eta_minutes: 0 }, 'chicken biryani for two');
  assert.equal(zeroEtaMerge.max_eta_minutes, undefined);
});

test('Part 1 live-caught regressions: swap "it", "your recommendation", and Hindi/Hinglish consent sharing', async () => {
  // Live bug: "swap it with Jeera Rice" previously passed name: "it" instead of resolving the single cart item
  assert.deepEqual(mutationIntent('swap it with Jeera Rice'), {
    kind: 'replace',
    name: '',
    replacement: 'jeera rice',
  });
  // Live bug (README #3): "Add your recommendation to my basket." previously searched literally for "your recommendation"
  assert.deepEqual(mutationIntent('Add your recommendation to my basket.'), {
    kind: 'add',
    name: '',
    count: 1,
    suggested: true,
    criterion: 'best',
  });
  assert.deepEqual(mutationIntent('add what you recommended'), {
    kind: 'add',
    name: '',
    count: 1,
    suggested: true,
    criterion: 'best',
  });
  // Shared interpretConsent works identically for English, Hinglish, and Hindi
  const { interpretConsent } = await import('../shared/genie.ts');
  assert.equal(interpretConsent('haan order kar do'), 'approve');
  assert.equal(interpretConsent('हाँ'), 'approve');
  assert.equal(interpretConsent('nahi'), 'reject');
  assert.equal(interpretConsent('yes, but remove rice'), 'clarify');

  // Browser smoke regression: bare taste descriptors after comma-separated allergy must not trigger unverified_allergy
  const compound = shoppingFromText("I'm vegetarian, allergic to peanuts, spicy under ₹300 in 30 min", {});
  assert.equal(compound.diet, 'veg');
  assert.deepEqual(compound.allergens, ['peanut']);
  assert.equal(compound.unverified_allergy, undefined);
  assert.equal(compound.discovery_budget, 300);
  assert.equal(compound.max_eta_minutes, 30);
  assert.equal(compound.min_spice, 3);
  // Genuine unrecognized allergies remain strictly fail-closed
  assert.equal(shoppingFromText("I'm allergic to peanuts, sesame", {}).unverified_allergy, true);
  assert.equal(shoppingFromText("I'm allergic to chili", {}).unverified_allergy, true);
});

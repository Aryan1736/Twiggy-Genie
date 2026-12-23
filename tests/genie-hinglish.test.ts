import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alternativeDishTerms,
  basketQuery,
  comparisonTerms,
  detectResponseLanguage,
  differentFromPrevious,
  hungerRequest,
  isClearBudget,
  isTaskReset,
  looksLikeConfirmation,
  mutationIntent,
  normalized,
  normalizeDigits,
  normalizeFoodTerm,
  orderRequest,
  parseAmountToken,
  preferenceRequest,
  qualitativeCravingTerms,
  recommendationAdviceRequest,
  requestedDish,
  shoppingFromText,
  simpleCourseRequest,
  unsupportedAllergy,
  wantsNonVeg,
  wantsPreview,
} from '../server/genie/language.ts';
import { interpretConsent } from '../server/genie/state.ts';
import { categoryTerm, discoveryReply, foodCategory } from '../server/genie/discovery.ts';
import { lastSuggestions } from '../server/genie/actions.ts';
import { resolveSpeechOutputLocale } from '../web/src/voice/speech.ts';

test('Unicode normalization preserves Devanagari matras and maps Devanagari numerals', () => {
  assert.equal(normalizeDigits('३०० रुपये के अंदर।'), '300 रुपये के अंदर।');
  assert.equal(normalized('मुझे मीठा चाहिए!'), 'मुझे मीठा चाहिए');
  assert.equal(normalized('मूंगफली से एलर्जी है'), 'मूंगफली से एलर्जी है');
  assert.equal(normalized('३०० रुपये'), '300 रुपये');
});

test('response language detects English, Roman Hinglish, and Devanagari Hindi accurately', () => {
  assert.equal(detectResponseLanguage('Suggest a vegetarian dinner under 300'), 'en');
  assert.equal(detectResponseLanguage('Please do add two dosa'), 'en');
  assert.equal(detectResponseLanguage('Kuch spicy bata'), 'hinglish');
  assert.equal(detectResponseLanguage('Mujhe dosa khana hai'), 'hinglish');
  assert.equal(detectResponseLanguage('300 rupaye ke andar kuch batao'), 'hinglish');
  assert.equal(detectResponseLanguage('मेरे लिए कुछ शाकाहारी खाना बताओ।'), 'hi');
  assert.equal(detectResponseLanguage('कुछ मीठा चाहिए।'), 'hi');
  assert.equal(detectResponseLanguage('Haan, order kar do'), 'hinglish');
  assert.equal(detectResponseLanguage('हाँ, ऑर्डर कर दो।'), 'hi');
});

test('Hindi and Hinglish discovery intents recognize courses, tastes, and named dishes', () => {
  assert.equal(simpleCourseRequest('Kuch meetha suggest karo.'), 'dessert');
  assert.equal(simpleCourseRequest('कुछ मीठा चाहिए।'), 'dessert');
  assert.equal(simpleCourseRequest('Mere liye kuch shakahari khana batao'), 'meal');
  assert.equal(simpleCourseRequest('मेरे लिए कुछ शाकाहारी खाना बताओ।'), 'meal');
  assert.equal(simpleCourseRequest('Mitha bina peanut ke 300 rupaye ke andar'), 'dessert');
  assert.equal(simpleCourseRequest('Meetha nahi chahiye'), undefined);
  assert.equal(simpleCourseRequest('Agar 300 se kam hai toh meetha'), undefined);

  assert.ok(preferenceRequest('Kuch khane ko suggest karo.'));
  assert.ok(preferenceRequest('Bhai kuch spicy bata.'));
  assert.ok(preferenceRequest('Kuch teekha chahiye.'));
  assert.ok(preferenceRequest('Jaldi delivery wala kuch batao.'));
  assert.ok(preferenceRequest('Dinner ke liye kuch achha bata.'));
  assert.ok(preferenceRequest('मेरे लिए कुछ शाकाहारी खाना बताओ।'));
  assert.ok(preferenceRequest('कुछ मीठा चाहिए।'));

  assert.deepEqual(requestedDish('Mujhe dosa khana hai.'), { name: 'dosa', quantity: undefined });
  assert.deepEqual(requestedDish('Paneer wali dish batao.'), { name: 'paneer', quantity: undefined });
  assert.deepEqual(requestedDish('Mujhe do masala dosa chahiye'), { name: 'masala dosa', quantity: 2 });
  assert.deepEqual(requestedDish('मुझे डोसा खाना है।'), { name: 'डोसा', quantity: undefined });

  assert.equal(foodCategory('Kuch meetha chahiye'), 'dessert');
  assert.equal(foodCategory('कुछ मीठा चाहिए'), 'dessert');
  assert.equal(foodCategory('Kuch khana batao'), 'meal');
});

test('bounded Hindi numeric expressions parse accurately without confusing English words', () => {
  assert.equal(parseAmountToken('300'), 300);
  assert.equal(parseAmountToken('३००'), 300);
  assert.equal(parseAmountToken('do sau'), 200);
  assert.equal(parseAmountToken('दो सौ'), 200);
  assert.equal(parseAmountToken('teen sau'), 300);
  assert.equal(parseAmountToken('paanch sau'), 500);
  assert.equal(parseAmountToken('dedh sau'), 150);
  assert.equal(parseAmountToken('dhai sau'), 250);
  assert.equal(parseAmountToken('2 hazaar'), 2000);
  assert.equal(parseAmountToken('दो हज़ार'), 2000);
  assert.equal(parseAmountToken('ek hazaar'), 1000);
  assert.equal(parseAmountToken('do'), undefined); // bare "do" is not a rupee amount
});

test('budget expressions distinguish discovery cap, explicit shopping budget, per-dish, and total limit', () => {
  assert.deepEqual(shoppingFromText('300 rupaye ke andar', {}), { discovery_budget: 300 });
  assert.deepEqual(shoppingFromText('₹300 se kam', {}), { discovery_budget: 300 });
  assert.deepEqual(shoppingFromText('500 tak ka kuch batao', {}), { discovery_budget: 500 });
  assert.deepEqual(shoppingFromText('३०० रुपये के अंदर।', {}), { discovery_budget: 300 });
  assert.deepEqual(shoppingFromText('2 hazaar se zyada nahi', {}), { discovery_budget: 2000 });
  assert.deepEqual(shoppingFromText('Do sau rupaye tak', {}), { discovery_budget: 200 });
  assert.deepEqual(shoppingFromText('Budget 500 hai', { total_limit: 300, allergens: ['peanut'] }), {
    shopping_budget: 500,
    allergens: ['peanut'],
  });
  assert.deepEqual(shoppingFromText('Mera budget 800 kar do', {}), { shopping_budget: 800 });
  assert.deepEqual(shoppingFromText('मेरा बजट 600 रुपये है।', {}), { shopping_budget: 600 });
  assert.deepEqual(shoppingFromText('300 rupaye each', {}), { max_dish_price: 300 });
  assert.deepEqual(shoppingFromText('poora cart 500 ke andar', {}), { total_limit: 500 });
});

test('dietary and allergen restrictions map supported taxonomy and fail closed on unverified exclusions', () => {
  assert.equal(shoppingFromText('Sirf veg chahiye.', {}).diet, 'veg');
  assert.equal(shoppingFromText('Nonveg nahi chahiye.', {}).diet, 'veg');
  assert.equal(shoppingFromText('Jain khana chahiye.', {}).diet, 'jain');
  assert.equal(shoppingFromText('सिर्फ शाकाहारी खाना।', {}).diet, 'veg');
  assert.equal(shoppingFromText('जैन खाना चाहिए।', {}).diet, 'jain');

  assert.deepEqual(shoppingFromText('Anda nahi chahiye.', {}).allergens, ['egg']);
  assert.deepEqual(shoppingFromText('Peanut se allergy hai.', {}).allergens, ['peanut']);
  assert.deepEqual(shoppingFromText('Moongfali se allergy hai.', {}).allergens, ['peanut']);
  assert.deepEqual(shoppingFromText('Bina peanut ke.', {}).allergens, ['peanut']);
  assert.deepEqual(shoppingFromText('Mujhe dairy aur soy se allergy hai.', {}).allergens, ['dairy', 'soy']);
  assert.deepEqual(shoppingFromText('Gluten nahi chahiye.', {}).allergens, ['gluten']);
  assert.deepEqual(shoppingFromText('मूंगफली से एलर्जी है।', {}).allergens, ['peanut']);
  assert.deepEqual(shoppingFromText('दूध से एलर्जी है।', {}).allergens, ['dairy']);

  // Persistence across language switches
  const turn1 = shoppingFromText('सिर्फ शाकाहारी खाना।', {});
  const turn2 = shoppingFromText('Moongfali se allergy hai.', turn1);
  const turn3 = shoppingFromText('Find spicy food under 400', turn2);
  assert.deepEqual(turn3, { diet: 'veg', allergens: ['peanut'], discovery_budget: 400, min_spice: 3 });

  // Unsupported / unverified exclusions must be flagged, never dropped or silently mapped to Jain
  assert.equal(unsupportedAllergy('Mujhe sesame se allergy hai.'), true);
  assert.equal(unsupportedAllergy('Bina pyaaz ke chahiye.'), true);
  assert.equal(unsupportedAllergy('Pyaaz aur lahsun nahi chahiye.'), true);
  assert.equal(unsupportedAllergy('बिना प्याज और लहसुन के।'), true);
  assert.equal(unsupportedAllergy('Onion nahi chahiye.'), true);
  assert.equal(unsupportedAllergy('तिल से एलर्जी है।'), true);
  assert.equal(unsupportedAllergy('Peanut se allergy hai.'), false);
  assert.equal(unsupportedAllergy('Bina peanut aur dairy ke.'), false);
  assert.equal(unsupportedAllergy('३०० रुपये के अंदर जैन खाना, मूंगफली से एलर्जी है'), false);
  assert.deepEqual(shoppingFromText('३०० रुपये के अंदर जैन खाना, मूंगफली से एलर्जी है', {}), {
    diet: 'jain',
    allergens: ['peanut'],
    discovery_budget: 300,
  });
  // P12-R allergy clause boundaries & "nahi / bhi nahi" without "chahiye"
  assert.deepEqual(shoppingFromText('Peanut nahi, dairy bhi nahi.', {}).allergens, ['peanut', 'dairy']);
  assert.equal(unsupportedAllergy('दूध से एलर्जी है। कुछ मीठा बताओ।'), false);
  assert.deepEqual(shoppingFromText('दूध से एलर्जी है। कुछ मीठा बताओ।', {}).allergens, ['dairy']);
  assert.equal(unsupportedAllergy('Jain chahiye, peanut se allergy hai.'), false);
  assert.deepEqual(shoppingFromText('Jain chahiye, peanut se allergy hai.', {}), { diet: 'jain', allergens: ['peanut'] });
  assert.equal(unsupportedAllergy('Peanut allergy hai, pyaaz bhi nahi chahiye.'), true);
  assert.deepEqual(shoppingFromText('Peanut allergy hai, pyaaz bhi nahi chahiye.', {}).allergens, ['peanut']);
  assert.deepEqual(shoppingFromText('₹300 ke andar do items', {}), { discovery_budget: 300 });
  assert.deepEqual(shoppingFromText('500 tak ka add karo', {}), { total_limit: 500 });
  assert.equal(shoppingFromText('3000000000 rupaye ke andar', {}).discovery_budget, undefined);
});

test('multilingual cart intents handle add, increment, set, remove, replace, clear, and reject unsafe forms', () => {
  assert.deepEqual(mutationIntent('Ek add karo.'), { kind: 'add', name: '', count: 1, suggested: true });
  assert.deepEqual(mutationIntent('Do aur add karo.'), { kind: 'increment', name: undefined, count: 2 });
  assert.deepEqual(mutationIntent('एक और जोड़ दो।'), { kind: 'increment', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Do D2114 add karo'), { kind: 'add', name: 'd2114', count: 2 });
  assert.deepEqual(mutationIntent('Quantity teen kar do.'), { kind: 'set', name: undefined, count: 3 });
  assert.deepEqual(mutationIntent('क्वांटिटी तीन कर दो।'), { kind: 'set', name: undefined, count: 3 });
  assert.deepEqual(mutationIntent('Isko hata do.'), { kind: 'set', name: undefined, count: 0 });
  assert.deepEqual(mutationIntent('Ye wala remove karo.'), { kind: 'set', name: undefined, count: 0 });
  assert.deepEqual(mutationIntent('इसे हटा दो।'), { kind: 'set', name: undefined, count: 0 });
  assert.deepEqual(mutationIntent('Cart khali karo.'), { kind: 'clear' });
  assert.deepEqual(mutationIntent('कार्ट खाली करो।'), { kind: 'clear' });
  assert.deepEqual(mutationIntent('Iski jagah paneer wala add karo.'), { kind: 'replace', name: '', replacement: 'paneer' });
  assert.deepEqual(mutationIntent('इसके बदले पनीर डिश जोड़ दो।'), { kind: 'replace', name: '', replacement: 'पनीर' });

  // Unsafe forms must not trigger mutations
  assert.equal(mutationIntent('Haan, lekin pehle quantity badhao'), undefined);
  assert.equal(mutationIntent('Agar 300 se kam hai toh add karo'), undefined);
  assert.equal(mutationIntent('Cart khali mat karo'), undefined);
  assert.equal(mutationIntent('Cart khali mat karna'), undefined);
  assert.equal(mutationIntent('Isko add mat karo'), undefined);
  assert.equal(mutationIntent('Ye wala hatao, lekin doosra nahi'), undefined);
  assert.equal(mutationIntent('Add nahi karna'), undefined);
  assert.equal(mutationIntent('Agar sasta hai toh do aur add karo'), undefined);
  assert.equal(mutationIntent('Isko hata do?'), undefined);
});

test('multilingual tracking and cancellation handle negated cancellation safely', () => {
  assert.deepEqual(orderRequest('Mera order kahan hai?'), { tool: 'track_order', reference: '', latest: false });
  assert.deepEqual(orderRequest('Order kab aayega?'), { tool: 'track_order', reference: '', latest: false });
  assert.deepEqual(orderRequest('Mera order track karo.'), { tool: 'track_order', reference: '', latest: false });
  assert.deepEqual(orderRequest('मेरा ऑर्डर कहाँ है?'), { tool: 'track_order', reference: '', latest: false });

  assert.deepEqual(orderRequest('Mera order cancel karo.'), { tool: 'cancel_order', reference: '', latest: false });
  assert.deepEqual(orderRequest('मेरा ऑर्डर रद्द कर दो।'), { tool: 'cancel_order', reference: '', latest: false });

  // Negated cancellation MUST return a clarification question, never a cancel_order tool call
  for (const negated of [
    'Order cancel mat karo.',
    'Mera order cancel mat karo',
    'Order radd mat karo',
    'Cancel mat karo',
    'Cancel nahi karna',
    'ऑर्डर रद्द मत करो।',
    'मेरा ऑर्डर रद्द मत करो।',
    'ऑर्डर कैंसिल मत करो।',
  ]) {
    const req = orderRequest(negated);
    assert.ok(req && 'question' in req, `Expected safe clarification for: ${negated}`);
  }
});

test('checkout consent classifier strictly accepts unconditional approvals and rejects unsafe phrases', () => {
  // Valid unconditional approvals
  for (const ok of [
    'yes', 'confirm', 'place this order',
    'Haan, order kar do.', 'Haan confirm karo', 'Order place kar do.',
    'हाँ, ऑर्डर कर दो।', 'हाँ कन्फर्म करो।', 'ऑर्डर कर दो।',
  ]) {
    assert.equal(interpretConsent(ok), 'approve', `Expected approve for: ${ok}`);
  }

  // Valid unconditional rejections
  for (const rej of [
    'no', 'reject', 'do not place the order',
    'Nahi, order mat karo.', 'Abhi order nahi karna.', 'Confirm mat karo.',
    'नहीं, ऑर्डर मत करो।', 'अभी ऑर्डर मत करना।',
  ]) {
    assert.equal(interpretConsent(rej), 'reject', `Expected reject for: ${rej}`);
  }

  // Everything conditional, combined, quoted, questioning, hesitant, zero-width, or repeated MUST return 'clarify'
  for (const ambiguous of [
    'Haan, lekin pehle quantity badhao.',
    'Haan, lekin order mat karna.',
    'Haan, agar 300 se kam hai.',
    'Agar peanut nahi hai toh order kar do.',
    'Agar 300 se kam hai toh order kar do.',
    'Order karna hai kya?',
    'Order kar du?',
    'Kya order karna hai?',
    'Haan, par peanut nahi hona chahiye.',
    'Haan, but no peanuts.',
    'Usne bola haan order kar do.',
    'Haan haan confirm confirm.',
    'Haan, order kar do...',
    'Haan\u200B, order kar do',
    'Haan, order kar do!!',
    'हाँ, लेकिन पहले एक और जोड़ो।',
    'हाँ, लेकिन अभी ऑर्डर मत करना।',
    'अगर ३०० से कम है तो ऑर्डर कर दो।',
    'क्या ऑर्डर कर दूँ?',
    '"हाँ, ऑर्डर कर दो"',
    '"haan order kar do"',
    'Haan haan order kar do',
    'Yes, and also add one more',
    'Yes if it is under 300',
    'Haan?',
  ]) {
    assert.equal(interpretConsent(ambiguous), 'clarify', `Expected clarify for: ${ambiguous}`);
  }

  // Preview request never equals consent
  assert.equal(wantsPreview('preview dikhao'), true);
  assert.equal(wantsPreview('Haan, order kar do.'), false);
});

test('voice speech output locale picks hi-IN for Devanagari text and preserves user locale otherwise', () => {
  assert.equal(resolveSpeechOutputLocale('आपके लिए ये विकल्प उपलब्ध हैं।', 'en-IN'), 'hi-IN');
  assert.equal(resolveSpeechOutputLocale('Your cart totals ₹320.', 'en-IN'), 'en-IN');
  assert.equal(resolveSpeechOutputLocale('Aapka cart ₹320 ka hai.', 'hi-IN'), 'hi-IN');
  assert.equal(resolveSpeechOutputLocale('Aapka cart ₹320 ka hai.', 'en-IN'), 'en-IN');
});

test('multilingual hunger requests route as general recommendations rather than literal dish queries', () => {
  for (const phrase of [
    'bhuk lag rahi hai bhai',
    'bhookh lagi hai',
    'bahut bhukh lag rahi hai yaar',
    'khana khana hai',
    'pet khali hai',
    'I am hungry',
    "I'm very hungry",
    'feeling hungry',
    'starving',
    'भूख लग रही है भाई',
    'मुझे भूख लगी है।',
  ]) {
    assert.equal(hungerRequest(phrase), true, `Expected hungerRequest true for: ${phrase}`);
    assert.equal(requestedDish(phrase), undefined, `Expected no literal dish for: ${phrase}`);
    assert.equal(discoveryReply(phrase, true), undefined, `Expected discoveryReply ignored for: ${phrase}`);
  }
  assert.equal(detectResponseLanguage('bhuk lag rahi hai bhai'), 'hinglish');
  assert.equal(detectResponseLanguage('भूख लग रही है भाई'), 'hi');

  // Negative / unrelated checks
  for (const nonHunger of ['bhuk nahi hai', 'add dosa', 'show me biryani', 'cancel my order', 'biryani']) {
    assert.equal(hungerRequest(nonHunger), false, `Expected hungerRequest false for: ${nonHunger}`);
  }
});

test('multilingual dietary intent handles non-veg requests without leaking literal queries or overriding negations', () => {
  for (const phrase of [
    'non veg khana hai',
    'non-veg khana hai',
    'non-veg food',
    'I want non-veg',
    'show me non veg food',
    'नॉन वेज खाना है',
    'मांसाहारी खाना चाहिए',
  ]) {
    assert.equal(wantsNonVeg(phrase), true, `Expected wantsNonVeg true for: ${phrase}`);
    assert.equal(requestedDish(phrase), undefined, `Expected no literal dish for: ${phrase}`);
  }
  assert.equal(detectResponseLanguage('non veg khana hai'), 'hinglish');
  assert.equal(simpleCourseRequest('non veg khana hai'), 'meal');
  assert.equal(simpleCourseRequest('veg khana hai'), 'meal');
  assert.equal(simpleCourseRequest('non-veg food'), 'meal');
  assert.equal(categoryTerm('meal', 'non-veg'), undefined);
  assert.equal(categoryTerm('meal', 'non veg'), undefined);
  assert.equal(categoryTerm('meal', 'chicken tikka'), 'chicken tikka');

  // Negated or veg/jain requests MUST never trigger wantsNonVeg
  for (const notNonVeg of ['non-veg nahi chahiye', 'no non-veg', 'without non-veg', 'veg khana hai', 'jain khana hai', 'नॉन वेज नहीं चाहिए']) {
    assert.equal(wantsNonVeg(notNonVeg), false, `Expected wantsNonVeg false for: ${notNonVeg}`);
  }
});

test('alternative dish intent splits A or/ya B choices and maps Hindi/Hinglish food synonyms safely', () => {
  assert.deepEqual(alternativeDishTerms('mutton ya fish ki item hai kya'), ['mutton', 'fish']);
  assert.deepEqual(alternativeDishTerms('Do you have paneer or mushroom?'), ['paneer', 'mushroom']);
  assert.deepEqual(alternativeDishTerms('biryani ya pulao milega kya'), ['biryani', 'pulao']);
  assert.deepEqual(alternativeDishTerms('पनीर या मशरूम है क्या'), ['paneer', 'mushroom']);
  assert.deepEqual(alternativeDishTerms('gosht ya machli'), ['mutton', 'fish']);
  assert.equal(normalizeFoodTerm('मटन'), 'mutton');
  assert.equal(normalizeFoodTerm('मछली'), 'fish');

  // Allergies, negations, mutations, and orders must never parse as food alternatives
  assert.equal(alternativeDishTerms('peanut or dairy allergy'), undefined);
  assert.equal(alternativeDishTerms('mutton ya fish nahi chahiye'), undefined);
  assert.equal(alternativeDishTerms('anything except chicken or mutton'), undefined);
  assert.equal(alternativeDishTerms('add biryani or pulao'), undefined);
  assert.equal(alternativeDishTerms('cancel or track my order'), undefined);

  // Shared modifiers are stripped from alternatives and captured separately as constraints
  assert.deepEqual(alternativeDishTerms('Chicken ya mutton mein kuch spicy hai?'), ['chicken', 'mutton']);
  assert.deepEqual(alternativeDishTerms('Fish or prawns under 400'), ['fish', 'prawns']);
  assert.deepEqual(alternativeDishTerms('पनीर या मशरूम में कुछ तीखा।'), ['paneer', 'mushroom']);
  assert.equal(shoppingFromText('Chicken ya mutton mein kuch spicy hai?', {}).min_spice, 3);
  assert.equal(shoppingFromText('Fish or prawns under 400', {}).discovery_budget, 400);
});

test('P17 Fix 07: ordinal selection, contextual quantity, basket queries, checkout routing, and task resets', () => {
  // Ordinals & references
  assert.deepEqual(mutationIntent('Add the first one.'), { kind: 'add', name: '', count: 1, suggested: true, ordinal: 1 });
  assert.deepEqual(mutationIntent('Add the second dish'), { kind: 'add', name: '', count: 1, suggested: true, ordinal: 2 });
  assert.deepEqual(mutationIntent('Pehla wala add karo'), { kind: 'add', name: '', count: 1, suggested: true, ordinal: 1 });
  assert.deepEqual(mutationIntent('Doosra wala basket mein daal do'), { kind: 'add', name: '', count: 1, suggested: true, ordinal: 2 });
  assert.deepEqual(mutationIntent('Add the cheaper one'), { kind: 'add', name: '__cheapest__', count: 1, suggested: true });

  // Contextual quantity: set vs increment
  assert.deepEqual(mutationIntent('Actually, make it two.'), { kind: 'set', name: undefined, count: 2 });
  assert.deepEqual(mutationIntent('Make that three'), { kind: 'set', name: undefined, count: 3 });
  assert.deepEqual(mutationIntent('Reduce it to one'), { kind: 'set', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Do kar do'), { kind: 'set', name: undefined, count: 2 });
  assert.deepEqual(mutationIntent('Add one more'), { kind: 'increment', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Add two more'), { kind: 'increment', name: undefined, count: 2 });

  // Basket queries (never confused with add mutations)
  assert.equal(basketQuery('Maine kya add kiya hai?'), 'contents');
  assert.equal(basketQuery('What is in my basket?'), 'contents');
  assert.equal(basketQuery('Kitne paise hue?'), 'total');
  assert.equal(basketQuery('How much is my basket?'), 'total');
  assert.equal(mutationIntent('Maine kya add kiya hai?'), undefined);

  // Natural checkout initiation vs confirmation without preview
  assert.equal(wantsPreview('Chalo order karte hain'), true);
  assert.equal(wantsPreview("Let's order"), true);
  assert.equal(wantsPreview('Ab mangwa lete hain'), true);
  assert.equal(wantsPreview('मेरा ऑर्डर कर दो।'), true);
  assert.equal(looksLikeConfirmation('Yes, confirm my order.'), true);
  assert.equal(looksLikeConfirmation('Haan, order confirm karo'), true);
  assert.equal(looksLikeConfirmation('Show me chicken dishes'), false);

  // Preferred diet persists across refinements without overriding hard restrictions
  const step1 = shoppingFromText('Bhai kuch nonveg khana hai.', {});
  assert.equal(step1.preferred_diet, 'nonveg');
  const step2 = shoppingFromText('300 ke andar kuch dikhao.', step1);
  assert.equal(step2.preferred_diet, 'nonveg');
  assert.equal(step2.discovery_budget, 300);
  const step3 = shoppingFromText('Actually veg today', step2);
  assert.equal(step3.preferred_diet, undefined);
  assert.equal(step3.diet, 'veg');

  // Task reset & clear temporary budget (never silently drops explicit total_limit)
  assert.equal(isTaskReset("Let's start over"), true);
  assert.equal(isClearBudget('Forget the budget'), true);
  assert.equal(isClearBudget('Forget the discovery budget'), true);
  assert.deepEqual(shoppingFromText('Forget the discovery budget', { discovery_budget: 300, total_limit: 500, allergens: ['peanut'] }), {
    total_limit: 500,
    allergens: ['peanut'],
  });
  assert.deepEqual(shoppingFromText('Forget the total budget', { discovery_budget: 300, total_limit: 500, allergens: ['peanut'] }), {
    allergens: ['peanut'],
  });

  // P17 Fix 07-R: Hinglish interrogatives & English non-false-positives
  for (const hi of ['Kitne paise hue?', 'Kitna hua?', 'Mera bill kitna hai?', 'Ab kitni der lagegi?', 'Kya kya liya maine?']) {
    assert.equal(detectResponseLanguage(hi), 'hinglish', `Expected hinglish for: ${hi}`);
  }
  for (const en of ['Show me chicken biryani', 'I want paneer butter masala', 'How much is it?', 'What is my total?']) {
    assert.equal(detectResponseLanguage(en), 'en', `Expected en for: ${en}`);
  }

  // P17 Fix 07-R: questions, hypotheticals, and negations must never trigger mutations
  for (const safe of [
    "Don't add anything yet.",
    'I was thinking of adding two.',
    'Should I add another one?',
    'How much would two cost?',
    "Can you tell me what's already in my basket?",
  ]) {
    assert.equal(mutationIntent(safe), undefined, `Expected no mutation for: ${safe}`);
  }

  // P17 Fix 07-R: lastSuggestions safety boundaries
  const card = { id: 'D0002', restaurant_id: 'R001', restaurant_name: 'Chaat Hub 1', name: 'Chettinad Chicken', price: 286, eta_minutes: 43 };
  assert.deepEqual(lastSuggestions([
    { message: 'non veg', receipt: [{ type: 'suggestions', dishes: [card] }] },
    { message: 'Kitne paise hue?', receipt: [{ type: 'assistant', text: 'Total ₹286' }] },
  ]), [card]);
  assert.deepEqual(lastSuggestions([
    { message: 'non veg', receipt: [{ type: 'suggestions', dishes: [card] }] },
    { message: 'mutton', receipt: [{ type: 'suggestions', dishes: [] }] },
  ]), []);
  assert.deepEqual(lastSuggestions([
    { message: 'non veg', receipt: [{ type: 'suggestions', dishes: [card] }] },
    { message: "Let's start over", receipt: [{ type: 'assistant', text: 'Reset!' }] },
  ]), []);
  assert.deepEqual(lastSuggestions([
    { message: 'non veg', receipt: [{ type: 'suggestions', dishes: [card] }] },
    { message: 'Confirm.', receipt: [{ type: 'order', order: {} as never }] },
  ]), []);
});

test('P17 Fix 08: price direction, ingredient exclusion, contextual deltas, ETA, advice, comparison, qualitative, and alternatives', () => {
  // Failure A: soft ingredient exclusion without dropping non-veg preference
  const s1 = shoppingFromText('Bhai aaj kuch spicy nonveg khane ka mann hai.', {});
  assert.equal(s1.preferred_diet, 'nonveg');
  assert.equal(s1.min_spice, 3);
  const s2 = shoppingFromText('Anything similar but without rice?', s1);
  assert.equal(s2.preferred_diet, 'nonveg');
  assert.deepEqual(s2.exclude_ingredients, ['rice']);
  assert.equal(categoryTerm(undefined, 'nonveg'), undefined);
  assert.equal(categoryTerm('meal', 'non-veg'), undefined);

  // Failure B: price direction (above/min, below/max, range, around) without erasing total_limit
  const above = shoppingFromText('300 se upar ka dikhao.', { discovery_budget: 250, total_limit: 900 });
  assert.equal(above.min_dish_price, 300);
  assert.equal(above.min_price_exclusive, true);
  assert.equal(above.discovery_budget, undefined);
  assert.equal(above.total_limit, 900);

  const atLeast = shoppingFromText('at least ₹300', {});
  assert.equal(atLeast.min_dish_price, 300);
  assert.equal(atLeast.min_price_exclusive, false);

  const range = shoppingFromText('between 200 and 400', {});
  assert.equal(range.min_dish_price, 200);
  assert.equal(range.max_dish_price, 400);

  const around = shoppingFromText('around 300', {});
  assert.equal(around.min_dish_price, 240);
  assert.equal(around.max_dish_price, 360);

  const below = shoppingFromText('300 ke neeche', { min_dish_price: 350 });
  assert.equal(below.max_dish_price, 300);
  assert.equal(below.max_price_exclusive, true);
  assert.equal(below.min_dish_price, undefined);

  // Failure C: recommendation & fastest advice
  assert.equal(recommendationAdviceRequest('Inme se tum kya recommend karoge?'), 'best');
  assert.equal(recommendationAdviceRequest('Isme sabse jaldi kya aa jayega?'), 'fastest');
  assert.equal(recommendationAdviceRequest('Which one should I pick?'), 'best');

  // Failure D: contextual cart delta & corrective absolute set
  assert.deepEqual(mutationIntent('Ek aur daal do.'), { kind: 'increment', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('jo cart me hai use fir se dalo'), { kind: 'increment', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Add another'), { kind: 'increment', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Remove one'), { kind: 'decrement', name: undefined, count: 1 });
  assert.deepEqual(mutationIntent('Nahi, total do hi rakho.'), { kind: 'set', name: undefined, count: 2 });

  // Failure E: ETA / delivery intent routes to track_order, not basket total
  assert.equal(orderRequest('Kitni der lagegi?') && 'tool' in orderRequest('Kitni der lagegi?')! && (orderRequest('Kitni der lagegi?') as { tool: string }).tool, 'track_order');
  assert.equal(orderRequest('How long will it take?') && 'tool' in orderRequest('How long will it take?')! && (orderRequest('How long will it take?') as { tool: string }).tool, 'track_order');
  assert.equal(basketQuery('Kitni der lagegi?'), undefined);

  // Failure F: qualitative cravings
  assert.equal(qualitativeCravingTerms('Kuch halka sa khana hai, zyada oily nahi.')?.kind, 'light');
  assert.equal(qualitativeCravingTerms("I haven't eaten anything since morning. What should I get?")?.kind, 'filling');

  // Failure G: 2-dish comparison
  assert.deepEqual(comparisonTerms("I'm confused between two dishes idli and dosa. Help me decide."), ['idli', 'dosa']);
  assert.deepEqual(comparisonTerms('Compare paneer and chicken'), ['paneer', 'chicken']);
  assert.deepEqual(comparisonTerms('idli vs dosa'), ['idli', 'dosa']);

  // Failure H: different from previous
  assert.equal(differentFromPrevious('Can you suggest something different from what you showed earlier?'), true);
  assert.equal(differentFromPrevious('Kuch alag options dikhao'), true);
});

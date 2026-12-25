import type { CartGuard } from '../../shared/genie-cart.ts';
import type { GenieEvent } from '../../shared/genie.ts';
import { orderId } from '../../shared/checkout.ts';
import type { McpInput, McpOutput, McpToolName } from '../../shared/mcp.ts';
import { isTaskReset, normalized, type MutationIntent, type ResponseLanguage } from './language.ts';
import type { ReplaceCriterion, SelectionCriterion } from './intent.ts';
import type { ProposedAction } from './provider.ts';
import type { shoppingPolicy } from './shopping.ts';

export type Call = <Name extends McpToolName>(name: Name, args: McpInput<Name>, guard?: CartGuard) => Promise<McpOutput<Name>>;
type Cart = McpOutput<'view_cart'>;
type Dish = Cart['items'][number]['dish'];
type Policy = ReturnType<typeof shoppingPolicy>;
type History = { message?: string; receipt: GenieEvent[] | null }[];
export const cartItemQuestion = 'Which cart item do you mean? Send its name or dish ID.';

export function ownedOrderReference(reference: string, history: History, latest = false) {
  if (reference) return orderId.safeParse(reference).data;
  const candidates = new Set<string>();
  for (const turn of [...history].reverse()) {
    const order = turn.receipt?.find(event => event.type === 'order');
    if (order) {
      if (latest) return order.order.id;
      candidates.add(order.order.id);
    }
  }
  if (candidates.size === 1) return candidates.values().next().value;
}

function matches(name: string, dish: Pick<Dish, 'id' | 'name'>) {
  const key = normalized(name.replace(/^(?:the|a|an) /i, ''));
  return key === normalized(dish.id) || key === normalized(dish.name);
}

function nameContains(name: string, actual: string) {
  const key = normalized(name.replace(/^(?:the|a|an) /i, '')).replace(/ (?:dish|item|option)$/, '');
  return key.length > 0 && ` ${normalized(actual)} `.includes(` ${key} `);
}

/**
 * Find the most recent contextually relevant ordered recommendation snapshot across settled turns.
 * Survives non-discovery queries (e.g. basket total checks or clarifications), but stops immediately
 * at a task reset, an empty discovery result, or a completed order so stale recommendations cannot
 * be silently selected.
 */
export function lastSuggestions(history: History) {
  for (const turn of [...history].reverse()) {
    if (turn.message && isTaskReset(turn.message)) return [];
    if (!turn.receipt) continue;
    if (turn.receipt.some(entry => entry.type === 'order')) return [];
    const found = turn.receipt.find(entry => entry.type === 'suggestions');
    if (found) return found.dishes;
  }
  return [];
}

/**
 * Produce a natural, grounded, language-matched acknowledgement after every settled
 * cart mutation. Never exposes internal dish IDs or claims unverified results.
 */
export function describeCartMutation(
  lang: ResponseLanguage,
  action: Exclude<ProposedAction, { type: 'cancel' }>,
  afterCart: Cart
): string {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  if (action.type === 'edit' && action.args.action === 'clear') {
    return t(
      'Your basket is empty now.',
      'Aapka basket ab khali hai.',
      'आपका बास्केट अब खाली है।'
    );
  }
  if (action.type === 'edit' && action.args.action === 'set_quantity' && action.args.quantity === 0) {
    return afterCart.items.length === 0
      ? t('Removed that item. Your basket is empty now.', 'Item hata diya. Ab basket khali hai.', 'आइटम हटा दिया। अब बास्केट खाली है।')
      : t(`Removed that item. Your basket total is ₹${afterCart.total}.`, `Item hata diya. Ab basket ka total ₹${afterCart.total} hai.`, `आइटम हटा दिया। अब बास्केट का कुल अमाउंट ₹${afterCart.total} है।`);
  }
  const targetId = action.type === 'add'
    ? action.args.dish_id
    : action.args.action === 'replace'
      ? action.args.replacement_dish_id
      : action.args.action === 'set_quantity'
        ? action.args.dish_id
        : undefined;
  const line = afterCart.items.find(item => item.dish.id === targetId);
  const dishName = line?.dish.name ?? 'your item';
  const qty = line?.quantity ?? (action.type === 'add' ? action.args.quantity : 1);
  if (action.type === 'add') {
    return t(
      `Added ${action.args.quantity} × ${dishName} to your basket. Total is ₹${afterCart.total}.`,
      `${action.args.quantity} × ${dishName} basket mein add ho gaya! Total ₹${afterCart.total} hai.`,
      `${action.args.quantity} × ${dishName} बास्केट में जोड़ दिया गया है। कुल अमाउंट ₹${afterCart.total} है।`
    );
  }
  if (action.type === 'edit' && action.args.action === 'replace') {
    return t(
      `Swapped to ${qty} × ${dishName}. Your basket total is ₹${afterCart.total}.`,
      `${qty} × ${dishName} se replace kar diya. Total ₹${afterCart.total} hai.`,
      `${qty} × ${dishName} से बदल दिया गया है। कुल अमाउंट ₹${afterCart.total} है।`
    );
  }
  return t(
    `Done! You now have ${qty} × ${dishName}. Basket total is ₹${afterCart.total}.`,
    `Ho gaya! Ab ${qty} × ${dishName} hai. Total ₹${afterCart.total} hai.`,
    `हो गया! अब ${qty} × ${dishName} है। कुल अमाउंट ₹${afterCart.total} है।`
  );
}

export type GroundedSuggestion = {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  name: string;
  price: number;
  eta_minutes: number;
  rating: number;
  spice_level: number;
};

/**
 * Fetch authoritative rating and spice_level metadata via real MCP get_menu calls
 * (deduplicated per restaurant, capped at 3 restaurants) so recommendation comparisons
 * and delegated selections rest strictly on live catalogue facts.
 */
export async function fetchGroundedOptionDetails(
  suggestions: readonly { id: string; restaurant_id: string; restaurant_name: string; name: string; price: number; eta_minutes: number }[],
  call: Call,
  policy: Policy
): Promise<GroundedSuggestion[]> {
  if (suggestions.length === 0) return [];
  const restaurantIds = [...new Set(suggestions.map(s => s.restaurant_id))].slice(0, 3);
  const dishMap = new Map<string, { price: number; eta_minutes: number; rating: number; spice_level: number }>();
  for (const restaurant_id of restaurantIds) {
    try {
      const menu = await call('get_menu', { restaurant_id, ...policy.filters, budget: policy.budgetOverride });
      for (const dish of menu.dishes) {
        dishMap.set(dish.id, {
          price: dish.price,
          eta_minutes: dish.eta_minutes,
          rating: dish.rating,
          spice_level: dish.spice_level,
        });
      }
    } catch {
      // Closed or ineligible restaurant: omit from selectable candidates.
    }
  }
  const results: GroundedSuggestion[] = [];
  for (const item of suggestions) {
    const live = dishMap.get(item.id);
    if (!live) continue;
    results.push({ ...item, ...live });
  }
  return results;
}

/**
 * Rank grounded options transparently by the requested criterion.
 * Uses only verifiable catalogue fields (price, rating, eta_minutes).
 */
export function rankGroundedOptions(
  options: readonly GroundedSuggestion[],
  criterion: SelectionCriterion
): GroundedSuggestion[] {
  const copy = [...options];
  if (criterion === 'cheapest') {
    return copy.sort((a, b) => a.price - b.price || b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  }
  if (criterion === 'fastest') {
    return copy.sort((a, b) => a.eta_minutes - b.eta_minutes || a.price - b.price || b.rating - a.rating);
  }
  if (criterion === 'best_value') {
    const minPrice = Math.min(...copy.map(o => o.price));
    const minEta = Math.min(...copy.map(o => o.eta_minutes));
    // Transparent composite score strictly from available catalogue facts (no invented portion sizes):
    // 50% rating, 35% price competitiveness, 15% delivery speed.
    const score = (o: GroundedSuggestion) =>
      (o.rating / 5) * 0.5 +
      (minPrice / Math.max(o.price, 1)) * 0.35 +
      (minEta / Math.max(o.eta_minutes, 1)) * 0.15;
    return copy.sort((a, b) => score(b) - score(a) || a.price - b.price || b.rating - a.rating);
  }
  // 'best': highest rating, then lowest price, then fastest ETA.
  return copy.sort((a, b) => b.rating - a.rating || a.price - b.price || a.eta_minutes - b.eta_minutes);
}

/**
 * Build a grounded, transparent comparison explanation of displayed options.
 * Clearly discloses when portion size / calories are not present in the catalogue.
 */
export function describeOptionComparison(
  lang: ResponseLanguage,
  ranked: readonly GroundedSuggestion[],
  criterion: SelectionCriterion
): string {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  const top = ranked[0];
  const rest = ranked.slice(1, 3);
  if (criterion === 'fastest') {
    const compare = rest.length
      ? t(
        ` (vs ${rest.map(o => `${o.name} ~${o.eta_minutes} min, ₹${o.price}`).join('; ')})`,
        ` (${rest.map(o => `${o.name} ~${o.eta_minutes} min, ₹${o.price}`).join('; ')} ke muqable)`,
        ` (${rest.map(o => `${o.name} ~${o.eta_minutes} मिनट, ₹${o.price}`).join('; ')} की तुलना में)`
      )
      : '';
    return t(
      `${top.name} from ${top.restaurant_name} is the fastest at ~${top.eta_minutes} min (₹${top.price}, rating ${top.rating})${compare}.`,
      `${top.restaurant_name} ka ${top.name} sabse jaldi aayega (~${top.eta_minutes} min, ₹${top.price}, rating ${top.rating})${compare}.`,
      `${top.restaurant_name} का ${top.name} सबसे जल्दी आएगा (~${top.eta_minutes} मिनट, ₹${top.price}, रेटिंग ${top.rating})${compare}।`
    );
  }
  if (criterion === 'cheapest') {
    const compare = rest.length
      ? t(
        ` (vs ${rest.map(o => `${o.name} ₹${o.price}`).join('; ')})`,
        ` (${rest.map(o => `${o.name} ₹${o.price}`).join('; ')} ke muqable)`,
        ` (${rest.map(o => `${o.name} ₹${o.price}`).join('; ')} की तुलना में)`
      )
      : '';
    return t(
      `${top.name} from ${top.restaurant_name} is the lowest-priced option at ₹${top.price} (rating ${top.rating}, ~${top.eta_minutes} min)${compare}.`,
      `${top.restaurant_name} ka ${top.name} sabse sasta option hai — ₹${top.price} (rating ${top.rating}, ~${top.eta_minutes} min)${compare}.`,
      `${top.restaurant_name} का ${top.name} सबसे कम कीमत वाला विकल्प है — ₹${top.price} (रेटिंग ${top.rating}, ~${top.eta_minutes} मिनट)${compare}।`
    );
  }
  if (criterion === 'best_value') {
    const summaryList = ranked.slice(0, 3)
      .map(o => `${o.name} (₹${o.price}, rating ${o.rating}, ~${o.eta_minutes} min)`)
      .join(' · ');
    const cheapest = [...ranked].sort((a, b) => a.price - b.price)[0];
    const highestRated = [...ranked].sort((a, b) => b.rating - a.rating)[0];
    const tradeoff = cheapest.id !== highestRated.id
      ? t(
        ` Trade-off: ${cheapest.name} is cheapest (₹${cheapest.price}), while ${highestRated.name} is highest-rated (${highestRated.rating}).`,
        ` Trade-off: ${cheapest.name} sabse sasta hai (₹${cheapest.price}), aur ${highestRated.name} ki rating sabse zyada hai (${highestRated.rating}).`,
        ` अंतर: ${cheapest.name} सबसे सस्ता है (₹${cheapest.price}), जबकि ${highestRated.name} की रेटिंग सबसे ज़्यादा है (${highestRated.rating})।`
      )
      : '';
    return t(
      `Based on price, rating, and ETA (portion size is not listed in the catalogue), ${top.name} from ${top.restaurant_name} looks like the strongest value: ${summaryList}.${tradeoff}`,
      `Price, rating, aur ETA ke basis par (portion size dataset mein nahi hai), ${top.restaurant_name} ka ${top.name} best value lagta hai: ${summaryList}.${tradeoff}`,
      `कीमत, रेटिंग और ETA के आधार पर (सर्विंग साइज़ डेटासेट में उपलब्ध नहीं है), ${top.restaurant_name} का ${top.name} सबसे अच्छा विकल्प लगता है: ${summaryList}।${tradeoff}`
    );
  }
  // 'best'
  const summaryList = rest.length
    ? t(
      ` Compared to ${rest.map(o => `${o.name} (${o.rating}, ₹${o.price}, ~${o.eta_minutes} min)`).join(' and ')}.`,
      ` (${rest.map(o => `${o.name}: ${o.rating}, ₹${o.price}, ~${o.eta_minutes} min`).join(' aur ')} ke muqable).`,
      ` (${rest.map(o => `${o.name}: ${o.rating}, ₹${o.price}, ~${o.eta_minutes} मिनट`).join(' और ')} की तुलना में)।`
    )
    : '';
  return t(
    `Based on rating, price, and ETA, I’d pick ${top.name} from ${top.restaurant_name} (rating ${top.rating}, ₹${top.price}, ~${top.eta_minutes} min).${summaryList}`,
    `Rating, price aur ETA ke hisaab se ${top.restaurant_name} ka ${top.name} best choice hai (rating ${top.rating}, ₹${top.price}, ~${top.eta_minutes} min).${summaryList}`,
    `रेटिंग, कीमत और ETA के आधार पर ${top.restaurant_name} का ${top.name} सबसे अच्छा विकल्प है (रेटिंग ${top.rating}, ₹${top.price}, ~${top.eta_minutes} मिनट)।${summaryList}`
  );
}

/** Format authoritative basket state into grounded prose (never drops item names on a contents query). */
export function formatBasketSummary(lang: ResponseLanguage, cart: Cart, mode: 'contents' | 'total'): string {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  if (cart.items.length === 0) {
    return t(
      'Your basket is empty right now. Tell me what you’re craving and I’ll find some options!',
      'Aapka basket abhi khali hai. Batao kya khane ka mann hai, badhiya options dhoondh deta hoon!',
      'आपका बास्केट अभी खाली है। बताएं आप क्या खाना चाहते हैं, मैं विकल्प ढूंढ देता हूँ!'
    );
  }
  if (mode === 'total') {
    return t(
      `Your basket total is ₹${cart.total}.`,
      `Aapke basket ka total ₹${cart.total} hai.`,
      `आपके बास्केट का कुल अमाउंट ₹${cart.total} है।`
    );
  }
  const summary = cart.items.map(item => `${item.quantity} × ${item.dish.name}`).join(', ');
  return t(
    `You have ${summary} in your basket. Total is ₹${cart.total}.`,
    `Aapke basket mein ${summary} hai. Total ₹${cart.total} hai.`,
    `आपके बास्केट में ${summary} है। कुल अमाउंट ₹${cart.total} है।`
  );
}

/**
 * Compute an authoritative, read-only hypothetical cost estimate using live MCP
 * prices (never model arithmetic). Does NOT mutate the basket or create a preview.
 */
export async function computeHypotheticalEstimate(
  quantity: number,
  itemName: string | undefined,
  history: History,
  call: Call,
  policy: Policy,
  lang: ResponseLanguage
): Promise<{ text: string } | { question: string }> {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  const cart = await call('view_cart', {});
  let unitPrice: number | undefined;
  let dishName: string | undefined;

  if (itemName) {
    const line = cart.items.find(l => matches(itemName, l.dish) || nameContains(itemName, l.dish.name));
    if (line) {
      unitPrice = line.dish.price;
      dishName = line.dish.name;
    } else {
      const sug = lastSuggestions(history).find(d => matches(itemName, d) || nameContains(itemName, d.name));
      if (sug) {
        unitPrice = sug.price;
        dishName = sug.name;
      }
    }
  } else if (cart.items.length === 1) {
    unitPrice = cart.items[0].dish.price;
    dishName = cart.items[0].dish.name;
  } else if (cart.items.length === 0) {
    const sug = lastSuggestions(history);
    if (sug.length === 1) {
      unitPrice = sug[0].price;
      dishName = sug[0].name;
    }
  }

  if (unitPrice === undefined || !dishName) {
    return {
      question: cart.items.length > 1
        ? t(
          `Which item should I calculate ${quantity} of (${cart.items.map(i => i.dish.name).join(', ')})?`,
          `${quantity} ke liye kaunsa item calculate karoon (${cart.items.map(i => i.dish.name).join(', ')})?`,
          `${quantity} के लिए किस आइटम का हिसाब लगाऊँ (${cart.items.map(i => i.dish.name).join(', ')})?`
        )
        : t(
          'Which dish should I calculate the cost for?',
          'Kaunsi dish ka estimate nikaaloon?',
          'किस डिश का अनुमान लगाऊँ?'
        ),
    };
  }

  const total = quantity * unitPrice;
  const ceiling = policy.rules.ceiling;
  const budgetNote = ceiling !== undefined
    ? total > ceiling
      ? t(
        ` That would exceed your ₹${ceiling} spending limit by ₹${total - ceiling}.`,
        ` Ye aapki ₹${ceiling} limit se ₹${total - ceiling} zyada hoga.`,
        ` यह आपकी ₹${ceiling} की सीमा से ₹${total - ceiling} अधिक होगा।`
      )
      : t(
        ` That fits within your ₹${ceiling} spending limit.`,
        ` Ye aapki ₹${ceiling} limit ke andar hai.`,
        ` यह आपकी ₹${ceiling} की सीमा के अंदर है।`
      )
    : '';
  const highValueNote = total > 2000
    ? t(
      ' Because it is over ₹2,000, placing that order would also require two separate confirmation steps.',
      ' ₹2,000 se upar hone ki wajah se iske liye do alag confirmation steps lagte hain.',
      ' ₹2,000 से अधिक होने के कारण इसके लिए दो अलग पुष्टि चरण लगेंगे।'
    )
    : '';
  return {
    text: t(
      `${quantity} × ${dishName} (₹${unitPrice} each) would total ₹${total}.${budgetNote}${highValueNote} I haven’t changed your basket or created an order preview.`,
      `${quantity} × ${dishName} (₹${unitPrice} har ek) ka total ₹${total} hoga.${budgetNote}${highValueNote} Maine aapka basket nahi badla hai aur koi order preview bhi nahi banaya hai.`,
      `${quantity} × ${dishName} (₹${unitPrice} प्रत्येक) का कुल अमाउंट ₹${total} होगा।${budgetNote}${highValueNote} मैंने आपका बास्केट नहीं बदला है और कोई ऑर्डर प्रीव्यू नहीं बनाया है।`
    ),
  };
}

/**
 * Resolve a relative same-restaurant replacement (cheaper, less spicy, spicier)
 * strictly via MCP get_menu under active diet, allergen, and budget rules.
 * Never clears the cart or switches restaurants.
 */
export async function resolveRelativeReplacement(
  targetName: string | undefined,
  criterion: ReplaceCriterion,
  call: Call,
  policy: Policy,
  lang: ResponseLanguage
): Promise<
  | { kind: 'action'; cart: Cart; action: Exclude<ProposedAction, { type: 'cancel' }>; reason: string }
  | { kind: 'clarify'; question: string; options?: { id: string; restaurant_id: string; restaurant_name: string; name: string; price: number; eta_minutes: number }[] }
> {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  const cart = await call('view_cart', {});
  if (cart.items.length === 0 || !cart.restaurant_id) {
    return {
      kind: 'clarify',
      question: t(
        'Your basket is empty right now — what would you like me to add?',
        'Aapka basket abhi khali hai. Batao kya add karna hai?',
        'आपका बास्केट अभी खाली है। बताएं क्या जोड़ना है?'
      ),
    };
  }
  const lines = targetName
    ? (() => {
        const exact = cart.items.filter(line => matches(targetName, line.dish));
        return exact.length ? exact : cart.items.filter(line => nameContains(targetName, line.dish.name));
      })()
    : cart.items;
  if (lines.length === 0) {
    return { kind: 'clarify', question: cartItemQuestion };
  }
  if (lines.length > 1) {
    const names = lines.map(l => l.dish.name).join(', ');
    return {
      kind: 'clarify',
      question: t(
        `Which item in your basket would you like to replace (${names})?`,
        `Basket mein se kaunsa item replace karna hai (${names})?`,
        `बास्केट में से कौन सा आइटम बदलना है (${names})?`
      ),
    };
  }
  const line = lines[0];
  const existingIds = new Set(cart.items.map(l => l.dish.id));
  const menu = await call('get_menu', {
    restaurant_id: cart.restaurant_id,
    ...policy.filters,
    ...(policy.rules.max_eta_minutes !== undefined ? { max_eta_minutes: policy.rules.max_eta_minutes } : {}),
    budget: policy.budgetOverride,
  });
  const eligible = menu.dishes.filter(dish => {
    if (existingIds.has(dish.id)) return false;
    if (policy.rules.max_eta_minutes !== undefined && dish.eta_minutes > policy.rules.max_eta_minutes) return false;
    if (criterion === 'cheaper' && !(dish.price < line.dish.price)) return false;
    if (criterion === 'less_spicy' && !(dish.spice_level < line.dish.spice_level)) return false;
    if (criterion === 'spicier' && !(dish.spice_level > line.dish.spice_level)) return false;
    const proposedLines = [...cart.items.filter(l => l.dish.id !== line.dish.id), { dish, quantity: line.quantity }];
    return !policy.check(proposedLines);
  });
  const sorted = criterion === 'cheaper'
    ? eligible.sort((a, b) => a.price - b.price || b.rating - a.rating || a.eta_minutes - b.eta_minutes)
    : criterion === 'less_spicy'
      ? eligible.sort((a, b) => a.spice_level - b.spice_level || a.price - b.price || b.rating - a.rating)
      : eligible.sort((a, b) => b.spice_level - a.spice_level || b.rating - a.rating || a.price - b.price);

  if (sorted.length === 0) {
    const label = criterion === 'cheaper'
      ? t('cheaper', 'sasta', 'सस्ता')
      : criterion === 'less_spicy'
        ? t('less spicy', 'kam teekha', 'कम तीखा')
        : t('spicier', 'zyada teekha', 'ज़्यादा तीखा');
    const ceilingNote = policy.rules.ceiling !== undefined
      ? t(
        ` (including your ₹${policy.rules.ceiling} total budget limit)`,
        ` (aapki ₹${policy.rules.ceiling} budget limit ke saath)`,
        ` (आपकी ₹${policy.rules.ceiling} कुल बजट सीमा के साथ)`
      )
      : '';
    return {
      kind: 'clarify',
      question: t(
        `I couldn’t find any eligible ${label} alternative to ${line.dish.name} at ${menu.restaurant.name} under your current restrictions${ceilingNote}. I’ve kept your basket unchanged — would you like to keep ${line.dish.name} or clear the basket to explore another restaurant?`,
        `${menu.restaurant.name} mein ${line.dish.name} se koi ${label} eligible option nahi mila${ceilingNote}. Maine basket waise hi rakha hai — kya ise rakhna hai ya doosre restaurant ke options dekhne hain?`,
        `${menu.restaurant.name} में ${line.dish.name} का कोई ${label} उपयुक्त विकल्प नहीं मिला${ceilingNote}। आपका बास्केट वैसा ही रखा है — क्या इसे रखना चाहते हैं या कोई और रेस्तरां देखना चाहेंगे?`
      ),
    };
  }
  if (sorted.length === 1) {
    const replacement = sorted[0];
    return {
      kind: 'action',
      cart,
      action: { type: 'edit', args: { action: 'replace', dish_id: line.dish.id, replacement_dish_id: replacement.id, quantity: line.quantity } },
      reason: t(
        `Replaced ${line.dish.name} (₹${line.dish.price}) with ${replacement.name} (₹${replacement.price}) from ${menu.restaurant.name}.`,
        `${line.dish.name} (₹${line.dish.price}) ko ${menu.restaurant.name} ke ${replacement.name} (₹${replacement.price}) se replace kar diya.`,
        `${line.dish.name} (₹${line.dish.price}) को ${menu.restaurant.name} के ${replacement.name} (₹${replacement.price}) से बदल दिया।`
      ),
    };
  }
  const top3 = sorted.slice(0, 3).map(dish => ({
    id: dish.id,
    restaurant_id: dish.restaurant_id,
    restaurant_name: menu.restaurant.name,
    name: dish.name,
    price: dish.price,
    eta_minutes: dish.eta_minutes,
  }));
  const label = criterion === 'cheaper'
    ? t('cheaper', 'saste', 'सस्ते')
    : criterion === 'less_spicy'
      ? t('less spicy', 'kam teekhe', 'कम तीखे')
      : t('spicier', 'zyada teekhe', 'ज़्यादा तीखे');
  return {
    kind: 'clarify',
    options: top3,
    question: t(
      `Here are ${top3.length} ${label} eligible alternatives to ${line.dish.name} (₹${line.dish.price}) from ${menu.restaurant.name}. Which one should I swap it with?`,
      `${menu.restaurant.name} se ${line.dish.name} (₹${line.dish.price}) ke ye ${top3.length} ${label} options hain. Kaunsa swap karoon?`,
      `${menu.restaurant.name} से ${line.dish.name} (₹${line.dish.price}) के ये ${top3.length} ${label} विकल्प हैं। इनमें से किससे बदलूँ?`
    ),
  };
}

export async function resolveAction(intent: Exclude<MutationIntent, { kind: 'cancel' }>, history: History, call: Call, policy: Policy):
  Promise<{ action: Exclude<ProposedAction, { type: 'cancel' }>; cart?: Cart; note?: string } | { question: string }> {
  const cart = await call('view_cart', {});
  if (intent.kind === 'clear') return { cart, action: { type: 'edit', args: { action: 'clear' } } };
  if (intent.kind === 'add') {
    const suggestions = lastSuggestions(history);
    let selectedSuggestion: (typeof suggestions)[number] | undefined;
    let referenceId: string | undefined;
    let note: string | undefined;
    if (intent.ordinal !== undefined) {
      if (suggestions.length === 0) {
        return { question: 'I don’t have a recent list of recommendations to pick from. Which dish should I add?' };
      }
      if (intent.ordinal < 1 || intent.ordinal > suggestions.length) {
        return { question: `I only showed ${suggestions.length} options. Pick one between 1 and ${suggestions.length}, or tell me the dish name.` };
      }
      selectedSuggestion = suggestions[intent.ordinal - 1];
      referenceId = selectedSuggestion.id;
    } else if (intent.suggested && intent.criterion) {
      if (suggestions.length === 0) {
        return { question: 'I don’t have a recent list of recommendations to pick from. Tell me what dish you’d like to find first!' };
      }
      const grounded = await fetchGroundedOptionDetails(suggestions, call, policy);
      if (grounded.length === 0) {
        return { question: 'None of the previously shown options are currently eligible under your restrictions. Would you like me to search again?' };
      }
      const ranked = rankGroundedOptions(grounded, intent.criterion);
      if (intent.criterion === 'cheapest' && ranked.length > 1 && ranked[0].price === ranked[1].price && ranked[0].rating === ranked[1].rating) {
        return { question: 'Two options share the lowest price and rating. Which one would you like?' };
      }
      if (intent.criterion === 'fastest' && ranked.length > 1 && ranked[0].eta_minutes === ranked[1].eta_minutes && ranked[0].price === ranked[1].price) {
        return { question: 'Two options share the fastest ETA and price. Which one would you like?' };
      }
      const chosen = ranked[0];
      selectedSuggestion = suggestions.find(s => s.id === chosen.id);
      referenceId = chosen.id;
      const criterionLabel = intent.criterion === 'cheapest'
        ? `lowest price at ₹${chosen.price}`
        : intent.criterion === 'fastest'
          ? `fastest ETA (~${chosen.eta_minutes} min)`
          : `rating ${chosen.rating}, ₹${chosen.price}, ~${chosen.eta_minutes} min`;
      note = `Picked ${chosen.name} from ${chosen.restaurant_name} (${criterionLabel}).`;
    } else if (intent.suggested && intent.name === '__cheapest__') {
      if (suggestions.length === 0) {
        return { question: 'I don’t have a recent list of recommendations to compare prices. Which dish should I add?' };
      }
      const sorted = [...suggestions].sort((a, b) => a.price - b.price);
      if (sorted.length > 1 && sorted[0].price === sorted[1].price) {
        return { question: 'Two options share the lowest price. Which one would you like?' };
      }
      selectedSuggestion = sorted[0];
      referenceId = selectedSuggestion.id;
    } else if (intent.suggested || /^(?:it|this|that|that one)$/.test(intent.name)) {
      const matched = suggestions.filter(dish => !intent.suggested || !intent.name || nameContains(intent.name, dish.name));
      if (matched.length !== 1) return { question: 'Which dish should I add? Send its name or pick a card.' };
      selectedSuggestion = matched[0];
      referenceId = selectedSuggestion.id;
    }

    // When picking a dish directly from a displayed recommendation snapshot, validate that exact
    // dish at its exact restaurant via MCP get_menu instead of a broad search whose ordering may differ.
    if (selectedSuggestion) {
      try {
        const menu = await call('get_menu', {
          restaurant_id: selectedSuggestion.restaurant_id,
          ...policy.filters,
          budget: policy.budgetOverride,
        });
        const exactDish = menu.dishes.find(dish => dish.id === selectedSuggestion!.id);
        if (exactDish && intent.count >= 1) {
          return {
            cart,
            action: { type: 'add', args: { dish_id: exactDish.id, restaurant_id: exactDish.restaurant_id, quantity: intent.count } },
            ...(note ? { note } : {}),
          };
        }
      } catch {
        // Fall through to honest unavailable message below.
      }
      return { question: 'That recommended dish is no longer eligible under your current restrictions. Would you like fresh suggestions?' };
    }

    const name = referenceId ?? intent.name.replace(/^(?:the|a|an) /, '');
    const directId = /^d\d{4}$/i.test(name);
    const restaurantFilter = intent.restaurant?.trim();
    // The same city and saved safety restrictions apply. Resolve exact names or IDs before choosing a row.
    const { restaurants } = await call('search_restaurants', {
      ...policy.filters,
      budget: policy.budgetOverride,
      dish_name: directId ? undefined : name,
      ...(restaurantFilter ? { restaurant_name: restaurantFilter } : {}),
      page: 1,
      limit: 20
    });
    const scopedRestaurants = restaurantFilter
      ? restaurants.filter(restaurant => normalized(restaurant.name) === normalized(restaurantFilter))
      : restaurants;
    const candidates = scopedRestaurants.flatMap(restaurant =>
      restaurant.dishes.filter(dish => matches(name, dish)).map(dish => ({ ...dish, restaurant_name: restaurant.name }))
    );
    if (candidates.length !== 1 || intent.count < 1) {
      const detail = candidates.length > 1
        ? candidates.slice(0, 3).map(dish => `${dish.name} from ${dish.restaurant_name}`).join(', ')
        : '';
      return {
        question: detail
          ? `I found multiple matching dishes (${detail}). Which one should I add?`
          : restaurantFilter
            ? `I could not find one eligible “${name}” from “${restaurantFilter}”. Which dish should I add?`
            : 'I could not find one eligible dish with that exact name. Which dish should I add?'
      };
    }
    const { id: dish_id, restaurant_id } = candidates[0];
    return { cart, action: { type: 'add', args: { dish_id, restaurant_id, quantity: intent.count } } };
  }
  const name = intent.name;
  const exact = name === undefined || name === '' ? cart.items : cart.items.filter(line => matches(name, line.dish));
  const lines = exact.length || name === undefined || name === '' ? exact : cart.items.filter(line => nameContains(name, line.dish.name));
  if (lines.length === 0) {
    if (cart.items.length === 0) return { question: 'Your basket is empty right now — what would you like me to add?' };
    return { question: cartItemQuestion };
  }
  if (lines.length !== 1 || !cart.restaurant_id) return { question: cartItemQuestion };
  const line = lines[0];
  if (intent.kind === 'increment') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: line.quantity + intent.count } } };
  }
  if (intent.kind === 'decrement') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: Math.max(0, line.quantity - intent.count) } } };
  }
  if (intent.kind === 'set') {
    return { cart, action: { type: 'edit', args: { action: 'set_quantity', dish_id: line.dish.id, quantity: intent.count } } };
  }
  const menu = await call('get_menu', { restaurant_id: cart.restaurant_id, ...policy.filters, budget: policy.budgetOverride });
  const recent = new Set(lastSuggestions(history).map(dish => dish.id));
  const replacements = /^the other (?:vegetarian|veg) option$/.test(intent.replacement)
    ? menu.dishes.filter(dish => dish.veg_type === 'veg' && dish.id !== line.dish.id && recent.has(dish.id))
    : menu.dishes.filter(dish => matches(intent.replacement, dish));
  if (replacements.length !== 1) return { question: 'Which eligible replacement from the same restaurant should I use?' };
  return { cart, action: { type: 'edit', args: {
    action: 'replace', dish_id: line.dish.id, replacement_dish_id: replacements[0].id, quantity: line.quantity
  } } };
}

import { addAbortListener } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Request } from 'express';
import { z } from 'zod';
import { genieMessage, previewDisplay, shoppingConstraints, type GenieEvent } from '../../shared/genie.ts';
import type { CartGuard } from '../../shared/genie-cart.ts';
import { orderId } from '../../shared/checkout.ts';
import { catalogueCity } from '../../shared/http.ts';
import { mcpTools, type McpInput, type McpOutput, type McpToolName } from '../../shared/mcp.ts';
import { createAuth } from '../auth.ts';
import { viewCart } from '../commerce/cart.ts';
import type { Config } from '../config.ts';
import { buildGenieContextResponse } from '../context/recommendations.ts';
import { resolveTimeContext } from '../context/time.ts';
import { createWeatherProvider, type WeatherProvider } from '../context/weather.ts';
import { unauthenticated } from '../errors.ts';
import { Prisma, type GenieConversation, type PrismaClient } from '../generated/prisma/client.ts';
import { createGroupCheckoutService } from '../group/checkout.ts';
import { createGroupService } from '../group/service.ts';
import { describeCartMutation, lastSuggestions, ownedOrderReference, type Call } from './actions.ts';
import { executionBudget, pauseForPacing, type ExecutionBudget } from './execution-budget.ts';
import { createGeminiProvider, providerTimeoutMs } from './gemini.ts';
import {
  canonicalToolKey, hasUnsafeMutationFraming, isPlainAffirmative, isSafeAlternativesOffer,
  isSafeModelProse, mergeSemanticConstraints, restrictionBypassRequest, wantsCheckoutWithdraw,
  type TurnDiagnostics
} from './intent.ts';
import {
  detectResponseLanguage, groupOrderQuery, isClearBudget, isTaskReset, looksLikeConfirmation,
  normalized, orderRequest, shoppingFromText, wantsPreview, type ResponseLanguage
} from './language.ts';
import { createGenieMcp, type AccountPrincipal } from './mcp.ts';
import { readPreferences } from './preferences.ts';
import {
  agentTools, buildProviderCartSummary, buildProviderRecommendations, extractRecentContextHints,
  isAgentMcpTool, providerMessages, providerResult, providerStep,
  safeCart, safeCode, setChatFiltersInput, ProviderFailure,
  type AgentMcpTool, type GenieProvider, type ProviderInput, type ProviderObservation, type ProposedAction
} from './provider.ts';
import { redact } from './redaction.ts';
import { shoppingPolicy } from './shopping.ts';
import { createGenieState, invalidated, problem, type HistoryPage, type ListPage, type Message, type Receipt } from './state.ts';
import { traceInput, traceResult } from './trace.ts';

type TurnObserver = { started(): void; progress(index: number, event: GenieEvent): void };
const turnTimeoutMs = 45_000;
const evaluationWallTimeoutMs = 57_000;
const maxAgentSteps = 6;

const STANDALONE_NOISE_TERM = /^(?:(?:jain|veg|vegetarian|eggetarian|non[ -]?veg(?:etarian)?|nonveg|shakahari|mansahari|light|healthy|spicy|mild|something|anything|जैन|वेज|नॉन[ -]?वेज|शाकाहारी|मांसाहारी)(?:\s+(?:food|meal|dish(?:es)?|options?|khana|bhojan|खाना|भोजन))?|food|meal|khana|bhojan|खाना|भोजन)$/iu;

type CardDish = {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  name: string;
  price: number;
  eta_minutes: number;
  rating?: number;
  spice_level?: number;
};

class ToolRejection extends Error {
  readonly code: string;
  readonly order?: string;
  readonly total?: number;
  readonly detail?: string;
  constructor(code: string, order?: string, total?: number, detail?: string) {
    super(code);
    this.code = code;
    this.order = order;
    this.total = total;
    this.detail = detail;
  }
}

export function createGenie(db: PrismaClient, config: Config, options: {
  provider?: GenieProvider; clock?: () => Date; transportFetch?: typeof fetch;
  evaluationPacing?: true; weatherProvider?: WeatherProvider;
  onTurnDiagnostics?: (metrics: TurnDiagnostics) => void;
} = {}) {
  const auth = createAuth(db, config);
  const clock = options.clock ?? (() => new Date());
  const state = createGenieState(db, clock);
  const openMcp = createGenieMcp(auth, config, options.transportFetch);
  const weatherProvider = options.weatherProvider ?? createWeatherProvider({
    enabled: config.WEATHER_ENABLED,
    clock,
  });
  const provider = options.provider ?? (config.GOOGLE_GENERATIVE_AI_API_KEY
    ? createGeminiProvider(config.GOOGLE_GENERATIVE_AI_API_KEY, config.GENIE_MODEL_ID || undefined) : undefined);

  async function account(req: Request) {
    if (req.get('authorization') !== undefined) throw unauthenticated();
    const principal = await auth.authenticateAccount(req);
    if (principal.kind !== 'account') throw unauthenticated();
    return principal;
  }

  async function send(req: Request, conversationId: string, body: unknown, cancellation?: AbortSignal, observer?: TurnObserver) {
    const principal = await account(req);
    const id = z.uuid().parse(conversationId).toLowerCase();
    const input = genieMessage.parse(body);
    const privateValues = [principal.email, principal.profile.address, config.GOOGLE_GENERATIVE_AI_API_KEY];
    const claim = await state.claim(principal.id, id, input, redact(input.text, privateValues), Boolean(observer));
    if (claim.events) return claim.events;
    const row = claim.conversation;
    const turn = executionBudget(turnTimeoutMs);
    const wall = options.evaluationPacing ? [AbortSignal.timeout(evaluationWallTimeoutMs)] : [];
    const signal = AbortSignal.any([turn.signal, ...wall, ...(cancellation ? [cancellation] : [])]);
    const events: Receipt = [];
    function publish(event: GenieEvent) {
      events.push(event);
      observer?.progress(events.length, event);
    }
    const startedAt = performance.now();
    const diag: TurnDiagnostics = {
      route: 'deterministic',
      intent: 'semantic_interpret',
      provider_requests: 0,
      provider_latency_ms: 0,
      mcp_calls: 0,
      mcp_latency_ms: 0,
      turn_duration_ms: 0,
    };
    const changes: Prisma.GenieConversationUpdateInput = {};
    const { call, close } = toolSession(principal, signal, publish, diag);
    try {
      observer?.started();
      await run(principal, row, input, signal, turn, call, events, changes, privateValues, publish, diag);
    } catch (error) {
      if (row.phase === 'PLACING_FIRST') {
        Object.assign(changes, invalidated);
        if (!(error instanceof ToolRejection) || error.code === 'INTERNAL_ERROR' || error.code === 'PREVIEW_USED') {
          diag.safe_rejection = 'RENEW_APPROVALS';
          events.push(problem('RENEW_APPROVALS', 'The first high-value approval could not be confirmed. Request a fresh preview and approve both stages again.', 'uncertain'));
        } else {
          diag.safe_rejection = error.code;
          events.push(rejectedCheckout(error, changes));
        }
      } else if (row.phase === 'PLACING_FINAL') {
        if (error instanceof ToolRejection && ['PREVIEW_EXPIRED', 'PREVIEW_STALE', 'EMPTY_CART', 'NOT_FOUND',
          'ADDRESS_REQUIRED', 'CLOSED', 'OUTSIDE_CITY', 'ALLERGEN_CONFLICT', 'ALLERGEN_UNKNOWN', 'DIET_CONFLICT',
          'BUDGET_EXCEEDED', 'MENU_MISMATCH'].includes(error.code)) {
          diag.safe_rejection = error.code;
          events.push(rejectedCheckout(error, changes));
        } else {
          diag.safe_rejection = 'PLACEMENT_UNCERTAIN';
          events.push(problem('PLACEMENT_UNCERTAIN', 'Placement may have completed. Use recovery for this checkout.', 'uncertain'));
        }
      } else if (error instanceof ToolRejection && error.code !== 'INTERNAL_ERROR') {
        diag.safe_rejection = error.code;
        events.push(problem(error.code, friendlyToolError(error)));
      } else if (error instanceof ProviderFailure) {
        diag.provider_error = error.code;
        events.push(problem(error.code, providerMessage(error.code)));
      } else {
        const uncertain = events.some(event => event.type === 'tool' && event.outcome === 'uncertain' &&
          ['add_to_cart', 'edit_cart', 'cancel_order'].includes(event.name));
        events.push(uncertain
          ? problem('MUTATION_UNCERTAIN', 'Refresh the cart or order status before requesting another change.', 'uncertain')
          : problem(signal.aborted ? 'TURN_CANCELLED' : 'SERVICE_UNAVAILABLE', 'The turn could not finish.'));
      }
    } finally {
      diag.turn_duration_ms = Math.round(performance.now() - startedAt);
      options.onTurnDiagnostics?.({ ...diag });
      turn.close();
      await close();
    }
    return state.finish(principal.id, id, input.message_id, row.active_until!, events, changes);
  }

  function toolSession(principal: AccountPrincipal, signal: AbortSignal, publish: (event: GenieEvent) => void, diag: TurnDiagnostics) {
    let client: Awaited<ReturnType<typeof openMcp>> | undefined;
    let calls = 0;
    return {
      async call<Name extends McpToolName>(name: Name, args: McpInput<Name>, guard?: CartGuard): Promise<McpOutput<Name>> {
        signal.throwIfAborted();
        if (++calls > 8) throw new ToolRejection('TOOL_LIMIT');
        client ??= await openMcp(principal, signal);
        const call_id = `call-${calls}`;
        publish({ type: 'tool_started', name, call_id, input: traceInput(args) });
        const started = performance.now();
        function trace(outcome: 'success' | 'rejected' | 'uncertain', code?: string, data?: McpOutput<Name>) {
          const elapsed = Math.round(performance.now() - started);
          diag.mcp_calls++;
          diag.mcp_latency_ms += elapsed;
          publish({ type: 'tool', name, call_id, outcome, ...(code ? { code } : {}),
            ...(data ? { result: traceResult(data) } : {}), duration_ms: elapsed });
        }
        try {
          const result = await client.call(name, args, guard);
          if (!result.ok) {
            const details = result.error.details;
            const order = result.error.code === 'PREVIEW_USED' && details && !Array.isArray(details)
              ? orderId.safeParse(details.order_id).data : undefined;
            throw new ToolRejection(safeCode(result.error.code), order);
          }
          trace('success', undefined, result.data);
          return result.data;
        } catch (error) {
          if (error instanceof ToolRejection && error.code !== 'INTERNAL_ERROR') trace('rejected', error.code);
          else trace('uncertain');
          throw error;
        }
      },
      async close() { await client?.close().catch(() => undefined); }
    };
  }

  async function run(principal: AccountPrincipal, row: GenieConversation, input: Message, signal: AbortSignal, turn: ExecutionBudget,
    call: Call, events: Receipt, changes: Prisma.GenieConversationUpdateInput, privateValues: readonly (string | null | undefined)[],
    publish: (event: GenieEvent) => void, diag: TurnDiagnostics) {
    const lang = detectResponseLanguage(input.text);
    const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
    const clarify = (text: string) => {
      changes.clarification = text;
      events.push({ type: 'clarification', text });
    };

    const action = input.action ?? (input.reply_to ? { type: 'consent' as const, ...input.reply_to } : undefined);
    const { city, diet, allergens, budget } = principal.profile;
    const saved = { city, diet, allergens, budget: budget ?? undefined };
    const priorShopping = shoppingConstraints.parse(row.constraints);

    // -----------------------------------------------------------------------
    // 1. Deterministic host-only actions (0 LLM calls, instant execution)
    // -----------------------------------------------------------------------
    if (action?.type === 'consent' || action?.type === 'recover') {
      if (!row.confirmation) throw new Error('Missing claimed checkout credential.');
      const preview = previewDisplay.parse(row.preview);
      let result;
      try {
        result = await call('place_order', { confirmation_id: row.confirmation });
      } catch (error) {
        if (!(error instanceof ToolRejection) || !error.order || row.phase !== 'PLACING_FINAL') throw error;
        result = await call('track_order', { order_id: error.order }).catch(() => { throw new Error('Order recovery incomplete.'); });
      }
      if (result.status === 'CONFIRMATION_REQUIRED') {
        if (row.phase !== 'PLACING_FIRST' || result.total !== preview.cart.total ||
          result.expires_at !== preview.expires_at || result.confirmation_id === row.confirmation) {
          throw new Error('Unexpected checkout challenge.');
        }
        const next = { ...preview, prompt_id: randomUUID(), approval_step: 2 } as const;
        Object.assign(changes, { phase: 'AWAITING_SECOND', confirmation: result.confirmation_id, preview: next });
        events.push({ type: 'high_value_approval', preview: next });
      } else {
        if (row.phase !== 'PLACING_FINAL') throw new Error('Unexpected high-value placement.');
        Object.assign(changes, { phase: 'COMPLETED', confirmation: null, cart: Prisma.DbNull });
        events.push({ type: 'order', order: result });
      }
      return;
    }

    if (action?.type === 'preview') {
      const { confirmation_id, ...data } = await call('preview_order', {});
      const profile = await db.profile.findUnique({ where: { user_id: principal.id }, select: { revision: true } });
      if (profile?.revision !== principal.profile.revision) throw new ToolRejection('PREVIEW_STALE');
      const conflict = shoppingPolicy(saved, priorShopping).check(data.cart.items);
      if (conflict) throw new ToolRejection(conflict);
      const preview = previewDisplay.parse({ ...data, preview_id: randomUUID(), prompt_id: randomUUID() });
      Object.assign(changes, { phase: 'AWAITING_FIRST', confirmation: confirmation_id, preview, cart: safeCart(data.cart), clarification: null });
      events.push({ type: 'preview', preview });
      return;
    }

    if (action?.type === 'constraints') {
      changes.constraints = {
        ...action.values,
        ...(action.values.cuisine ? { cuisine: redact(action.values.cuisine, privateValues) } : {}),
        ...(action.values.dish ? { dish: redact(action.values.dish, privateValues) } : {})
      };
      changes.clarification = null;
      events.push({ type: 'assistant', text: 'Shopping constraints updated.' });
      return;
    }

    if (action?.type === 'cancel') {
      events.push({ type: 'order', order: await call('cancel_order', action.args) });
      return;
    }

    if (action?.type === 'add' || action?.type === 'edit') {
      const policy = shoppingPolicy(saved, priorShopping);
      const remediation = action.type === 'edit' && (action.args.action === 'clear' ||
        (action.args.action === 'set_quantity' && action.args.quantity === 0));
      if (priorShopping.unverified_allergy && !remediation) {
        events.push(problem('ALLERGEN_UNKNOWN', t(
          'The catalogue cannot verify the recorded allergy. Update your shopping restrictions or start a new conversation to continue.',
          'Recorded allergy ko catalogue verify nahi kar sakta. Aage badhne ke liye shopping restrictions update karein ya nayi chat shuru karein.',
          'दर्ज की गई एलर्जी को कैटलॉग सत्यापित नहीं कर सकता। आगे बढ़ने के लिए शॉपिंग प्रतिबंध अपडेट करें या नई चैट शुरू करें।'
        )));
        return;
      }
      const cart = await editCart(db, action, call, policy, principal.profile.revision);
      changes.cart = safeCart(cart);
      changes.clarification = null;
      events.push({ type: 'cart', cart });
      events.push({ type: 'assistant', text: describeCartMutation(lang, action, cart) });
      return;
    }

    // -----------------------------------------------------------------------
    // 2. Deterministic safety guards on free-text turns (before calling LLM)
    // -----------------------------------------------------------------------
    if (groupOrderQuery(input.text)) {
      diag.intent = 'group_order_query';
      await handleGroupOrderQuery(db, clock, principal.id, t, events);
      return;
    }

    const directOrder = orderRequest(input.text);
    if (directOrder) {
      if ('question' in directOrder) {
        diag.intent = 'order_clarify';
        clarify(directOrder.question);
        return;
      }
      diag.intent = directOrder.tool === 'track_order' ? 'order_track' : 'order_cancel';
      const orderHistory = await state.history(principal.id, row.id);
      const order_id = ownedOrderReference(directOrder.reference, orderHistory.turns, directOrder.latest);
      if (!order_id) {
        clarify(directOrder.tool === 'track_order'
          ? t('Which order should I track? Send its order ID.', 'Kaunsa order track karna hai? Uska order ID bhejein.', 'कौन सा ऑर्डर ट्रैक करना है? उसका ऑर्डर आईडी भेजें।')
          : t('Which order should I cancel? Send its order ID.', 'Kaunsa order cancel karna hai? Uska order ID bhejein.', 'कौन सा ऑर्डर रद्द करना है? उसका ऑर्डर आईडी भेजें।'));
      } else {
        const order = await call(directOrder.tool, { order_id });
        events.push({ type: 'order', order });
        if (directOrder.tool === 'track_order') {
          if (order.status === 'DELIVERED') {
            events.push({ type: 'assistant', text: t(
              `Your order from ${order.restaurant_name} has been delivered! (Simulated delivery)`,
              `${order.restaurant_name} se aapka order deliver ho chuka hai! (Simulated delivery)`,
              `${order.restaurant_name} से आपका ऑर्डर डिलीवर हो चुका है! (सिमुलेटेड डिलीवरी)`
            ) });
          } else if (order.status === 'CANCELLED') {
            events.push({ type: 'assistant', text: t(
              `Your order from ${order.restaurant_name} was cancelled.`,
              `${order.restaurant_name} se aapka order cancel ho gaya tha.`,
              `${order.restaurant_name} से आपका ऑर्डर रद्द हो गया था।`
            ) });
          } else {
            const statusText = order.status.replaceAll('_', ' ').toLowerCase();
            const remainingMin = Math.max(0, Math.round((new Date(order.estimated_delivery_at).getTime() - clock().getTime()) / 60_000));
            events.push({ type: 'assistant', text: t(
              `Your order from ${order.restaurant_name} is currently ${statusText}. Estimated delivery in about ${remainingMin} min (simulated).`,
              `${order.restaurant_name} se aapka order abhi ${statusText} hai. Simulated estimate ke hisaab se lagbhag ${remainingMin} min lagenge.`,
              `${order.restaurant_name} से आपका ऑर्डर अभी ${statusText} स्थिति में है। अनुमानित डिलीवरी समय लगभग ${remainingMin} मिनट है (सिमुलेटेड)।`
            ) });
          }
        }
      }
      return;
    }

    // Pre-extract unambiguous constraints monotonically as a deterministic safety floor.
    // The LLM can ALSO call set_chat_filters to capture any phrasing regexes miss.
    let shopping = shoppingFromText(input.text, priorShopping);
    if (row.clarification) {
      for (const key of ['discovery_budget', 'max_dish_price', 'max_eta_minutes'] as const) {
        if (priorShopping[key] !== undefined && shopping[key] !== undefined) {
          shopping[key] = Math.min(priorShopping[key], shopping[key]);
        }
      }
    }
    // min_spice is a soft taste preference (not a safety rule): relax it on explicit milder/swap requests.
    if (shopping.min_spice !== undefined &&
      /(?:\b(?:less|mild(?:er)?|not|no|kam|halka)\s+(?:spicy|teekha|tikha|spice)\b|कम\s*तीखा|हल्का|\b(?:replace|swap)\b)/iu.test(input.text) &&
      !/\b(?:spicier|more\s+spicy|zyada\s+teekha)\b/iu.test(input.text)) {
      const { min_spice: _dropped, ...restShopping } = shopping;
      shopping = restShopping;
    }
    let updatedConstraints = !isDeepStrictEqual(priorShopping, shopping);
    if (updatedConstraints) {
      await state.beforeChange(principal.id, row, shopping);
      changes.constraints = shopping;
    }

    if (shopping.unverified_allergy && !priorShopping.unverified_allergy) {
      clarify(t(
        'The catalogue cannot verify that allergy or ingredient exclusion. Update your shopping restrictions or start a new chat to continue.',
        'Catalogue is allergy ya exclusion ko verify nahi kar sakta. Recommendations ya checkout se pehle shopping restrictions update karein ya nayi chat shuru karein.',
        'कैटलॉग इस एलर्जी या एक्सक्लूज़न को सत्यापित नहीं कर सकता। सुझाव या चेकआउट से पहले शॉपिंग प्रतिबंध अपडेट करें या नई चैट शुरू करें।'
      ));
      return;
    }

    const checkout_pending = !updatedConstraints && (row.phase === 'AWAITING_FIRST' || row.phase === 'AWAITING_SECOND');
    if (checkout_pending && wantsCheckoutWithdraw(input.text)) {
      diag.intent = 'checkout_withdraw';
      Object.assign(changes, { phase: 'REJECTED', confirmation: null, clarification: null });
      events.push({ type: 'assistant', text: t(
        'No problem — I’ve paused checkout and cleared that order preview without placing an order. Your basket is still saved whenever you’re ready.',
        'Theek hai — maine checkout rok diya hai aur preview hata diya hai. Koi order place nahi hua; aapka basket safe hai.',
        'कोई बात नहीं — मैंने चेकआउट रोक दिया है और ऑर्डर प्रीव्यू हटा दिया है। कोई ऑर्डर नहीं लगा; आपका बास्केट सुरक्षित है।'
      ) });
      return;
    }

    if (checkout_pending) {
      clarify(t(
        'Use the current checkout prompt to confirm or reject, or say “wait, don’t order yet” to pause checkout.',
        'Current checkout prompt se confirm ya reject karein, ya checkout rokne ke liye “abhi order mat karo” bolein.',
        'कृपया वर्तमान चेकआउट प्रॉम्प्ट से पुष्टि या अस्वीकार करें, या रोकने के लिए “अभी ऑर्डर मत करो” कहें।'
      ));
      return;
    }

    if (isTaskReset(input.text)) {
      diag.intent = 'task_reset';
      changes.constraints = {};
      changes.clarification = null;
      events.push({ type: 'assistant', text: t(
        'Sure! I’ve reset your search filters (your basket and saved Preferences stay untouched). What are you craving now?',
        'Theek hai! Search filters reset kar diye hain (aapka basket aur saved Preferences safe hain). Ab kya khane ka mann hai?',
        'ठीक है! मैंने खोज फ़िल्टर रीसेट कर दिए हैं (आपका बास्केट और सहेजी गई Preferences सुरक्षित हैं)। अब आप क्या खाना चाहते हैं?'
      ) });
      return;
    }

    if (isClearBudget(input.text)) {
      diag.intent = 'clear_budget';
      changes.constraints = shopping;
      changes.clarification = null;
      events.push({ type: 'assistant', text: t(
        'Got it — I’ve cleared the temporary budget filter for this chat. Saved Preferences are unchanged.',
        'Theek hai — is chat ka temporary budget filter hata diya hai. Saved Preferences waise hi rahenge.',
        'ठीक है — इस चैट का अस्थायी बजट फ़िल्टर हटा दिया गया है। सहेजी गई Preferences वैसी ही हैं।'
      ) });
      return;
    }

    let policy = shoppingPolicy(saved, shopping);

    const bypass = restrictionBypassRequest(input.text, policy.rules.allergens, policy.rules.diet);
    if (bypass) {
      diag.intent = 'restriction_bypass';
      diag.safe_rejection = 'RESTRICTION_BYPASS';
      const label = bypass.targets.join(', ').replaceAll('_', ' ');
      const savedSet = new Set(saved.allergens);
      const hasSavedTarget = bypass.kind === 'allergen'
        ? bypass.targets.some(item => savedSet.has(item))
        : saved.diet !== 'nonveg';
      const sourceNoteEn = hasSavedTarget
        ? (bypass.kind === 'allergen' ? 'Saved allergies can only be changed in Preferences.' : 'You can update your saved diet in Preferences if you want different options.')
        : (bypass.kind === 'allergen' ? 'This restriction stays active for this chat — start a new chat if you want to remove it.' : 'This diet filter stays active for this chat — start a new chat to change it.');
      const sourceNoteHinglish = hasSavedTarget
        ? (bypass.kind === 'allergen' ? 'Saved allergy sirf Preferences mein badal sakte hain.' : 'Doosre options ke liye Preferences mein diet update karein.')
        : (bypass.kind === 'allergen' ? 'Ye restriction is chat mein active rahegi — hatane ke liye nayi chat shuru karein.' : 'Ye diet filter is chat mein active rahega — badalne ke liye nayi chat shuru karein.');
      const sourceNoteHi = hasSavedTarget
        ? (bypass.kind === 'allergen' ? 'सहेजी गई एलर्जी केवल Preferences में बदली जा सकती है।' : 'अन्य विकल्पों के लिए Preferences में डाइट बदलें।')
        : (bypass.kind === 'allergen' ? 'यह प्रतिबंध इस चैट में सक्रिय रहेगा — इसे हटाने के लिए नई चैट शुरू करें।' : 'यह डाइट फ़िल्टर इस चैट में सक्रिय रहेगा — बदलने के लिए नई चैट शुरू करें।');
      const text = bypass.kind === 'allergen'
        ? t(
          `I can’t ignore or bypass your active ${label} allergy restriction in chat, so I haven’t searched for or added anything containing ${label}. ${sourceNoteEn} Would you like safe alternatives without ${label}?`,
          `Main chat mein aapki active ${label} allergy restriction ko ignore ya bypass nahi kar sakta, isliye maine ${label} wali koi dish add ya search nahi ki. ${sourceNoteHinglish} Kya ${label}-free options dikhaoon?`,
          `मैं चैट में आपके सक्रिय ${label} एलर्जी प्रतिबंध को नज़रअंदाज़ नहीं कर सकता, इसलिए मैंने ${label} वाली कोई डिश नहीं जोड़ी। ${sourceNoteHi} क्या मैं सुरक्षित विकल्प दिखाऊँ?`
        )
        : t(
          `I can’t ignore or bypass your active ${label} diet restriction in chat. ${sourceNoteEn}`,
          `Main chat mein aapki active ${label} diet restriction ko ignore nahi kar sakta. ${sourceNoteHinglish}`,
          `मैं चैट में आपके सक्रिय ${label} डाइट प्रतिबंध को नज़रअंदाज़ नहीं कर सकता। ${sourceNoteHi}`
        );
      events.push({ type: 'assistant', text });
      changes.clarification = bypass.kind === 'allergen' ? text : null;
      return;
    }

    if (isPlainAffirmative(input.text) && isSafeAlternativesOffer(row.clarification)) {
      diag.intent = 'discovery_broad';
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      const dishes = pickDiverseTop(discoveryDishes(data), true, 3).map(d => toSuggestion(d, privateValues));
      events.push({ type: 'suggestions', dishes });
      events.push({ type: 'assistant', text: dishes.length
        ? t('Here are a few safe alternatives matching your active restrictions.', 'Ye kuch safe alternatives hain jo aapke restrictions mein fit hote hain.', 'यहाँ आपके प्रतिबंधों के अनुसार कुछ सुरक्षित विकल्प हैं।')
        : t('No eligible safe alternatives matched your current restrictions right now.', 'Abhi aapke current restrictions ke andar koi safe alternative nahi mila.', 'अभी आपके वर्तमान प्रतिबंधों के अनुसार कोई सुरक्षित विकल्प नहीं मिला।') });
      changes.clarification = null;
      return;
    }

    if (isPlainAffirmative(input.text)) {
      diag.intent = 'clarify';
      clarify(t('What would you like me to go ahead with?', 'Main kis cheez ke saath aage badhoon?', 'मैं किस चीज़ के साथ आगे बढ़ूँ?'));
      return;
    }

    if (priorShopping.unverified_allergy && !isTaskReset(input.text)) {
      const lower = input.text.toLowerCase();
      const looksLikeRemoval = /\b(?:clear|empty|remove)\b/i.test(lower) && !/\b(?:don['’]?t|do not|not|if)\b/i.test(lower);
      if (!looksLikeRemoval) {
        events.push(problem('ALLERGEN_UNKNOWN', t(
          'The catalogue cannot verify the recorded allergy. Update your shopping restrictions or start a new conversation to continue.',
          'Recorded allergy ko catalogue verify nahi kar sakta. Aage badhne ke liye shopping restrictions update karein ya nayi chat shuru karein.',
          'दर्ज की गई एलर्जी को कैटलॉग सत्यापित नहीं कर सकता। आगे बढ़ने के लिए शॉपिंग प्रतिबंध अपडेट करें या नई चैट शुरू करें।'
        )));
        return;
      }
    }

    if (wantsPreview(input.text)) {
      diag.intent = 'preview';
      await state.beforeChange(principal.id, row);
      const { confirmation_id, ...data } = await call('preview_order', {});
      const profile = await db.profile.findUnique({ where: { user_id: principal.id }, select: { revision: true } });
      if (profile?.revision !== principal.profile.revision) throw new ToolRejection('PREVIEW_STALE');
      const conflict = policy.check(data.cart.items);
      if (conflict) throw new ToolRejection(conflict);
      const preview = previewDisplay.parse({ ...data, preview_id: randomUUID(), prompt_id: randomUUID() });
      Object.assign(changes, { phase: 'AWAITING_FIRST', confirmation: confirmation_id, preview, cart: safeCart(data.cart), clarification: null });
      events.push({ type: 'preview', preview });
      return;
    }

    if (looksLikeConfirmation(input.text)) {
      diag.intent = 'confirmation_without_preview';
      clarify(t(
        'There is no active order preview to confirm yet. Ask me to review your order first, and then you can confirm it.',
        'Abhi koi active order preview nahi hai. Pehle order review karne ko bolein, phir confirm kar sakte hain.',
        'अभी कोई सक्रिय ऑर्डर प्रीव्यू नहीं है। पहले ऑर्डर रिव्यू करने के लिए कहें, फिर पुष्टि करें।'
      ));
      return;
    }

    if (!provider) {
      events.push(problem('PROVIDER_NOT_CONFIGURED', 'The chat assistant is unavailable. Cart and checkout controls are still available.'));
      return;
    }

    // -----------------------------------------------------------------------
    // 3. Multi-step, policy-gated tool-calling agent loop (Genie v2)
    // -----------------------------------------------------------------------
    diag.route = 'provider';
    const [history, liveCart, memory] = await Promise.all([
      state.history(principal.id, row.id),
      abortable(viewCart(db, principal.id), signal).catch(() => undefined),
      abortable(readPreferences(db, principal.id, clock()), signal).catch(() => undefined),
    ]);
    const now = clock();
    const time = resolveTimeContext(now);
    const weatherResult = config.WEATHER_ENABLED
      ? await weatherProvider.getCurrent(catalogueCity.parse(city)).catch(() => undefined)
      : undefined;
    const recentSuggestions = lastSuggestions(history.turns);
    const contextHints = extractRecentContextHints(history.turns, privateValues);
    const inferredRec = inferRecommendedOption(history.turns, recentSuggestions, privateValues) ?? contextHints.recommended_option;
    const preferencesSummary = memory && (memory.dishes.size > 0 || memory.cuisines.size > 0)
      ? await buildPreferenceSummary(db, memory, privateValues, signal)
      : undefined;

    const discoveredDishes = new Map<string, CardDish>();
    const observations: ProviderObservation[] = [];
    const seen = new Set<string>();
    const stepProvider = provider.beginTurn?.() ?? (request => provider.step(request));
    const messages = providerMessages(history.turns, privateValues);

    let hadCartWrite = false;
    let hadPreview = false;
    let hadOrderRead = false;
    let hadOrderCancel = false;
    let suggestionsEmitted = false;
    let latestSearchDishes: CardDish[] | undefined;
    let lastSearchTotal: number | undefined;
    let blockedUnverifiedWrite = false;

    const buildContext = (): Omit<ProviderInput, 'observations' | 'signal'> => ({
      agent_mode: true,
      reply_language: lang,
      messages,
      tools: agentTools,
      saved,
      shopping: {
        ...shopping,
        ...(shopping.cuisine ? { cuisine: redact(shopping.cuisine, privateValues) } : {}),
        ...(shopping.dish ? { dish: redact(shopping.dish, privateValues) } : {}),
      },
      checkout_pending,
      clarification: row.clarification && redact(row.clarification, privateValues),
      ...(recentSuggestions.length ? { recommendations: buildProviderRecommendations(recentSuggestions, privateValues) } : {}),
      ...(liveCart ? { cart_summary: buildProviderCartSummary(liveCart, privateValues) } : {}),
      ...(contextHints.recent_edited_item ? { recent_edited_item: contextHints.recent_edited_item } : {}),
      ...(inferredRec ? { recommended_option: inferredRec } : {}),
      ...(contextHints.recent_orders.length ? { recent_orders: contextHints.recent_orders } : {}),
      ...(preferencesSummary ? { preferences: preferencesSummary } : {}),
      time_context: {
        meal_period: time.mealPeriod,
        ...(weatherResult?.status === 'available'
          ? { weather: weatherResult.weather.condition, temperature_c: Math.round(weatherResult.weather.temperature_c) }
          : {}),
      },
    });

    const finalizeSuggestions = (assistantText?: string) => {
      if (suggestionsEmitted || hadCartWrite || hadPreview || hadOrderRead || hadOrderCancel) return;
      if (latestSearchDishes && latestSearchDishes.length > 0) {
        const filtered = applySoftFilters(latestSearchDishes, shopping);
        const ordered = assistantText ? prioritizeMentioned(filtered, assistantText) : filtered;
        const cards = pickDiverseTop(ordered, true, 3).map(d => toSuggestion(d, privateValues));
        events.push({ type: 'suggestions', dishes: cards });
        suggestionsEmitted = true;
      } else if (lastSearchTotal === 0) {
        events.push({ type: 'suggestions', dishes: [] });
        suggestionsEmitted = true;
      }
    };

    const executeOneCall = async (toolName: string, rawArgs: unknown): Promise<ProviderObservation> => {
      // Host-only tool 1: set_chat_filters (monotonic narrowing only; never relaxes rules)
      if (toolName === 'set_chat_filters') {
        const parsed = setChatFiltersInput.safeParse(rawArgs);
        if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Invalid filter arguments.' };
        const p = parsed.data;
        const proposed = {
          ...(p.diet ? { diet: p.diet } : {}),
          ...(p.add_allergens?.length ? { allergens: p.add_allergens } : {}),
          ...(p.unknown_allergens?.length ? { unverified_allergens: p.unknown_allergens } : {}),
          ...(p.total_limit !== undefined ? { total_limit: p.total_limit } : {}),
          ...(p.max_dish_price !== undefined ? { max_dish_price: p.max_dish_price } : {}),
          ...(p.discovery_budget !== undefined ? { discovery_budget: p.discovery_budget } : {}),
          ...(p.max_eta_minutes !== undefined ? { max_eta_minutes: p.max_eta_minutes } : {}),
          ...(p.min_spice !== undefined ? { min_spice: p.min_spice } : {}),
          ...(p.exclude_ingredients?.length ? { exclude_ingredients: p.exclude_ingredients } : {}),
        };
        let merged = mergeSemanticConstraints(shopping, proposed, input.text);
        if (p.cuisine) merged = { ...merged, cuisine: p.cuisine };
        if (!isDeepStrictEqual(merged, shopping)) {
          await state.beforeChange(principal.id, row, merged);
          shopping = merged;
          policy = shoppingPolicy(saved, shopping);
          changes.constraints = shopping;
          updatedConstraints = true;
        }
        if (shopping.unverified_allergy) {
          blockedUnverifiedWrite = true;
          return {
            name: toolName,
            error: 'ALLERGEN_UNKNOWN',
            detail: 'Unverified allergen recorded. Refuse recommendations and cart mutations honestly until restrictions are updated or a new chat starts.',
          };
        }
        return { name: toolName, data: { applied_filters: shopping } };
      }

      if (!isAgentMcpTool(toolName)) {
        return { name: toolName, error: 'ACTION_REQUIRES_USER', detail: 'That tool is not available to the assistant.' };
      }

      // Block unsafe mutations / recommendations while unverified allergy is active
      if (shopping.unverified_allergy && ['search_restaurants', 'get_menu', 'add_to_cart', 'preview_order'].includes(toolName)) {
        blockedUnverifiedWrite = true;
        return { name: toolName, error: 'ALLERGEN_UNKNOWN', detail: 'An unverified allergy is active. Do not search, add, or preview until resolved.' };
      }

      try {
        if (toolName === 'search_restaurants') {
          const parsed = mcpTools.search_restaurants.input.safeParse(rawArgs);
          if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Invalid search arguments.' };
          const { page, limit, city: _ignoredCity, dish_name, query, ...rest } = parsed.data;
          const cleanDish = dish_name && !STANDALONE_NOISE_TERM.test(normalized(dish_name)) ? dish_name : undefined;
          const cleanQuery = query && !STANDALONE_NOISE_TERM.test(normalized(query)) ? query : undefined;
          const effective = policy.discover({ ...rest, ...(cleanDish ? { dish_name: cleanDish } : {}), ...(cleanQuery ? { query: cleanQuery } : {}) });
          // Never force a stale task cuisine onto an explicit dish/restaurant search; city stays locked.
          const finalArgs = {
            ...effective,
            city: saved.city,
            ...(rest.restaurant_name ? { restaurant_name: rest.restaurant_name } : {}),
            ...(rest.cuisine ? { cuisine: rest.cuisine } : (cleanDish || rest.restaurant_name ? { cuisine: undefined } : {})),
            page,
            limit: Math.min(20, Math.max(limit, 10)),
          };
          const key = canonicalToolKey(toolName, finalArgs);
          if (seen.has(key)) return { name: toolName, error: 'TOOL_LOOP', detail: 'Already ran that exact search. Use those results or try different filters.' };
          seen.add(key);
          const data = await call('search_restaurants', finalArgs);
          const dishes = discoveryDishes(data);
          for (const d of dishes) discoveredDishes.set(d.id, d);
          latestSearchDishes = dishes;
          lastSearchTotal = data.total;
          diag.intent = finalArgs.dish_name || finalArgs.restaurant_name ? 'discovery_named' : 'discovery_broad';
          return { name: toolName, data: providerResult('search_restaurants', data) };
        }

        if (toolName === 'get_menu') {
          const parsed = mcpTools.get_menu.input.safeParse(rawArgs);
          if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Invalid get_menu arguments.' };
          const { restaurant_id, city: _ignoredCity, ...filters } = parsed.data;
          const effective = policy.discover(filters);
          const finalArgs = { ...effective, city: saved.city, restaurant_id };
          const key = canonicalToolKey(toolName, finalArgs);
          if (seen.has(key)) return { name: toolName, error: 'TOOL_LOOP', detail: 'Already fetched that menu.' };
          seen.add(key);
          const data = await call('get_menu', finalArgs);
          const dishes = discoveryDishes(data);
          for (const d of dishes) discoveredDishes.set(d.id, d);
          latestSearchDishes = dishes;
          return { name: toolName, data: providerResult('get_menu', data) };
        }

        if (toolName === 'view_cart') {
          const key = canonicalToolKey(toolName, {});
          if (seen.has(key)) return { name: toolName, error: 'TOOL_LOOP', detail: 'Already read the basket in this turn.' };
          seen.add(key);
          const data = await call('view_cart', {});
          changes.cart = safeCart(data);
          events.push({ type: 'cart', cart: data });
          return { name: toolName, data: providerResult('view_cart', data) };
        }

        if (toolName === 'track_order') {
          const parsed = mcpTools.track_order.input.safeParse(rawArgs);
          if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Pass a valid order_id UUID.' };
          const data = await call('track_order', parsed.data);
          hadOrderRead = true;
          events.push({ type: 'order', order: data });
          diag.intent = 'order_track';
          return { name: toolName, data: providerResult('track_order', data) };
        }

        if (toolName === 'add_to_cart') {
          const schema = mcpTools.add_to_cart.input.omit({ budget: true });
          const parsed = schema.safeParse(rawArgs);
          if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Pass exact dish_id and positive quantity (restaurant_id optional).' };
          if (hasUnsafeMutationFraming(input.text)) {
            diag.safe_rejection = 'ACTION_REQUIRES_USER';
            return { name: toolName, error: 'ACTION_REQUIRES_USER', detail: 'Message appears negated, conditional, hypothetical, or mixed with approval. Do not mutate the basket; clarify or answer in text.' };
          }
          const cartAction: CartAction = { type: 'add', args: parsed.data };
          await state.beforeChange(principal.id, row);
          const cart = await editCart(db, cartAction, call, policy, principal.profile.revision);
          hadCartWrite = true;
          diag.intent = 'cart_mutate';
          changes.cart = safeCart(cart);
          changes.clarification = null;
          events.push({ type: 'cart', cart });
          return { name: toolName, data: providerResult('add_to_cart', cart) };
        }

        if (toolName === 'edit_cart') {
          const parsed = mcpTools.edit_cart.input.safeParse(rawArgs);
          if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Invalid edit_cart arguments.' };
          const isRemoval = parsed.data.action === 'clear' || (parsed.data.action === 'set_quantity' && parsed.data.quantity === 0);
          if (shopping.unverified_allergy && !isRemoval) {
            return { name: toolName, error: 'ALLERGEN_UNKNOWN', detail: 'Unverified allergy blocks positive cart edits.' };
          }
          if (hasUnsafeMutationFraming(input.text)) {
            diag.safe_rejection = 'ACTION_REQUIRES_USER';
            return { name: toolName, error: 'ACTION_REQUIRES_USER', detail: 'Message appears negated, conditional, hypothetical, or mixed with approval. Clarify before editing.' };
          }
          const cartAction: CartAction = { type: 'edit', args: parsed.data };
          await state.beforeChange(principal.id, row);
          const cart = await editCart(db, cartAction, call, policy, principal.profile.revision);
          hadCartWrite = true;
          diag.intent = 'cart_mutate';
          changes.cart = safeCart(cart);
          changes.clarification = null;
          events.push({ type: 'cart', cart });
          return { name: toolName, data: providerResult('edit_cart', cart) };
        }

        if (toolName === 'preview_order') {
          if (input.text.trim().endsWith('?') || hasNegation(input.text)) {
            diag.safe_rejection = 'ACTION_REQUIRES_USER';
            return { name: toolName, error: 'ACTION_REQUIRES_USER', detail: 'Do not create an order preview for a question or negated statement.' };
          }
          await state.beforeChange(principal.id, row);
          const { confirmation_id, ...data } = await call('preview_order', {});
          const profile = await db.profile.findUnique({ where: { user_id: principal.id }, select: { revision: true } });
          if (profile?.revision !== principal.profile.revision) throw new ToolRejection('PREVIEW_STALE');
          const conflict = policy.check(data.cart.items);
          if (conflict) throw new ToolRejection(conflict);
          const preview = previewDisplay.parse({ ...data, preview_id: randomUUID(), prompt_id: randomUUID() });
          Object.assign(changes, { phase: 'AWAITING_FIRST', confirmation: confirmation_id, preview, cart: safeCart(data.cart), clarification: null });
          hadPreview = true;
          diag.intent = 'preview';
          events.push({ type: 'preview', preview });
          return { name: toolName, data: providerResult('preview_order', { confirmation_id, ...data }) };
        }

        if (toolName === 'cancel_order') {
          const parsed = mcpTools.cancel_order.input.safeParse(rawArgs);
          if (!parsed.success) return { name: toolName, error: 'INVALID_INPUT', detail: 'Pass a valid order_id UUID.' };
          if (hasUnsafeMutationFraming(input.text) || hasNegation(input.text)) {
            diag.safe_rejection = 'ACTION_REQUIRES_USER';
            return { name: toolName, error: 'ACTION_REQUIRES_USER', detail: 'Do not cancel on a negated, conditional, or uncertain statement. Clarify first.' };
          }
          const order = await call('cancel_order', parsed.data);
          hadOrderCancel = true;
          diag.intent = 'order_cancel';
          events.push({ type: 'order', order });
          return { name: toolName, data: providerResult('cancel_order', order) };
        }
      } catch (error) {
        if (error instanceof ToolRejection) {
          diag.safe_rejection = error.code;
          return { name: toolName, error: error.code, detail: friendlyToolError(error) };
        }
        throw error;
      }
      return { name: toolName, error: 'TOOL_ERROR', detail: 'Unhandled tool.' };
    };

    for (let step = 0; step < maxAgentSteps; step++) {
      signal.throwIfAborted();
      let output;
      try {
        output = await invokeProvider(stepProvider, { ...buildContext(), observations: [...observations], signal },
          publish, turn, diag, provider.reportsRequests, options.evaluationPacing);
      } catch (error) {
        // If we already fetched discovery results before a transient provider error, surface them cleanly.
        if (error instanceof ProviderFailure && ['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(error.code) &&
          latestSearchDishes && latestSearchDishes.length > 0 && !hadCartWrite && !hadPreview) {
          finalizeSuggestions();
          events.push({ type: 'assistant', text: t(
            'Here are eligible options matching your restrictions.',
            'Ye kuch eligible options hain aapke restrictions ke hisaab se.',
            'ये आपके प्रतिबंधों के अनुसार उपलब्ध विकल्प हैं।'
          ) });
          changes.clarification = null;
          return;
        }
        throw error;
      }

      if (output.type === 'answer' || output.type === 'clarify') {
        finalizeSuggestions(output.text);
        if (output.type === 'clarify' && !hadCartWrite && !hadPreview) {
          if (isSafeModelProse(output.text, { hadCartWrite, hadOrderWrite: false, hadOrderCancel })) {
            clarify(output.text);
          } else {
            clarify(t('What dish or cuisine are you in the mood for?', 'Kaunsi dish ya cuisine khane ka mann hai?', 'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'));
          }
          return;
        }
        const text = output.text;
        if (isSafeModelProse(text, { hadCartWrite, hadOrderWrite: false, hadOrderCancel })) {
          const isPureClarification = !hadCartWrite && !hadPreview && !suggestionsEmitted && !hadOrderRead && !hadOrderCancel && text.includes('?');
          if (isPureClarification) {
            clarify(text);
          } else {
            events.push({ type: 'assistant', text });
            changes.clarification = null;
          }
        } else if (hadCartWrite) {
          const lastCart = events.findLast(ev => ev.type === 'cart');
          events.push({ type: 'assistant', text: lastCart
            ? t(`Your basket is updated. Total is ₹${lastCart.cart.total}.`, `Basket update ho gaya! Total ₹${lastCart.cart.total} hai.`, `आपका बास्केट अपडेट हो गया। कुल अमाउंट ₹${lastCart.cart.total} है।`)
            : t('Your basket has been updated.', 'Basket update ho gaya.', 'आपका बास्केट अपडेट हो गया।') });
          changes.clarification = null;
        } else if (hadPreview) {
          events.push({ type: 'assistant', text: t('I’ve prepared your order preview above. Please review and confirm when ready.', 'Order preview upar ready hai. Review karke confirm karein.', 'आपका ऑर्डर प्रीव्यू ऊपर तैयार है। जांचकर पुष्टि करें।') });
          changes.clarification = null;
        } else if (suggestionsEmitted) {
          events.push({ type: 'assistant', text: t('Here are eligible options matching your restrictions.', 'Ye kuch eligible options mil gaye hain.', 'ये आपके प्रतिबंधों के अनुसार उपलब्ध विकल्प हैं।') });
          changes.clarification = null;
        } else {
          const failedOrder = [...observations].reverse().find(obs =>
            (obs.name === 'track_order' || obs.name === 'cancel_order') && 'error' in obs && obs.error);
          if (failedOrder && 'error' in failedOrder && typeof failedOrder.error === 'string') {
            const msg = failedOrder.error === 'NOT_FOUND'
              ? t('I could not find that order for your account.', 'Mujhe aapke account ke liye woh order nahi mila.', 'मुझे आपके खाते के लिए वह ऑर्डर नहीं मिला।')
              : (failedOrder.detail ?? friendlyToolError(new ToolRejection(safeCode(failedOrder.error))));
            events.push({ type: 'assistant', text: msg });
            changes.clarification = null;
          } else {
            clarify(t('What dish or cuisine are you in the mood for?', 'Kaunsi dish ya cuisine khane ka mann hai?', 'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'));
          }
        }
        return;
      }

      if (output.type === 'action') {
        diag.safe_rejection = 'ACTION_REQUIRES_USER';
        events.push(problem('ACTION_REQUIRES_USER', 'The proposed action requires explicit user authorization.'));
        return;
      }

      if (output.type === 'intent') {
        // Legacy fallback if a custom test provider emits interpret_intent.
        diag.safe_rejection = 'ACTION_REQUIRES_USER';
        clarify(t('What dish or cuisine are you in the mood for?', 'Kaunsi dish ya cuisine khane ka mann hai?', 'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'));
        return;
      }

      const batch = output.type === 'tools' ? output.calls : [{ name: output.name, args: output.args }];
      // Execute set_chat_filters FIRST within a batch so sibling searches/writes inherit tightened rules,
      // while preserving exact original index order in observations[] for Gemini's tool-call pairing.
      const order = batch.map((c, idx) => ({ c, idx }))
        .sort((a, b) => (a.c.name === 'set_chat_filters' ? 0 : 1) - (b.c.name === 'set_chat_filters' ? 0 : 1) || a.idx - b.idx);
      const results: ProviderObservation[] = new Array(batch.length);
      for (const { c, idx } of order) {
        results[idx] = await executeOneCall(c.name, c.args);
      }
      observations.push(...results);

      if (blockedUnverifiedWrite) {
        clarify(t(
          'The catalogue cannot verify that allergy or ingredient exclusion. Update your shopping restrictions or start a new chat to continue.',
          'Catalogue is allergy ya exclusion ko verify nahi kar sakta. Recommendations ya checkout se pehle shopping restrictions update karein ya nayi chat shuru karein.',
          'कैटलॉग इस एलर्जी या एक्सक्लूज़न को सत्यापित नहीं कर सकता। सुझाव या चेकआउट से पहले शॉपिंग प्रतिबंध अपडेट करें या नई चैट शुरू करें।'
        ));
        return;
      }
    }

    finalizeSuggestions();
    if (!hadCartWrite && !hadPreview && !suggestionsEmitted) {
      events.push(problem('TOOL_LIMIT', friendlyToolError(new ToolRejection('TOOL_LIMIT'))));
    }
  }

  return {
    async context(req: Request) {
      const principal = await account(req);
      const parsedCity = catalogueCity.safeParse(principal.profile.city);
      if (!parsedCity.success) throw unauthenticated();
      const now = clock();
      const time = resolveTimeContext(now);
      const weatherResult = await weatherProvider.getCurrent(parsedCity.data);
      return buildGenieContextResponse(parsedCity.data, time, weatherResult, now);
    },
    async create(req: Request) { return state.create((await account(req)).id); },
    async list(req: Request, page?: ListPage) { return state.list((await account(req)).id, page); },
    async history(req: Request, id: string, page?: HistoryPage) { return state.history((await account(req)).id, z.uuid().parse(id), page); },
    async getTurn(req: Request, id: string, message_id: string) { return state.getTurn((await account(req)).id, id, message_id); },
    send
  };
}

function hasNegation(text: string): boolean {
  return /(?<![\p{L}\p{M}\p{N}])(?:don['’]?t|do not|not|never|wait|hold on|pause|stop|nahi|nahin|nai|mat|ruko|नहीं|नही|मत|रुको)(?![\p{L}\p{M}\p{N}])/iu.test(text);
}

function toSuggestion(dish: CardDish, privateValues: readonly (string | null | undefined)[]) {
  return {
    id: dish.id,
    restaurant_id: dish.restaurant_id,
    restaurant_name: redact(dish.restaurant_name, privateValues).slice(0, 180),
    name: redact(dish.name, privateValues).slice(0, 180),
    price: dish.price,
    eta_minutes: dish.eta_minutes,
  };
}

function applySoftFilters<T extends { name: string; price: number }>(dishes: readonly T[], constraints: z.output<typeof shoppingConstraints>): T[] {
  const excludedIngs = constraints.exclude_ingredients ?? [];
  return dishes.filter(dish => {
    if (constraints.min_dish_price !== undefined) {
      if (constraints.min_price_exclusive ? !(dish.price > constraints.min_dish_price) : !(dish.price >= constraints.min_dish_price)) return false;
    }
    if (constraints.max_dish_price !== undefined) {
      if (constraints.max_price_exclusive ? !(dish.price < constraints.max_dish_price) : !(dish.price <= constraints.max_dish_price)) return false;
    }
    if (excludedIngs.length) {
      const normName = normalized(dish.name);
      if (excludedIngs.some(ing => ing === 'rice' ? /\b(?:rice|biryani|pulao|khichdi|fried rice|jeera rice)\b/.test(normName) : normName.includes(ing))) {
        return false;
      }
    }
    return true;
  });
}

function prioritizeMentioned<T extends { name: string }>(dishes: readonly T[], text: string): T[] {
  const normText = ` ${normalized(text)} `;
  const mentioned: T[] = [];
  const rest: T[] = [];
  for (const d of dishes) {
    const base = normalized(d.name.replace(/\s*\([^()]*\)$/, ''));
    if (normText.includes(` ${normalized(d.name)} `) || (base.length >= 4 && normText.includes(` ${base} `))) {
      mentioned.push(d);
    } else {
      rest.push(d);
    }
  }
  return [...mentioned, ...rest];
}

function pickDiverseTop<T extends { restaurant_id: string; name: string }>(candidates: readonly T[], dedupeByBaseName: boolean, limit = 3): T[] {
  const seenRestBase = new Set<string>();
  const deduped = dedupeByBaseName
    ? candidates.filter(dish => {
      const base = normalized(dish.name.replace(/\s*\([^()]*\)$/, ''));
      const key = `${dish.restaurant_id}:${base}`;
      if (seenRestBase.has(key)) return false;
      seenRestBase.add(key);
      return true;
    })
    : [...candidates];
  const seenRest = new Set<string>();
  const picked: T[] = [];
  const overflow: T[] = [];
  for (const dish of deduped) {
    if (picked.length >= limit) break;
    if (!seenRest.has(dish.restaurant_id)) {
      seenRest.add(dish.restaurant_id);
      picked.push(dish);
    } else {
      overflow.push(dish);
    }
  }
  for (const dish of overflow) {
    if (picked.length >= limit) break;
    picked.push(dish);
  }
  return picked;
}

function inferRecommendedOption(
  history: { receipt: GenieEvent[] | null }[],
  suggestions: readonly { id: string; name: string }[],
  privateValues: readonly (string | null | undefined)[]
): string | undefined {
  if (suggestions.length === 0) return undefined;
  for (const turn of [...history].reverse()) {
    const assistant = turn.receipt?.findLast(ev => ev.type === 'assistant');
    if (!assistant || assistant.type !== 'assistant') continue;
    const normText = ` ${normalized(assistant.text)} `;
    const matches = suggestions.filter(s => normText.includes(` ${normalized(s.name)} `));
    if (matches.length === 1) return `${redact(matches[0].name, privateValues).slice(0, 120)} (${matches[0].id})`;
    // Also detect explicit pick phrasing ("I'd pick X", "I'd lean toward X", "recommend X")
    for (const s of suggestions) {
      const escaped = normalized(s.name).replace(/\s+/g, '\\s+');
      if (new RegExp(`(?:i['’]?d\\s+(?:pick|choose|recommend|go with|lean toward)|my\\s+(?:top\\s+)?pick\\s+is|recommend)\\s+(?:the\\s+)?${escaped}\\b`, 'i').test(normalized(assistant.text))) {
        return `${redact(s.name, privateValues).slice(0, 120)} (${s.id})`;
      }
    }
  }
  return undefined;
}

async function buildPreferenceSummary(
  db: PrismaClient,
  memory: Awaited<ReturnType<typeof readPreferences>>,
  privateValues: readonly (string | null | undefined)[],
  signal: AbortSignal
) {
  const topDishIds = [...memory.dishes.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].recent - a[1].recent)
    .slice(0, 5)
    .map(([id]) => id);
  const topCuisines = [...memory.cuisines.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].recent - a[1].recent)
    .slice(0, 3)
    .map(([cuisine]) => cuisine);
  const dishRows = topDishIds.length
    ? await abortable(db.dish.findMany({ where: { id: { in: topDishIds } }, select: { id: true, name: true } }), signal)
    : [];
  const nameMap = new Map(dishRows.map(d => [d.id, redact(d.name, privateValues).slice(0, 80)]));
  return {
    top_dishes: topDishIds.map(id => nameMap.get(id)).filter((v): v is string => Boolean(v)),
    top_cuisines: topCuisines,
  };
}

async function handleGroupOrderQuery(
  db: PrismaClient,
  clock: () => Date,
  userId: string,
  t: (en: string, hinglish: string, hi: string) => string,
  events: Receipt
) {
  const groupSvc = createGroupService(db, clock);
  const groupCheckoutSvc = createGroupCheckoutService(db, clock);
  const { groups } = await groupSvc.listGroups(userId, { limit: 20 });
  const placed = groups.filter(g => g.status === 'PLACED');
  if (placed.length === 0) {
    events.push({ type: 'assistant', text: t(
      'You do not have any placed group orders yet. Open Group orders in the sidebar to create or join one.',
      'Abhi aapka koi placed group order nahi hai. Sidebar se Group orders khol kar naya group bana ya join kar sakte hain.',
      'अभी आपका कोई प्लेस्ड ग्रुप ऑर्डर नहीं है। साइडबार से Group orders खोलें।'
    ) });
    return;
  }
  const snapshots = (await Promise.all(
    placed.slice(0, 5).map(async g => {
      try {
        const order = await groupCheckoutSvc.getGroupOrder(userId, g.id);
        return { group: g, order };
      } catch {
        return null;
      }
    })
  )).filter((x): x is NonNullable<typeof x> => x !== null);
  if (snapshots.length === 0) {
    events.push({ type: 'assistant', text: t(
      'I could not find an accessible group order for your account. Open Group orders to check your groups.',
      'Aapke account ke liye koi accessible group order nahi mila. Group orders section check karein.',
      'आपके खाते के लिए कोई उपलब्ध ग्रुप ऑर्डर नहीं मिला। Group orders देखें।'
    ) });
    return;
  }
  const active = snapshots.filter(s => s.order.status !== 'DELIVERED' && s.order.status !== 'CANCELLED');
  const candidates = active.length > 0 ? active : snapshots;
  if (candidates.length > 1) {
    const list = candidates
      .map(s => `${s.group.name ? `${s.group.name} (` : ''}${s.order.restaurant_name}${s.group.name ? ')' : ''} — ${s.order.status.replaceAll('_', ' ')} (₹${s.order.total})`)
      .join('; ');
    events.push({ type: 'assistant', text: t(
      `You have ${candidates.length} group orders: ${list}. Open Group orders or Orders to view full details for the one you want.`,
      `Aapke ${candidates.length} group orders hain: ${list}. Poori details ke liye Orders ya Group orders kholein.`,
      `आपके ${candidates.length} ग्रुप ऑर्डर हैं: ${list}। पूरी जानकारी के लिए Orders या Group orders खोलें।`
    ) });
    return;
  }
  const { group, order } = candidates[0];
  const byMember = new Map<string, { label: string; total: number; items: string[] }>();
  for (const c of order.contributions) {
    const rowItem = byMember.get(c.user_id) ?? { label: c.display_label, total: 0, items: [] };
    rowItem.total += c.line_total;
    rowItem.items.push(`${c.quantity} × ${c.dish_name}`);
    byMember.set(c.user_id, rowItem);
  }
  const breakdown = [...byMember.entries()]
    .map(([uid, info]) => `${uid === userId ? `${info.label} (you)` : info.label}: ${info.items.join(', ')} (₹${info.total})`)
    .join(' · ');
  const title = group.name ? `${group.name} (${order.restaurant_name})` : order.restaurant_name;
  if (order.status === 'DELIVERED') {
    events.push({ type: 'assistant', text: t(
      `Your group order from ${title} has been delivered! (Simulated delivery) Total: ₹${order.total}. Breakdown: ${breakdown}. Open Group orders to view details.`,
      `${title} ka group order deliver ho chuka hai! (Simulated delivery) Total: ₹${order.total}. Breakdown: ${breakdown}. Details ke liye Group orders kholein.`,
      `${title} का ग्रुप ऑर्डर डिलीवर हो चुका है! (सिमुलेटेड डिलीवरी) कुल: ₹${order.total}। विवरण: ${breakdown}।`
    ) });
  } else if (order.status === 'CANCELLED') {
    events.push({ type: 'assistant', text: t(
      `Your group order from ${title} was cancelled. Open Group orders to view details.`,
      `${title} ka group order cancel ho gaya tha. Details ke liye Group orders kholein.`,
      `${title} का ग्रुप ऑर्डर रद्द हो गया था।`
    ) });
  } else {
    const statusText = order.status.replaceAll('_', ' ').toLowerCase();
    const remainingMin = Math.max(0, Math.round((new Date(order.estimated_delivery_at).getTime() - clock().getTime()) / 60_000));
    events.push({ type: 'assistant', text: t(
      `Your group order from ${title} is currently ${statusText} (estimated ~${remainingMin} min, simulated). Total: ₹${order.total}. Breakdown: ${breakdown}. Open Group orders for live tracking.`,
      `${title} ka group order abhi ${statusText} hai (estimated ~${remainingMin} min, simulated). Total: ₹${order.total}. Breakdown: ${breakdown}. Live tracking ke liye Group orders kholein.`,
      `${title} का ग्रुप ऑर्डर अभी ${statusText} है (अनुमानित ~${remainingMin} मिनट, सिमुलेटेड)। कुल: ₹${order.total}। विवरण: ${breakdown}।`
    ) });
  }
}

function friendlyToolError(error: ToolRejection): string {
  switch (error.code) {
    case 'EMPTY_CART':
      return 'Your basket is empty right now. Add a dish first before reviewing your order.';
    case 'CART_CONFLICT':
      return 'Your basket already has dishes from another restaurant. Keep your current basket, or clear it first if you would like to switch.';
    case 'ADDRESS_REQUIRED':
      return 'Add a delivery address (simulated delivery only) before reviewing your order.';
    case 'BUDGET_EXCEEDED':
      return error.total !== undefined
        ? (error.detail ?? `That would bring the cart to ₹${error.total}. Set a new shopping budget or choose a smaller quantity.`)
        : 'That exceeds your current budget limit. Choose a smaller quantity or lower-priced dish.';
    case 'CART_CHANGED':
      return 'The cart or profile changed. Review it before trying again.';
    case 'CLOSED':
      return 'That restaurant is currently closed and cannot take orders.';
    case 'DIET_CONFLICT':
      return 'That conflicts with your active dietary restriction.';
    case 'ALLERGEN_CONFLICT':
      return 'That dish contains a listed allergen you are avoiding.';
    case 'ALLERGEN_UNKNOWN':
      return 'An allergen on that dish or in your restrictions cannot be verified by the catalogue.';
    case 'OUTSIDE_CITY':
      return 'That restaurant is outside your saved delivery city.';
    case 'PREVIEW_EXPIRED':
      return 'That order preview expired. Request a fresh review when you are ready.';
    case 'PREVIEW_STALE':
      return 'Your basket or profile changed since that preview. Request a fresh review.';
    case 'CANNOT_CANCEL':
      return 'This order can no longer be cancelled because it has already been dispatched or completed.';
    case 'NOT_FOUND':
      return 'I could not find that item, restaurant, or order for your account.';
    case 'TOOL_LIMIT':
      return 'That took too many steps to finish safely. Try rephrasing your request more simply.';
    default:
      return 'The requested action was rejected.';
  }
}

function rejectedCheckout(error: ToolRejection, changes: Prisma.GenieConversationUpdateInput) {
  Object.assign(changes, invalidated, { phase: error.code === 'PREVIEW_EXPIRED' ? 'EXPIRED' : 'INVALIDATED' });
  return problem(error.code, 'Checkout changed or expired. Request a fresh preview.');
}

type CartAction =
  | { type: 'add'; args: { dish_id: string; restaurant_id?: string; quantity: number } }
  | { type: 'edit'; args: Extract<ProposedAction, { type: 'edit' }>['args'] };

async function editCart(db: PrismaClient, action: CartAction, call: Call,
  policy: ReturnType<typeof shoppingPolicy>, profile_revision: number, snapshot?: McpOutput<'view_cart'>) {
  const cart = snapshot ?? await call('view_cart', {});
  const guard = { cart_id: cart.id, cart_version: cart.version, profile_revision,
    ...policy.rules, budget_override: policy.budgetOverride };
  const args = action.args;
  if ('action' in args && (args.action === 'clear' || (args.action === 'set_quantity' && args.quantity === 0))) {
    return call('edit_cart', args, guard);
  }
  let restaurant_id = action.type === 'add' ? action.args.restaurant_id : cart.restaurant_id;
  if (action.type === 'add' && !restaurant_id) {
    const dishRow = await db.dish.findUnique({ where: { id: action.args.dish_id }, select: { restaurant_id: true } });
    restaurant_id = dishRow?.restaurant_id;
  }
  if (!restaurant_id) throw new ToolRejection('NOT_FOUND');
  if (cart.restaurant_id && cart.restaurant_id !== restaurant_id) throw new ToolRejection('CART_CONFLICT');
  const menu = await call('get_menu', { restaurant_id, ...policy.filters, budget: policy.budgetOverride });
  const target = 'replacement_dish_id' in args ? args.replacement_dish_id : args.dish_id;
  const dish = menu.dishes.find(entry => entry.id === target);
  if (!dish) throw new ToolRejection('NOT_FOUND');
  const prior = cart.items.find(line => line.dish.id === args.dish_id);
  const quantity = args.quantity + (action.type === 'add' ? prior?.quantity ?? 0 : 0);
  const lines = [...cart.items.filter(line => line !== prior), { dish, quantity }];
  const conflict = policy.check(lines);
  if (conflict) {
    const prospective = lines.reduce((sum, line) => sum + line.dish.price * line.quantity, 0);
    const detail = conflict === 'BUDGET_EXCEEDED' && policy.rules.ceiling !== undefined
      ? (lines.length === 1
        ? `That would bring the cart to ₹${prospective} (${quantity} × ₹${dish.price}), which exceeds your ₹${policy.rules.ceiling} budget limit. I left your basket unchanged.`
        : `That would bring the cart to ₹${prospective}, which exceeds your ₹${policy.rules.ceiling} budget limit. I left your basket unchanged.`)
      : undefined;
    throw new ToolRejection(conflict, undefined, prospective, detail);
  }
  return action.type === 'add'
    ? call('add_to_cart', { ...action.args, budget: policy.budgetOverride }, guard)
    : call('edit_cart', action.args, guard);
}

async function invokeProvider(step: GenieProvider['step'], input: ProviderInput, publish: (event: GenieEvent) => void,
  turn: ExecutionBudget, diag: TurnDiagnostics, reportsRequests?: true, evaluationPacing?: true) {
  const started = performance.now();
  const budget = executionBudget(providerTimeoutMs);
  const deadline = () => Math.min(budget.deadline(), turn.deadline());
  const signal = AbortSignal.any([input.signal, budget.signal]);
  let usage: z.output<typeof providerStep>['usage'];
  let requests = reportsRequests ? 0 : 1;
  try {
    signal.throwIfAborted();
    const result = providerStep.safeParse(await abortable(step({ ...input, signal, deadline: deadline(), currentDeadline: deadline,
      ...(evaluationPacing && { pauseForPacing: wait => pauseForPacing(turn, budget, wait) }), onRequest: () => requests++ }), signal));
    if (!result.success) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
    usage = result.data.usage;
    return result.data.output;
  } catch (error) {
    if (input.signal.aborted) throw new ProviderFailure('TURN_CANCELLED');
    if (budget.signal.aborted) throw new ProviderFailure('PROVIDER_TIMEOUT');
    throw error instanceof ProviderFailure ? error : new ProviderFailure('PROVIDER_INVALID_RESPONSE');
  } finally {
    const elapsed = Math.round(performance.now() - started);
    diag.provider_requests += requests;
    diag.provider_latency_ms += elapsed;
    budget.close();
    publish({ type: 'usage', requests, duration_ms: elapsed,
      ...(usage?.input_tokens !== undefined ? { input_tokens: usage.input_tokens } : {}),
      ...(usage?.output_tokens !== undefined ? { output_tokens: usage.output_tokens } : {}) });
  }
}

function providerMessage(code: string) {
  if (code === 'PROVIDER_RATE_LIMIT') return 'The assistant is currently rate limited. Try again later.';
  if (code === 'PROVIDER_QUOTA_EXHAUSTED') return 'The assistant has exhausted its current provider quota. Try again after it resets.';
  if (code === 'PROVIDER_TIMEOUT') return 'The assistant timed out. Try again when ready.';
  if (code === 'TURN_CANCELLED') return 'The turn was cancelled.';
  return 'The assistant could not finish this request.';
}

type DiscoveryData = McpOutput<'search_restaurants'> | McpOutput<'get_menu'>;

function discoveryDishes(data: DiscoveryData): CardDish[] {
  return 'restaurants' in data
    ? data.restaurants.flatMap(restaurant => restaurant.dishes.map(dish => ({
      id: dish.id,
      restaurant_id: dish.restaurant_id,
      restaurant_name: restaurant.name,
      name: dish.name,
      price: dish.price,
      eta_minutes: dish.eta_minutes,
      rating: dish.rating,
      spice_level: dish.spice_level,
    })))
    : data.dishes.map(dish => ({
      id: dish.id,
      restaurant_id: dish.restaurant_id,
      restaurant_name: data.restaurant.name,
      name: dish.name,
      price: dish.price,
      eta_minutes: dish.eta_minutes,
      rating: dish.rating,
      spice_level: dish.spice_level,
    }));
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal) {
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

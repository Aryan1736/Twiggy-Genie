import { addAbortListener } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Request } from 'express';
import { z } from 'zod';
import { genieMessage, previewDisplay, shoppingConstraints, type GenieEvent } from '../../shared/genie.ts';
import type { CartGuard } from '../../shared/genie-cart.ts';
import { orderId } from '../../shared/checkout.ts';
import { mcpTools, type McpInput, type McpOutput, type McpToolName } from '../../shared/mcp.ts';
import { createAuth } from '../auth.ts';
import type { Config } from '../config.ts';
import { unauthenticated } from '../errors.ts';
import { Prisma, type GenieConversation, type PrismaClient } from '../generated/prisma/client.ts';
import { cartItemQuestion, describeCartMutation, lastSuggestions, ownedOrderReference, resolveAction, type Call } from './actions.ts';
import { categoryTerm, discoveryReply, foodCategory, foodPreferenceQuestion, lacksFoodPreference, matchesFoodCategory, type FoodCategory } from './discovery.ts';
import { createGeminiProvider, providerTimeoutMs } from './gemini.ts';
import { executionBudget, pauseForPacing, type ExecutionBudget } from './execution-budget.ts';
import { buildGenieContextResponse, contextualIntroText, rankByContext, type WeatherSourceKind } from '../context/recommendations.ts';
import { resolveTimeContext } from '../context/time.ts';
import { createWeatherProvider, type WeatherProvider } from '../context/weather.ts';
import { catalogueCity } from '../../shared/http.ts';
import { alternativeDishTerms, basketQuery, comparisonTerms, contextualRequest, detectResponseLanguage, differentFromPrevious, groupOrderQuery, hungerRequest, isClearBudget, isTaskReset, looksLikeConfirmation, mutationIntent, needsSpendingScope, normalized, orderRequest, preferenceRequest, qualitativeCravingTerms, recommendationAdviceRequest, requestedDish, shoppingFromText, simpleCourseRequest, wantsNonVeg, wantsPreview, type ResponseLanguage } from './language.ts';
import { createGroupService } from '../group/service.ts';
import { createGroupCheckoutService } from '../group/checkout.ts';
import { createGenieMcp, type AccountPrincipal } from './mcp.ts';
import { rankByPreferences, readPreferences } from './preferences.ts';
import {
  allowedTools, isReadTool, providerMessages, providerResult, providerStep, safeCart, safeCode, ProviderFailure,
  type GenieProvider, type ProviderInput, type ProviderObservation, type ProposedAction
} from './provider.ts';
import { redact } from './redaction.ts';
import { shoppingPolicy } from './shopping.ts';
import { createGenieState, invalidated, problem, type HistoryPage, type ListPage, type Message, type Receipt } from './state.ts';
import { traceInput, traceResult } from './trace.ts';

type TurnObserver = { started(): void; progress(index: number, event: GenieEvent): void };
const turnTimeoutMs = 45_000;
const evaluationWallTimeoutMs = 57_000;

class ToolRejection extends Error {
  readonly code: string;
  readonly order?: string;
  readonly total?: number;
  constructor(code: string, order?: string, total?: number) {
    super(code);
    this.code = code;
    this.order = order;
    this.total = total;
  }
}

export function createGenie(db: PrismaClient, config: Config, options: {
  provider?: GenieProvider; clock?: () => Date; transportFetch?: typeof fetch;
  evaluationPacing?: true; weatherProvider?: WeatherProvider;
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
    const changes: Prisma.GenieConversationUpdateInput = {};
    const { call, close } = toolSession(principal, signal, publish);
    try {
      observer?.started();
      await run(principal, row, input, signal, turn, call, events, changes, privateValues, publish);
    } catch (error) {
      if (row.phase === 'PLACING_FIRST') {
        Object.assign(changes, invalidated);
        if (!(error instanceof ToolRejection) || error.code === 'INTERNAL_ERROR' || error.code === 'PREVIEW_USED') {
          events.push(problem('RENEW_APPROVALS', 'The first high-value approval could not be confirmed. Request a fresh preview and approve both stages again.', 'uncertain'));
        } else events.push(rejectedCheckout(error, changes));
      } else if (row.phase === 'PLACING_FINAL') {
        if (error instanceof ToolRejection && ['PREVIEW_EXPIRED', 'PREVIEW_STALE', 'EMPTY_CART', 'NOT_FOUND',
          'ADDRESS_REQUIRED', 'CLOSED', 'OUTSIDE_CITY', 'ALLERGEN_CONFLICT', 'ALLERGEN_UNKNOWN', 'DIET_CONFLICT',
          'BUDGET_EXCEEDED', 'MENU_MISMATCH'].includes(error.code)) {
          events.push(rejectedCheckout(error, changes));
        } else {
          events.push(problem('PLACEMENT_UNCERTAIN', 'Placement may have completed. Use recovery for this checkout.', 'uncertain'));
        }
      } else if (error instanceof ToolRejection && error.code !== 'INTERNAL_ERROR') {
        const message = error.code === 'CART_CONFLICT'
          ? 'Your basket already has dishes from another restaurant. Keep your current basket, or clear it first if you would like to switch.'
          : error.code === 'ADDRESS_REQUIRED'
            ? 'Add a delivery address (simulated delivery only) before reviewing your order.'
            : error.code === 'BUDGET_EXCEEDED' && error.total !== undefined
              ? `That would bring the cart to ₹${error.total}. Set a new shopping budget or choose a smaller quantity.`
              : error.code === 'CART_CHANGED' ? 'The cart or profile changed. Review it before trying again.'
                : 'The requested action was rejected.';
        events.push(problem(error.code, message));
      } else if (error instanceof ProviderFailure) {
        events.push(problem(error.code, providerMessage(error.code)));
      } else {
        const uncertain = events.some(event => event.type === 'tool' && event.outcome === 'uncertain' &&
          ['add_to_cart', 'edit_cart', 'cancel_order'].includes(event.name));
        events.push(uncertain
          ? problem('MUTATION_UNCERTAIN', 'Refresh the cart or order status before requesting another change.', 'uncertain')
          : problem(signal.aborted ? 'TURN_CANCELLED' : 'SERVICE_UNAVAILABLE', 'The turn could not finish.'));
      }
    } finally {
      turn.close();
      await close();
    }
    return state.finish(principal.id, id, input.message_id, row.active_until!, events, changes);
  }

  function toolSession(principal: AccountPrincipal, signal: AbortSignal, publish: (event: GenieEvent) => void) {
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
          publish({ type: 'tool', name, call_id, outcome, ...(code ? { code } : {}),
            ...(data ? { result: traceResult(data) } : {}), duration_ms: Math.round(performance.now() - started) });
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
    publish: (event: GenieEvent) => void) {
    const lang = detectResponseLanguage(input.text);
    const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
    const action = input.action ?? (input.reply_to ? { type: 'consent' as const, ...input.reply_to }
      : wantsPreview(input.text) ? { type: 'preview' as const } : undefined);
    if (!action && groupOrderQuery(input.text)) {
      const groupSvc = createGroupService(db, clock);
      const groupCheckoutSvc = createGroupCheckoutService(db, clock);
      const { groups } = await groupSvc.listGroups(principal.id, { limit: 20 });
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
            const order = await groupCheckoutSvc.getGroupOrder(principal.id, g.id);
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
        .map(([uid, info]) => `${uid === principal.id ? `${info.label} (you)` : info.label}: ${info.items.join(', ')} (₹${info.total})`)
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
      return;
    }
    const clarify = (text: string) => {
      changes.clarification = text;
      events.push({ type: 'clarification', text });
    };
    const request = !action && orderRequest(input.text);
    if (request) {
      if ('question' in request) { clarify(request.question); return; }
      const history = await state.history(principal.id, row.id);
      const order_id = ownedOrderReference(request.reference, history.turns, request.latest);
      if (!order_id) clarify(request.tool === 'track_order'
        ? t('Which order should I track? Send its order ID.', 'Kaunsa order track karna hai? Uska order ID bhejein.', 'कौन सा ऑर्डर ट्रैक करना है? उसका ऑर्डर आईडी भेजें।')
        : t('Which order should I cancel? Send its order ID.', 'Kaunsa order cancel karna hai? Uska order ID bhejein.', 'कौन सा ऑर्डर रद्द करना है? उसका ऑर्डर आईडी भेजें।'));
      else {
        const order = await call(request.tool, { order_id });
        events.push({ type: 'order', order });
        if (request.tool === 'track_order') {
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
    const { city, diet, allergens, budget } = principal.profile;
    const saved = { city, diet, allergens, budget: budget ?? undefined };
    const priorShopping = shoppingConstraints.parse(row.constraints);
    const shopping = !action ? shoppingFromText(input.text, priorShopping) : priorShopping;
    const emptyBasketQuestion = 'Your basket is empty right now. Tell me what you’d like to add!';
    const answering = row.clarification === foodPreferenceQuestion || row.clarification === cartItemQuestion || row.clarification === emptyBasketQuestion;
    if (!action && answering) {
      for (const key of ['discovery_budget', 'max_dish_price', 'max_eta_minutes'] as const) {
        if (priorShopping[key] !== undefined && shopping[key] !== undefined) shopping[key] = Math.min(priorShopping[key], shopping[key]);
      }
    }
    const updatedConstraints = !isDeepStrictEqual(priorShopping, shopping);
    if (updatedConstraints) await state.beforeChange(principal.id, row, shopping);
    if (shopping.unverified_allergy && !priorShopping.unverified_allergy) {
      const text = t(
        'The catalogue cannot verify that allergy. Update the shopping restrictions before requesting recommendations or checkout.',
        'Catalogue is allergy ya exclusion ko verify nahi kar sakta. Recommendations ya checkout se pehle shopping restrictions update karein.',
        'कैटलॉग इस एलर्जी या एक्सक्लूज़न को सत्यापित नहीं कर सकता। सुझाव या चेकआउट से पहले शॉपिंग प्रतिबंध अपडेट करें।'
      );
      changes.clarification = text;
      events.push({ type: 'clarification', text });
      return;
    }
    const intent = !action ? mutationIntent(input.text) : undefined;
    const remediation = action?.type === 'edit' && (action.args.action === 'clear' ||
      (action.args.action === 'set_quantity' && action.args.quantity === 0)) ||
      intent?.kind === 'clear' || (intent?.kind === 'set' && intent.count === 0);
    if (priorShopping.unverified_allergy && !remediation &&
      action?.type !== 'cancel' && action?.type !== 'constraints') {
      events.push(problem('ALLERGEN_UNKNOWN', t(
        'The catalogue cannot verify the recorded allergy. Update the shopping restrictions to continue.',
        'Recorded allergy ko catalogue verify nahi kar sakta. Aage badhne ke liye shopping restrictions update karein.',
        'दर्ज की गई एलर्जी को कैटलॉग सत्यापित नहीं कर सकता। आगे बढ़ने के लिए शॉपिंग प्रतिबंध अपडेट करें।'
      )));
      return;
    }
    if (!action && needsSpendingScope(input.text)) {
      await state.beforeChange(principal.id, row);
      clarify('Is that limit for each dish or the whole order?');
      return;
    }
    const policy = shoppingPolicy(saved, shopping);
    if (action?.type === 'consent' || action?.type === 'recover') {
      if (!row.confirmation) throw new Error('Missing claimed checkout credential.');
      const preview = previewDisplay.parse(row.preview);
      let result;
      try {
        result = await call('place_order', { confirmation_id: row.confirmation });
      } catch (error) {
        if (!(error instanceof ToolRejection) || !error.order || row.phase !== 'PLACING_FINAL') throw error;
        // A failed track request leaves the final credential available for later recovery.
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
      if (!input.action) await state.beforeChange(principal.id, row);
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
      const cart = await editCart(action, call, policy, principal.profile.revision);
      changes.cart = safeCart(cart);
      changes.clarification = null;
      events.push({ type: 'cart', cart });
      events.push({ type: 'assistant', text: describeCartMutation(lang, action, cart) });
      return;
    }
    const checkout_pending = !updatedConstraints && (row.phase === 'AWAITING_FIRST' || row.phase === 'AWAITING_SECOND');
    if (checkout_pending && !intent) {
      clarify(t(
        'Use the current checkout prompt to confirm or reject, or request an explicit cart edit.',
        'Current checkout prompt se confirm ya reject karein, ya alag se cart edit request karein.',
        'कृपया वर्तमान चेकआउट प्रॉम्प्ट से पुष्टि या अस्वीकार करें, या अलग से कार्ट बदलाव का अनुरोध करें।'
      ));
      return;
    }
    if (!action && !checkout_pending && looksLikeConfirmation(input.text)) {
      clarify(t(
        'There is no active order preview to confirm yet. Ask me to review your order first, and then you can confirm it.',
        'Abhi koi active order preview nahi hai. Pehle order review karne ko bolein, phir confirm kar sakte hain.',
        'अभी कोई सक्रिय ऑर्डर प्रीव्यू नहीं है। पहले ऑर्डर रिव्यू करने के लिए कहें, फिर पुष्टि करें।'
      ));
      return;
    }
    if (!action && isTaskReset(input.text)) {
      changes.constraints = {};
      changes.clarification = null;
      events.push({ type: 'assistant', text: t(
        'Sure! I’ve reset your search filters (your basket and saved Preferences stay untouched). What are you craving now?',
        'Theek hai! Search filters reset kar diye hain (aapka basket aur saved Preferences safe hain). Ab kya khane ka mann hai?',
        'ठीक है! मैंने खोज फ़िल्टर रीसेट कर दिए हैं (आपका बास्केट और सहेजी गई Preferences सुरक्षित हैं)। अब आप क्या खाना चाहते हैं?'
      ) });
      return;
    }
    if (!action && isClearBudget(input.text)) {
      changes.clarification = null;
      events.push({ type: 'assistant', text: t(
        'Got it — I’ve cleared the temporary budget filter for this chat. Saved Preferences are unchanged.',
        'Theek hai — is chat ka temporary budget filter hata diya hai. Saved Preferences waise hi rahenge.',
        'ठीक है — इस चैट का अस्थायी बजट फ़िल्टर हटा दिया गया है। सहेजी गई Preferences वैसी ही हैं।'
      ) });
      return;
    }
    const basketAsk = !action && !intent && basketQuery(input.text);
    if (basketAsk) {
      const cart = await call('view_cart', {});
      changes.cart = safeCart(cart);
      changes.clarification = null;
      events.push({ type: 'cart', cart });
      if (cart.items.length === 0) {
        events.push({ type: 'assistant', text: t(
          'Your basket is empty right now. Tell me what you’re craving and I’ll find some options!',
          'Aapka basket abhi khali hai. Batao kya khane ka mann hai, badhiya options dhoondh deta hoon!',
          'आपका बास्केट अभी खाली है। बताएं आप क्या खाना चाहते हैं, मैं विकल्प ढूंढ देता हूँ!'
        ) });
      } else if (basketAsk === 'total') {
        events.push({ type: 'assistant', text: t(
          `Your basket total is ₹${cart.total}.`,
          `Aapke basket ka total ₹${cart.total} hai.`,
          `आपके बास्केट का कुल अमाउंट ₹${cart.total} है।`
        ) });
      } else {
        const summary = cart.items.map(item => `${item.quantity} × ${item.dish.name}`).join(', ');
        events.push({ type: 'assistant', text: t(
          `You have ${summary} in your basket. Total is ₹${cart.total}.`,
          `Aapke basket mein ${summary} hai. Total ₹${cart.total} hai.`,
          `आपके बास्केट में ${summary} है। कुल अमाउंट ₹${cart.total} है।`
        ) });
      }
      return;
    }
    async function applyCart(action: Exclude<ProposedAction, { type: 'cancel' }>, snapshot?: McpOutput<'view_cart'>) {
      await state.beforeChange(principal.id, row);
      const cart = await editCart(action, call, policy, principal.profile.revision, snapshot);
      changes.cart = safeCart(cart);
      changes.clarification = null;
      events.push({ type: 'cart', cart });
      events.push({ type: 'assistant', text: describeCartMutation(lang, action, cart) });
    }
    if ((intent?.kind === 'set' || intent?.kind === 'increment' || intent?.kind === 'decrement') && intent.count > 0) {
      if (/\b(?:if|unless|when)\b/i.test(input.text)) { clarify(cartItemQuestion); return; }
      const history = await state.history(principal.id, row.id);
      const resolved = await resolveAction(intent, history.turns, call, policy);
      if ('question' in resolved) clarify(resolved.question);
      else await applyCart(resolved.action, resolved.cart);
      return;
    }
    // Fail fast with clear explanation if a minimum dish price conflicts with an explicit total purchase ceiling.
    if (shopping.min_dish_price !== undefined && shopping.total_limit !== undefined &&
      (shopping.min_dish_price > shopping.total_limit || (shopping.min_price_exclusive && shopping.min_dish_price === shopping.total_limit))) {
      clarify(t(
        `Your minimum dish price (₹${shopping.min_dish_price}) conflicts with your total budget limit (₹${shopping.total_limit}). Would you like to adjust the price filter?`,
        `Aapka minimum price (₹${shopping.min_dish_price}) aapke total budget limit (₹${shopping.total_limit}) se takra raha hai. Kya price filter badlein?`,
        `आपका न्यूनतम मूल्य (₹${shopping.min_dish_price}) आपकी कुल बजट सीमा (₹${shopping.total_limit}) से मेल नहीं खाता। क्या मूल्य फ़िल्टर बदलें?`
      ));
      return;
    }
    const qualitative = !intent && qualitativeCravingTerms(input.text);
    const advice = !intent && !qualitative && recommendationAdviceRequest(input.text);
    if (advice) {
      const history = await state.history(principal.id, row.id);
      const active = lastSuggestions(history.turns);
      if (active.length === 0) {
        clarify(t(
          'I don’t have current options to compare right now. Tell me what you’re craving and I’ll find fresh picks!',
          'Abhi compare karne ke liye koi active options nahi hain. Batao kya khane ka mann hai, naye options dikhata hoon!',
          'अभी तुलना करने के लिए कोई सक्रिय विकल्प नहीं हैं। बताएं आप क्या खाना चाहते हैं, मैं नए विकल्प दिखाता हूँ!'
        ));
        return;
      }
      const picked = advice === 'fastest'
        ? [...active].sort((a, b) => a.eta_minutes - b.eta_minutes || a.price - b.price)[0]
        : [...active].sort((a, b) => a.price - b.price || a.eta_minutes - b.eta_minutes)[0];
      const reason = advice === 'fastest'
        ? t(`it arrives soonest (~${picked.eta_minutes} min, ₹${picked.price})`, `ye sabse jaldi aayega (~${picked.eta_minutes} min, ₹${picked.price})`, `यह सबसे जल्दी आएगा (~${picked.eta_minutes} मिनट, ₹${picked.price})`)
        : t(`it offers the best value at ₹${picked.price} (~${picked.eta_minutes} min)`, `ye ₹${picked.price} mein best value lag raha hai (~${picked.eta_minutes} min)`, `यह ₹${picked.price} में सबसे अच्छा विकल्प है (~${picked.eta_minutes} मिनट)`);
      events.push({ type: 'suggestions', dishes: [picked] });
      events.push({ type: 'assistant', text: t(
        `I’d go with ${picked.name} from ${picked.restaurant_name} — ${reason}. Tap the card if you want me to add it!`,
        `Main ${picked.restaurant_name} ka ${picked.name} recommend karunga — ${reason}. Pasand aaye toh card se add kar lo!`,
        `मैं ${picked.restaurant_name} का ${picked.name} सुझाऊँगा — ${reason}। पसंद आए तो कार्ड से जोड़ लें!`
      ) });
      return;
    }
    const compare = !intent && comparisonTerms(input.text);
    if (compare) {
      const [termA, termB] = compare;
      const [dataA, dataB] = await Promise.all([
        call('search_restaurants', { ...policy.discover({ dish_name: termA }), page: 1, limit: 10 }),
        call('search_restaurants', { ...policy.discover({ dish_name: termB }), page: 1, limit: 10 })
      ]);
      const pickBest = (list: ReturnType<typeof discoveryDishes>) =>
        [...list].sort((a, b) => (b.rating - a.rating) || (a.price - b.price) || (a.eta_minutes - b.eta_minutes))[0];
      const bestA = pickBest(discoveryDishes(dataA));
      const bestB = pickBest(discoveryDishes(dataB));
      const picks = [bestA, bestB].filter((d): d is NonNullable<typeof d> => Boolean(d));
      const options = picks.map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
        id, restaurant_id,
        restaurant_name: redact(restaurant_name, privateValues).slice(0, 180),
        name: redact(name, privateValues).slice(0, 180),
        price, eta_minutes,
      }));
      events.push({ type: 'suggestions', dishes: options });
      if (bestA && bestB) {
        const cheaper = bestA.price <= bestB.price ? bestA : bestB;
        events.push({ type: 'assistant', text: t(
          `${bestA.name} is ₹${bestA.price} (~${bestA.eta_minutes} min, rating ${bestA.rating}), while ${bestB.name} is ₹${bestB.price} (~${bestB.eta_minutes} min, rating ${bestB.rating}). For price and value, I’d lean toward ${cheaper.name}!`,
          `${bestA.name} ₹${bestA.price} ka hai (~${bestA.eta_minutes} min), aur ${bestB.name} ₹${bestB.price} ka (~${bestB.eta_minutes} min). Budget aur value ke hisaab se ${cheaper.name} accha rahega!`,
          `${bestA.name} ₹${bestA.price} (~${bestA.eta_minutes} मिनट) का है, जबकि ${bestB.name} ₹${bestB.price} (~${bestB.eta_minutes} मिनट) का। मूल्य के हिसाब से ${cheaper.name} बेहतर रहेगा!`
        ) });
      } else if (bestA || bestB) {
        const found = bestA ?? bestB;
        const missing = bestA ? termB : termA;
        events.push({ type: 'assistant', text: t(
          `I found ${found.name} (₹${found.price}, ~${found.eta_minutes} min), but no eligible ${missing} options matched right now.`,
          `${found.name} mil gaya (₹${found.price}, ~${found.eta_minutes} min), par ${missing} ka koi eligible match abhi nahi mila.`,
          `${found.name} मिल गया (₹${found.price}, ~${found.eta_minutes} मिनट), लेकिन ${missing} का अभी कोई उपयुक्त विकल्प नहीं मिला।`
        ) });
      } else {
        events.push({ type: 'assistant', text: t(
          `No eligible ${termA} or ${termB} dishes matched your current filters. Want to try another dish?`,
          `Aapke current filters mein ${termA} ya ${termB} ke options nahi mile. Koi aur dish dekhein?`,
          `आपके वर्तमान फ़िल्टर में ${termA} या ${termB} के विकल्प नहीं मिले। क्या कोई अन्य डिश देखें?`
        ) });
      }
      changes.clarification = null;
      return;
    }
    if (qualitative) {
      const searchData = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      const all = discoveryDishes(searchData);
      const matched = all.filter(d => qualitative.terms.some(term => normalized(d.name).includes(term)));
      const source = matched.length ? matched : all;
      const seenBase = new Set<string>();
      const picked = source.filter(d => {
        const base = normalized(d.name.replace(/\s*\([^()]*\)$/, ''));
        if (seenBase.has(base)) return false;
        seenBase.add(base);
        return true;
      }).slice(0, 3);
      const options = picked.map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
        id, restaurant_id,
        restaurant_name: redact(restaurant_name, privateValues).slice(0, 180),
        name: redact(name, privateValues).slice(0, 180),
        price, eta_minutes,
      }));
      events.push({ type: 'suggestions', dishes: options });
      events.push({ type: 'assistant', text: qualitative.kind === 'light'
        ? t(
          'Here are some typically lighter-style options from the catalogue (oil and calorie details are not listed in the dataset).',
          'Ye kuch comparatively halke-style options hain catalogue se (oil aur calorie info dataset mein listed nahi hai).',
          'यहाँ कैटलॉग से कुछ तुलनात्मक रूप से हल्के-स्टाइल विकल्प हैं (तेल या कैलोरी जानकारी डेटासेट में उपलब्ध नहीं है)।'
        )
        : t(
          'Here are some heartier options to keep you full!',
          'Ye kuch badhiya pet-bharne wale options mil gaye hain!',
          'यहाँ कुछ भरपेट विकल्प हैं!'
        ) });
      changes.clarification = null;
      return;
    }
    const wantDifferent = !intent && differentFromPrevious(input.text);
    if (wantDifferent) {
      const history = await state.history(principal.id, row.id);
      const seenIds = new Set<string>();
      const seenBase = new Set<string>();
      for (const turn of history.turns) {
        for (const ev of turn.receipt ?? []) {
          if (ev.type === 'suggestions') {
            for (const d of ev.dishes) {
              seenIds.add(d.id);
              seenBase.add(normalized(d.name.replace(/\s*\([^()]*\)$/, '')));
            }
          }
        }
      }
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      const fresh = discoveryDishes(data).filter(d => {
        const base = normalized(d.name.replace(/\s*\([^()]*\)$/, ''));
        return !seenIds.has(d.id) && !seenBase.has(base);
      });
      const uniqueBase = new Set<string>();
      const selected = fresh.filter(d => {
        const base = normalized(d.name.replace(/\s*\([^()]*\)$/, ''));
        if (uniqueBase.has(base)) return false;
        uniqueBase.add(base);
        return true;
      }).slice(0, 3);
      const options = selected.map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
        id, restaurant_id,
        restaurant_name: redact(restaurant_name, privateValues).slice(0, 180),
        name: redact(name, privateValues).slice(0, 180),
        price, eta_minutes,
      }));
      events.push({ type: 'suggestions', dishes: options });
      events.push({ type: 'assistant', text: options.length
        ? t('Here are a few different options I haven’t shown yet!', 'Ye kuch alag options hain jo pehle nahi dikhaye the!', 'यहाँ कुछ अलग विकल्प हैं जो पहले नहीं दिखाए गए थे!')
        : t('No other distinct options match your current filters right now. Want to try a different cuisine or relax a filter?', 'Aapke current filters mein koi aur alag options nahi mile. Koi aur cuisine ya filter try karein?', 'आपके वर्तमान फ़िल्टर में कोई अन्य अलग विकल्प नहीं मिले। क्या कोई अन्य व्यंजन देखें?') });
      changes.clarification = null;
      return;
    }
    const course = !intent && simpleCourseRequest(input.text);
    const nonVegAsked = !intent && wantsNonVeg(input.text);
    const effectiveDietFilter: 'nonveg' | undefined =
      (shopping.diet ?? saved.diet) === 'nonveg' && (nonVegAsked || shopping.preferred_diet === 'nonveg')
        ? 'nonveg'
        : undefined;
    const hunger = !intent && hungerRequest(input.text);
    const alternativesAsked = !intent && alternativeDishTerms(input.text);
    const rawContextual = !intent ? contextualRequest(input.text) : undefined;
    const contextual = rawContextual && (!course || rawContextual.kind === 'weather' || rawContextual.kind === 'both')
      ? rawContextual : undefined;
    const preference = !intent && !contextual && preferenceRequest(input.text);
    if (alternativesAsked && !contextual) {
      const perTerm: ReturnType<typeof discoveryDishes>[] = [];
      const matchedTerms: string[] = [];
      const missingTerms: string[] = [];
      for (const term of alternativesAsked) {
        const data = await call('search_restaurants', { ...policy.discover({ dish_name: term }), page: 1, limit: 10 });
        const found = discoveryDishes(data);
        if (found.length) {
          matchedTerms.push(term);
          perTerm.push(found);
        } else {
          missingTerms.push(term);
        }
      }
      // Interleave results across matched alternatives for fair variety, deduplicating by dish ID & base name.
      const seenIds = new Set<string>();
      const seenBase = new Set<string>();
      const selected: ReturnType<typeof discoveryDishes> = [];
      const maxLen = Math.max(0, ...perTerm.map(list => list.length));
      for (let idx = 0; idx < maxLen && selected.length < 3; idx++) {
        for (const list of perTerm) {
          const dish = list[idx];
          if (!dish || seenIds.has(dish.id)) continue;
          const base = normalized(dish.name.replace(/\s*\([^()]*\)$/, ''));
          if (seenBase.has(base)) continue;
          seenIds.add(dish.id);
          seenBase.add(base);
          selected.push(dish);
          if (selected.length >= 3) break;
        }
      }
      const options = selected.map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
        id, restaurant_id,
        restaurant_name: redact(restaurant_name, privateValues).slice(0, 180),
        name: redact(name, privateValues).slice(0, 180),
        price, eta_minutes,
      }));
      events.push({ type: 'suggestions', dishes: options });
      const spicyTag = shopping.min_spice && shopping.min_spice >= 3 ? t('spicy ', 'spicy ', 'तीखे ') : '';
      const budgetCap = shopping.discovery_budget ?? shopping.total_limit ?? shopping.shopping_budget;
      const budgetTag = budgetCap !== undefined ? t(` under ₹${budgetCap}`, ` ₹${budgetCap} ke andar`, ` ₹${budgetCap} के अंदर`) : '';
      if (options.length === 0) {
        const label = alternativesAsked.join(t(' or ', ' ya ', ' या '));
        events.push({ type: 'assistant', text: t(
          `No eligible ${spicyTag}${label} dishes matched${budgetTag} right now. Want to try another dish or relax a filter?`,
          `Abhi${budgetTag} koi eligible ${spicyTag}${label} option nahi mila. Koi aur dish ya cuisine dekhein?`,
          `अभी${budgetTag} कोई उपयुक्त ${spicyTag}${label} डिश नहीं मिली। क्या कोई और डिश या व्यंजन देखें?`
        ) });
      } else if (missingTerms.length > 0) {
        const foundLabel = matchedTerms.join(', ');
        const missLabel = missingTerms.join(', ');
        events.push({ type: 'assistant', text: t(
          `Found ${spicyTag}${foundLabel} options${budgetTag} — no eligible ${missLabel} matches right now.`,
          `${spicyTag}${foundLabel} ke options mil gaye${budgetTag} — ${missLabel} mein abhi koi eligible match nahi mila.`,
          `${spicyTag}${foundLabel} के विकल्प मिल गए${budgetTag} — ${missLabel} में अभी कोई उपयुक्त डिश नहीं मिली।`
        ) });
      } else {
        const foundLabel = matchedTerms.join(t(' and ', ' aur ', ' और '));
        events.push({ type: 'assistant', text: t(
          `Here are ${spicyTag}${foundLabel} picks${budgetTag} for you.`,
          `${spicyTag}${foundLabel} ke ye options${budgetTag} mil gaye hain — pasand aaye toh bata dena!`,
          `${spicyTag}${foundLabel} के ये विकल्प${budgetTag} उपलब्ध हैं।`
        ) });
      }
      changes.clarification = null;
      return;
    }
    if (nonVegAsked && (shopping.diet ?? saved.diet) !== 'nonveg') {
      const currentDiet = shopping.diet ?? saved.diet;
      events.push({ type: 'assistant', text: t(
        `Your current diet filter is set to ${currentDiet}, so I cannot recommend non-veg dishes. Update your diet in Preferences if you would like to see non-veg options.`,
        `Aapka current diet filter ${currentDiet} hai, isliye main non-veg dishes nahi dikha sakta. Non-veg options dekhne ke liye Preferences mein diet update karein.`,
        `आपका वर्तमान डाइट फ़िल्टर ${currentDiet} है, इसलिए मैं नॉन-वेज डिश नहीं दिखा सकता। नॉन-वेज विकल्प देखने के लिए Preferences में डाइट बदलें।`
      ) });
      changes.clarification = null;
      return;
    }
    if (hunger && !contextual) {
      const memory = await abortable(readPreferences(db, principal.id, clock()), signal);
      const hasHistory = memory.dishes.size > 0 || memory.cuisines.size > 0;
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      groundDiscovery({ data }, events, undefined, privateValues, false, 'meal',
        hasHistory ? { memory, explicit: false } : undefined, lang, effectiveDietFilter, shopping);
      changes.clarification = null;
      return;
    }
    if (preference) {
      const memory = await abortable(readPreferences(db, principal.id, clock()), signal);
      const hasHistory = memory.dishes.size > 0 || memory.cuisines.size > 0;
      if (!hasHistory && preference.explicit) {
        events.push({ type: 'assistant', text: t(
          'I don’t have completed orders to use yet.',
          'Abhi koi completed order history nahi hai.',
          'अभी तक कोई पूर्ण ऑर्डर इतिहास नहीं है।'
        ) });
        if (!preference.category && !shopping.dish && !shopping.cuisine) {
          clarify(t(foodPreferenceQuestion, 'Kaunsi dish ya cuisine khane ka mann hai?', 'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'));
          return;
        }
      }
      if (hasHistory || preference.explicit || effectiveDietFilter) {
        const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
        groundDiscovery({ data }, events, preference.category, privateValues, false, preference.category ?? (effectiveDietFilter ? 'meal' : undefined),
          hasHistory ? { memory, explicit: preference.explicit } : undefined, lang, effectiveDietFilter, shopping);
        changes.clarification = null;
        return;
      }
    }
    if (contextual) {
      const now = clock();
      const time = resolveTimeContext(now);
      const mealPeriod = contextual.explicitMeal ?? time.mealPeriod;
      let weatherCondition = contextual.userWeather;
      let weatherSource: WeatherSourceKind = contextual.userWeather ? 'user_stated' : 'none';
      let weatherUnavailable = false;
      let temperatureC: number | undefined;
      if (contextual.kind === 'weather' || contextual.kind === 'both') {
        const weatherResult = await weatherProvider.getCurrent(city);
        if (weatherResult.status === 'available') {
          temperatureC = weatherResult.weather.temperature_c;
          if (!contextual.userWeather) {
            weatherCondition = weatherResult.weather.condition;
            weatherSource = 'provider';
          } else if (weatherResult.weather.condition === contextual.userWeather) {
            // Provider observation corroborates user-stated weather.
            weatherSource = 'provider';
          }
        } else if (!contextual.userWeather) {
          weatherUnavailable = true;
        }
      }
      const memory = await abortable(readPreferences(db, principal.id, now), signal);
      const hasHistory = memory.dishes.size > 0 || memory.cuisines.size > 0;
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      groundContextualDiscovery({
        data,
        events,
        city,
        mealPeriod,
        weatherCondition,
        weatherSource,
        weatherUnavailable,
        temperatureC,
        privateValues,
        lang,
        memory: hasHistory ? memory : undefined,
      });
      changes.clarification = null;
      return;
    }
    if (!intent && lacksFoodPreference(input.text)) {
      clarify(foodPreferenceQuestion);
      return;
    }
    const reply = !intent && answering && discoveryReply(redact(input.text, privateValues), row.clarification === foodPreferenceQuestion);
    if (reply) {
      const data = await call('search_restaurants', { ...policy.discover({ dish_name: reply }), page: 1, limit: 20 });
      const result = data.total || row.clarification !== foodPreferenceQuestion || shopping.dish
        ? data : await call('search_restaurants', { ...policy.discover({ cuisine: reply }), page: 1, limit: 20 });
      groundDiscovery({ data: result }, events, shopping.dish ?? reply, privateValues, false, undefined, undefined, lang);
      changes.clarification = null;
      return;
    }
    const hasNamedDish = !intent && Boolean(requestedDish(input.text));
    const hasPriorConstraints = Object.keys(priorShopping).length > 0;
    const isEtaRefinement = updatedConstraints && shopping.max_eta_minutes !== priorShopping.max_eta_minutes;
    if (!hasNamedDish && !preference && (
      (course && !isEtaRefinement) ||
      nonVegAsked ||
      (hasPriorConstraints && updatedConstraints && !intent && !contextual && !reply &&
        !isEtaRefinement &&
        (shopping.discovery_budget !== priorShopping.discovery_budget ||
          shopping.min_dish_price !== priorShopping.min_dish_price ||
          shopping.max_dish_price !== priorShopping.max_dish_price ||
          !isDeepStrictEqual(shopping.exclude_ingredients, priorShopping.exclude_ingredients) ||
          shopping.min_spice !== priorShopping.min_spice))
    )) {
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      groundDiscovery({ data }, events, course || 'meal', privateValues, false, course || 'meal', undefined, lang,
        effectiveDietFilter, shopping);
      changes.clarification = null;
      return;
    }
    if (!provider) {
      events.push(problem('PROVIDER_NOT_CONFIGURED', 'The chat assistant is unavailable. Cart and checkout controls are still available.'));
      return;
    }
    const history = await state.history(principal.id, row.id);
    if (updatedConstraints && shopping.shopping_budget !== priorShopping.shopping_budget && !intent) {
      events.push({ type: 'assistant', text: t(
        `Shopping budget set to ₹${shopping.shopping_budget}.`,
        `Shopping budget ₹${shopping.shopping_budget} set ho gaya hai.`,
        `शॉपिंग बजट ₹${shopping.shopping_budget} सेट हो गया है।`
      ) });
      return;
    }
    const observations: ProviderObservation[] = [];
    const stepProvider = provider.beginTurn?.() ?? (request => provider.step(request));
    const messages = providerMessages(history.turns, privateValues);
    const safeShopping = { ...shopping, cuisine: shopping.cuisine && redact(shopping.cuisine, privateValues),
      dish: shopping.dish && redact(shopping.dish, privateValues) };
    const context = { messages, tools: allowedTools, saved, shopping: safeShopping, checkout_pending,
      clarification: row.clarification && redact(row.clarification, privateValues) };
    const invoke = (request: ProviderInput) => invokeProvider(stepProvider, request, publish, turn, provider.reportsRequests, options.evaluationPacing);
    if (intent && intent.kind !== 'cancel') {
      const resolved = await resolveAction(intent, history.turns, call, policy);
      if ('question' in resolved) {
        clarify(resolved.question);
        return;
      }
      const action_candidate = resolved.action;
      const output = await invoke({ ...context, action_candidate, observations, signal });
      if (output.type !== 'action' || !isDeepStrictEqual(output.proposal, action_candidate)) {
        events.push(problem('ACTION_REQUIRES_USER', 'The proposed action did not match your request. Restate the exact change.'));
        return;
      }
      await applyCart(action_candidate, resolved.cart);
      return;
    }

    const seen = new Set<string>();
    const requested = requestedDish(redact(input.text, privateValues));
    const category = !requested ? foodCategory(input.text) : undefined;
    let target: string | undefined;
    let discoveryArgs: Parameters<typeof policy.discover>[0] | undefined;
    let grounded: DiscoveryResult | undefined;
    function discovery<T extends Parameters<typeof policy.discover>[0]>(args: T) {
      if (!discoveryArgs) {
        const named = args.dish_name && normalized(args.dish_name);
        const literal = requested && normalized(requested.name);
        const dish = literal && named && (literal === named || literal === named + 's' || literal === named + 'es')
          ? args.dish_name : requested?.name;
        const exact = policy.discover(dish ? { ...args, dish_name: dish, query: undefined }
          : { ...args, dish_name: categoryTerm(category, args.dish_name), query: categoryTerm(category, args.query) });
        if (requested?.quantity && policy.rules.ceiling !== undefined) {
          exact.budget = Math.min(exact.budget ?? Infinity, Math.floor(policy.rules.ceiling / requested.quantity));
        }
        const { dish_name, restaurant_name, cuisine, query } = exact;
        target = dish_name ?? restaurant_name ?? cuisine ?? query;
        if (target) discoveryArgs = exact;
        return exact;
      }
      return discoveryArgs;
    }
    function show(alternatives = false) {
      if (!grounded) return false;
      groundDiscovery(grounded, events, target ?? category, privateValues, alternatives, category, undefined, lang);
      if (grounded.data) changes.clarification = null;
      return true;
    }
    for (let step = 0; step <= 4; step++) {
      signal.throwIfAborted();
      let output;
      try {
        output = await invoke({ ...context, observations: [...observations], signal });
      } catch (error) {
        // Rendering an existing successful read requires no new model output or tool call.
        if (error instanceof ProviderFailure && ['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(error.code) &&
          grounded?.data && discoveryDishes(grounded.data).length && show()) return;
        throw error;
      }
      if (output.type === 'answer' || output.type === 'clarify') {
        if (show()) return;
        const order = events.findLast(event => event.type === 'order');
        const cart = events.findLast(event => event.type === 'cart');
        const unavailableOrder = observations.some(observation => observation.name === 'track_order' && observation.error);
        if (order) events.push({ type: 'assistant', text: t(
          `Your order is currently ${order.order.status.replaceAll('_', ' ').toLowerCase()}.`,
          `Aapka order abhi ${order.order.status.replaceAll('_', ' ').toLowerCase()} status mein hai.`,
          `आपका ऑर्डर अभी ${order.order.status.replaceAll('_', ' ').toLowerCase()} स्थिति में है।`
        ) });
        else if (cart) events.push({ type: 'assistant', text: t(
          `Your basket currently totals ₹${cart.cart.total}.`,
          `Aapke basket ka current total ₹${cart.cart.total} hai.`,
          `आपके बास्केट का कुल अमाउंट ₹${cart.cart.total} है।`
        ) });
        else if (unavailableOrder) events.push({ type: 'assistant', text: t(
          'I could not find that order for your account.',
          'Ye order aapke account mein nahi mila.',
          'यह ऑर्डर आपके खाते में नहीं मिला।'
        ) });
        else clarify(t(
          foodPreferenceQuestion,
          'Kaunsi dish ya cuisine khane ka mann hai?',
          'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'
        ));
        return;
      }
      if (step === 4) break;
      if (output.type === 'action' || !isReadTool(output.name)) {
        events.push(problem('ACTION_REQUIRES_USER', 'The proposed action requires explicit user authorization.'));
        return;
      }
      const name = output.name;
      try {
        const parsed = mcpTools[name].input.parse(output.args);
        const key = JSON.stringify([name, parsed]);
        if (seen.has(key)) {
          show();
          events.push(problem('TOOL_LOOP', 'A repeated lookup was stopped.'));
          return;
        }
        seen.add(key);
        let data;
        switch (name) {
          case 'search_restaurants': {
            const { page, limit, ...args } = mcpTools[name].input.parse(output.args);
            const effective = discovery(args);
            data = await call(name, { ...effective, page: category ? 1 : page, limit: category ? 20 : limit });
            break;
          }
          case 'get_menu': {
            const { restaurant_id, ...args } = mcpTools[name].input.parse(output.args);
            data = await call(name, { ...discovery(args), restaurant_id });
            break;
          }
          case 'view_cart': {
            data = await call(name, mcpTools[name].input.parse(output.args));
            changes.cart = safeCart(data);
            events.push({ type: 'cart', cart: data });
            break;
          }
          case 'track_order': {
            data = await call(name, mcpTools[name].input.parse(output.args));
            events.push({ type: 'order', order: data });
            break;
          }
        }
        if ('restaurants' in data || 'dishes' in data) {
          grounded = { data };
          if (category) { show(); return; }
        }
        observations.push({ name, data: providerResult(name, data) });
        if (target && discoveryArgs && 'restaurants' in data && data.total === 0) {
          // A named dish may have a variant in the same category. Keep every other effective filter,
          // and present variants only after explicitly establishing that the requested dish is unavailable.
          const family = requested && discoveryArgs.dish_name && !discoveryArgs.query
            ? /^.+\s+([\p{L}]{4,})$/u.exec(normalized(discoveryArgs.dish_name))?.[1] : undefined;
          const related = family && !/^(?:special|style|combo|regular|large|house|dish|with|option|classic)$/.test(family)
            ? await call('search_restaurants', { ...discoveryArgs, dish_name: family, page: 1, limit: 4 }).catch(error => {
              if (!(error instanceof ToolRejection)) throw error;
              return undefined;
            }) : undefined;
          if (related?.total) grounded = { data: related };
          show(!!related?.total);
          return;
        }
      } catch (error) {
        if (error instanceof ToolRejection) {
          observations.push({ name, error: error.code });
          if (name === 'search_restaurants' || name === 'get_menu') grounded = { error: error.code };
        }
        else if (error instanceof z.ZodError) observations.push({ name, error: 'INVALID_INPUT' });
        else throw error;
      }
    }
    show();
    events.push(problem('TOOL_LIMIT', 'The tool limit for this turn was reached.'));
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

function rejectedCheckout(error: ToolRejection, changes: Prisma.GenieConversationUpdateInput) {
  Object.assign(changes, invalidated, { phase: error.code === 'PREVIEW_EXPIRED' ? 'EXPIRED' : 'INVALIDATED' });
  return problem(error.code, 'Checkout changed or expired. Request a fresh preview.');
}

async function editCart(action: Exclude<ProposedAction, { type: 'cancel' }>, call: Call,
  policy: ReturnType<typeof shoppingPolicy>, profile_revision: number, snapshot?: McpOutput<'view_cart'>) {
  const cart = snapshot ?? await call('view_cart', {});
  const guard = { cart_id: cart.id, cart_version: cart.version, profile_revision,
    ...policy.rules, budget_override: policy.budgetOverride };
  const args = action.args;
  if ('action' in args && (args.action === 'clear' || (args.action === 'set_quantity' && args.quantity === 0))) {
    return call('edit_cart', args, guard);
  }
  const restaurant_id = action.type === 'add' ? action.args.restaurant_id : cart.restaurant_id;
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
  if (conflict) throw new ToolRejection(conflict, undefined, lines.reduce((sum, line) => sum + line.dish.price * line.quantity, 0));
  return action.type === 'add'
    ? call('add_to_cart', { ...action.args, budget: policy.budgetOverride }, guard)
    : call('edit_cart', action.args, guard);
}

async function invokeProvider(step: GenieProvider['step'], input: ProviderInput, publish: (event: GenieEvent) => void,
  turn: ExecutionBudget, reportsRequests?: true, evaluationPacing?: true) {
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
    budget.close();
    publish({ type: 'usage', requests, duration_ms: Math.round(performance.now() - started),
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
type DiscoveryResult = { data?: DiscoveryData; error?: string };

function discoveryDishes(data: DiscoveryData) {
  return 'restaurants' in data ? data.restaurants.flatMap(restaurant => restaurant.dishes.map(dish => ({
    ...dish, restaurant_name: restaurant.name, cuisine: restaurant.cuisine
  }))) : data.dishes.map(dish => ({ ...dish, restaurant_name: data.restaurant.name, cuisine: data.restaurant.cuisine }));
}

function groundDiscovery(result: DiscoveryResult, events: Receipt, target?: string,
  privateValues: readonly (string | null | undefined)[] = [], alternatives = false, category?: FoodCategory,
  preference?: { memory: Awaited<ReturnType<typeof readPreferences>>; explicit: boolean },
  lang: ResponseLanguage = 'en',
  dietFilter?: 'nonveg',
  activeConstraints?: z.output<typeof shoppingConstraints>) {
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  if (result.error && result.error !== 'NOT_FOUND') {
    events.push(problem(result.error, t(
      'The catalogue lookup could not be completed. Try a new lookup.',
      'Catalogue lookup complete nahi ho paya. Nayi search try karein.',
      'कैटलॉग खोज पूरी नहीं हो सकी। कृपया फिर से प्रयास करें।'
    )));
    return true;
  }
  const dishes = result.data ? discoveryDishes(result.data) : [];
  const dietEligible = dietFilter === 'nonveg' ? dishes.filter(dish => dish.veg_type === 'nonveg') : dishes;
  const priceFiltered = dietEligible.filter(dish => {
    if (activeConstraints?.min_dish_price !== undefined) {
      if (activeConstraints.min_price_exclusive ? !(dish.price > activeConstraints.min_dish_price) : !(dish.price >= activeConstraints.min_dish_price)) return false;
    }
    if (activeConstraints?.max_dish_price !== undefined) {
      if (activeConstraints.max_price_exclusive ? !(dish.price < activeConstraints.max_dish_price) : !(dish.price <= activeConstraints.max_dish_price)) return false;
    }
    return true;
  });
  const excludedIngs = activeConstraints?.exclude_ingredients ?? [];
  const ingFiltered = excludedIngs.length
    ? priceFiltered.filter(dish => {
      const normName = normalized(dish.name);
      return !excludedIngs.some(ing => {
        if (ing === 'rice') return /\b(?:rice|biryani|pulao|khichdi|fried rice|jeera rice)\b/.test(normName);
        return normName.includes(ing);
      });
    })
    : priceFiltered;
  const eligible = category ? ingFiltered.filter(dish => matchesFoodCategory(category, dish.name)) : ingFiltered;
  function top(candidates: typeof dishes) {
    const seen = new Set<string>();
    return (category ? candidates.filter(dish => {
      const name = normalized(dish.name.replace(/\s*\([^()]*\)$/, ''));
      if (seen.has(name)) return false;
      seen.add(name);
      return true;
    }) : candidates).slice(0, 3);
  }
  const baseline = top(eligible);
  let selected = baseline;
  let explanation = '';
  if (preference) {
    const ranked = rankByPreferences(eligible, preference.memory);
    const matches = ranked.filter(candidate => candidate.exact || candidate.cuisine);
    selected = top((preference.explicit && matches.length ? matches : ranked).map(candidate => candidate.dish));
    const changed = selected.find((dish, index) => dish.id !== baseline[index]?.id);
    if (changed) explanation = preference.memory.dishes.has(changed.id)
      ? t('I prioritized a dish from your completed orders.\n', 'Maine aapke pichhle orders ki pasandeeda dish ko upar rakha hai.\n', 'मैंने आपके पिछले ऑर्डर की डिश को प्राथमिकता दी है।\n')
      : t('I prioritized a cuisine from your completed orders.\n', 'Maine aapke pichhle orders ki cuisine ko upar rakha hai.\n', 'मैंने आपके पिछले ऑर्डर के व्यंजन प्रकार को प्राथमिकता दी है।\n');
    else if (selected.length < baseline.length) explanation = t('I limited these suggestions to dishes or cuisines from your completed orders.\n', 'Ye suggestions aapke pichhle orders ki dishes ya cuisines tak limited hain.\n', 'ये सुझाव आपके पिछले ऑर्डर की डिश या व्यंजन तक सीमित हैं।\n');
    else if (preference.explicit && !matches.length) explanation = t('Your past dishes and cuisines didn’t match this lookup. Here are other eligible options.\n', 'Aapki pichhli dishes ya cuisines is search se match nahi hui. Ye dusre eligible options hain.\n', 'आपकी पिछली डिश इस खोज से मेल नहीं खाईं। ये अन्य उपलब्ध विकल्प हैं।\n');
  }
  const options = selected.map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
    id, restaurant_id, restaurant_name: redact(restaurant_name, privateValues).slice(0, 180), name: redact(name, privateValues).slice(0, 180), price, eta_minutes
  }));
  const safeTarget = redact(target ?? t('this request', 'is request', 'इस अनुरोध'), privateValues);
  events.push({ type: 'suggestions', dishes: options });
  const dietLabel = dietFilter === 'nonveg' ? t('non-veg ', 'non-veg ', 'नॉन-वेज ') : '';
  const spicyLabel = activeConstraints?.min_spice && activeConstraints.min_spice >= 3 ? t('spicy ', 'spicy ', 'तीखे ') : '';
  const budgetCap = activeConstraints?.discovery_budget ?? activeConstraints?.total_limit ?? activeConstraints?.shopping_budget;
  const minPrice = activeConstraints?.min_dish_price;
  const maxPrice = activeConstraints?.max_dish_price;
  const pricePhrase = minPrice !== undefined && maxPrice !== undefined
    ? t(` between ₹${minPrice} and ₹${maxPrice}`, ` ₹${minPrice}–₹${maxPrice} ke beech`, ` ₹${minPrice}–₹${maxPrice} के बीच`)
    : minPrice !== undefined
      ? t(
        activeConstraints?.min_price_exclusive ? ` above ₹${minPrice}` : ` at least ₹${minPrice}`,
        activeConstraints?.min_price_exclusive ? ` ₹${minPrice} se upar` : ` kam se kam ₹${minPrice}`,
        activeConstraints?.min_price_exclusive ? ` ₹${minPrice} से ऊपर` : ` कम से कम ₹${minPrice}`
      )
      : maxPrice !== undefined
        ? t(` under ₹${maxPrice}`, ` ₹${maxPrice} ke andar`, ` ₹${maxPrice} के अंदर`)
        : budgetCap !== undefined
          ? t(` under ₹${budgetCap}`, ` ₹${budgetCap} ke andar`, ` ₹${budgetCap} के अंदर`)
          : '';
  const excludeNote = excludedIngs.length
    ? t(` (excluding ${excludedIngs.join(', ')} by dish name)`, ` (dish name se ${excludedIngs.join(', ')} hata ke)`, ` (डिश नाम के आधार पर ${excludedIngs.join(', ')} को छोड़कर)`)
    : '';
  const etaPhrase = activeConstraints?.max_eta_minutes !== undefined
    ? t(` arriving within ${activeConstraints.max_eta_minutes} min`, ` ${activeConstraints.max_eta_minutes} min ke andar`, ` ${activeConstraints.max_eta_minutes} मिनट के अंदर`)
    : '';
  const hasSpecificFilter = Boolean(dietLabel || spicyLabel || pricePhrase || etaPhrase || excludeNote);
  events.push({ type: 'assistant', text: options.length
    ? explanation + (alternatives ? t(
      `No eligible dishes matched “${safeTarget}”. Related alternatives within your restrictions — tap any card below to add:`,
      `“${safeTarget}” ke liye koi eligible dish nahi mili, par ye related options mil gaye — neeche card se add kar lo:`,
      `“${safeTarget}” के लिए कोई उपयुक्त डिश नहीं मिली, लेकिन ये संबंधित विकल्प उपलब्ध हैं — नीचे कार्ड से जोड़ लें:`
    ) : hasSpecificFilter ? t(
      `Here are ${spicyLabel}${dietLabel}options${pricePhrase}${etaPhrase}${excludeNote}.`,
      `Ye ${spicyLabel}${dietLabel}options${pricePhrase}${etaPhrase}${excludeNote} mil gaye hain!`,
      `ये ${spicyLabel}${dietLabel}विकल्प${pricePhrase}${etaPhrase}${excludeNote} उपलब्ध हैं।`
    ) : t(
      'Here are a few tasty options I picked for you — tap any card below to add it to your basket!',
      'Ye kuch badhiya options mil gaye hain — jo pasand aaye neeche card se add kar lo!',
      'यहाँ कुछ बढ़िया विकल्प हैं — जो पसंद आए उसे नीचे कार्ड से जोड़ लें!'
    ))
    : t(
      `No eligible dishes matched ${target ? `“${safeTarget}”` : 'this lookup'}${pricePhrase}${excludeNote} with your current restrictions. Which related dish or restaurant would you like me to look up?`,
      `${target ? `“${safeTarget}”` : 'Is search'}${pricePhrase}${excludeNote} ke liye aapke current filters mein koi dish nahi mili. Koi aur dish ya restaurant dekhein?`,
      `${target ? `“${safeTarget}”` : 'इस खोज'}${pricePhrase}${excludeNote} के लिए आपके वर्तमान फ़िल्टर में कोई उपयुक्त डिश नहीं मिली। आप कौन सी अन्य डिश या रेस्तरां देखना चाहेंगे?`
    ) });
  return true;
}

function groundContextualDiscovery(params: {
  data: McpOutput<'search_restaurants'>;
  events: Receipt;
  city: string;
  mealPeriod: Parameters<typeof contextualIntroText>[0]['mealPeriod'];
  weatherCondition?: Parameters<typeof contextualIntroText>[0]['weatherCondition'];
  weatherSource: WeatherSourceKind;
  weatherUnavailable: boolean;
  temperatureC?: number;
  privateValues: readonly (string | null | undefined)[];
  lang: ResponseLanguage;
  memory?: Awaited<ReturnType<typeof readPreferences>>;
}) {
  const { data, events, city, mealPeriod, weatherCondition, weatherSource, weatherUnavailable, temperatureC, privateValues, lang, memory } = params;
  const t = (en: string, hinglish: string, hi: string) => lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;
  const dishes = discoveryDishes(data);
  if (dishes.length === 0) {
    events.push({ type: 'suggestions', dishes: [] });
    events.push({
      type: 'assistant',
      text: t(
        `No eligible dishes are available in ${city} with your current restrictions.`,
        `${city} mein aapke current restrictions ke andar koi eligible dish available nahi hai.`,
        `${city} में आपके वर्तमान प्रतिबंधों के अनुसार कोई उपयुक्त डिश उपलब्ध नहीं है।`
      ),
    });
    return true;
  }

  const prefTieBreak = memory
    ? (a: typeof dishes[number], b: typeof dishes[number]) => {
        const compare = (left?: { count: number; recent: number }, right?: { count: number; recent: number }) =>
          (right?.count ?? 0) - (left?.count ?? 0) || (right?.recent ?? 0) - (left?.recent ?? 0);
        return compare(memory.dishes.get(a.id), memory.dishes.get(b.id)) ||
          compare(memory.cuisines.get(normalized(a.cuisine)), memory.cuisines.get(normalized(b.cuisine)));
      }
    : undefined;

  const ranked = rankByContext(dishes, { mealPeriod, weatherCondition }, prefTieBreak);
  const hasExactMatch = ranked.some(r => r.score > 0);

  // Deduplicate by normalized base dish name for variety, keeping top 3.
  const seen = new Set<string>();
  const selected = ranked
    .map(r => r.dish)
    .filter(dish => {
      const base = normalized(dish.name.replace(/\s*\([^()]*\)$/, ''));
      if (seen.has(base)) return false;
      seen.add(base);
      return true;
    })
    .slice(0, 3);

  const options = selected.map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
    id,
    restaurant_id,
    restaurant_name: redact(restaurant_name, privateValues).slice(0, 180),
    name: redact(name, privateValues).slice(0, 180),
    price,
    eta_minutes,
  }));

  const intro = contextualIntroText({
    lang,
    city,
    mealPeriod,
    weatherCondition,
    weatherSource,
    weatherUnavailable,
    temperatureC,
    isFallback: !hasExactMatch,
  });

  events.push({ type: 'suggestions', dishes: options });
  events.push({
    type: 'assistant',
    text: intro.trim(),
  });
  return true;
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

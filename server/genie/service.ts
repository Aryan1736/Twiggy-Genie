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
import { cartItemQuestion, computeHypotheticalEstimate, describeCartMutation, describeOptionComparison, fetchGroundedOptionDetails, formatBasketSummary, lastSuggestions, ownedOrderReference, rankGroundedOptions, resolveAction, resolveRelativeReplacement, type Call } from './actions.ts';
import { categoryTerm, discoveryReply, foodCategory, foodPreferenceQuestion, lacksFoodPreference, matchesFoodCategory, type FoodCategory } from './discovery.ts';
import { createGeminiProvider, providerTimeoutMs } from './gemini.ts';
import { executionBudget, pauseForPacing, type ExecutionBudget } from './execution-budget.ts';
import {
  canonicalToolKey, describeActiveRestrictions, hasUnparsedConstraintSignal, hasUnsafeMutationFraming,
  isBroadConstrainedDiscovery, isGroundedDiscoveryProse, isPlainAffirmative, isSafeAlternativesOffer,
  isSafeModelProse, mergeSemanticConstraints, parseHypotheticalQuantity, parseOptionComparison,
  parseRelativeReplace, restrictionBypassRequest, wantsCheckoutWithdraw,
  type IntentKind, type SelectionCriterion, type SemanticIntent, type TurnDiagnostics
} from './intent.ts';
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
  allowedTools, buildProviderCartSummary, buildProviderRecommendations, extractRecentContextHints,
  isReadTool, providerMessages, providerResult, providerStep, safeCart, safeCode, ProviderFailure,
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
        const message = friendlyToolError(error);
        events.push(problem(error.code, message));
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
    const setIntent = (intent: IntentKind, route: 'deterministic' | 'provider' = 'deterministic') => {
      diag.intent = intent;
      diag.route = route;
    };
    const action = input.action ?? (input.reply_to ? { type: 'consent' as const, ...input.reply_to }
      : wantsPreview(input.text) ? { type: 'preview' as const } : undefined);
    if (!action && groupOrderQuery(input.text)) {
      setIntent('group_order_query');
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
      if ('question' in request) { setIntent('order_clarify'); clarify(request.question); return; }
      setIntent(request.tool === 'track_order' ? 'order_track' : 'order_cancel');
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
    const emptyBasketQuestion = 'Your basket is empty right now — what would you like me to add?';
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
        'The catalogue cannot verify the recorded allergy. Update your shopping restrictions or start a new conversation to continue.',
        'Recorded allergy ko catalogue verify nahi kar sakta. Aage badhne ke liye shopping restrictions update karein ya nayi chat shuru karein.',
        'दर्ज की गई एलर्जी को कैटलॉग सत्यापित नहीं कर सकता। आगे बढ़ने के लिए शॉपिंग प्रतिबंध अपडेट करें या नई चैट शुरू करें।'
      )));
      return;
    }
    if (!action && needsSpendingScope(input.text)) {
      await state.beforeChange(principal.id, row);
      clarify('Is that limit for each dish or the whole order?');
      return;
    }
    const policy = shoppingPolicy(saved, shopping);
    // Explicitly decline attempts to bypass active allergy or diet restrictions without searching unsafe dishes.
    const bypass = !action && restrictionBypassRequest(input.text, policy.rules.allergens, policy.rules.diet);
    if (bypass) {
      setIntent('restriction_bypass');
      diag.safe_rejection = 'RESTRICTION_BYPASS';
      const label = bypass.targets.join(', ').replaceAll('_', ' ');
      const savedSet = new Set(saved.allergens);
      const hasSavedTarget = bypass.kind === 'allergen'
        ? bypass.targets.some(targetAllergen => savedSet.has(targetAllergen))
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
      // Bind the safe-alternatives offer so a subsequent plain "yes" executes one grounded safe lookup.
      changes.clarification = bypass.kind === 'allergen' ? text : null;
      return;
    }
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
    if (checkout_pending && !action && wantsCheckoutWithdraw(input.text)) {
      setIntent('checkout_withdraw');
      Object.assign(changes, { phase: 'REJECTED', confirmation: null, clarification: null });
      events.push({ type: 'assistant', text: t(
        'No problem — I’ve paused checkout and cleared that order preview without placing an order. Your basket is still saved whenever you’re ready.',
        'Theek hai — maine checkout rok diya hai aur preview hata diya hai. Koi order place nahi hua; aapka basket safe hai.',
        'कोई बात नहीं — मैंने चेकआउट रोक दिया है और ऑर्डर प्रीव्यू हटा दिया है। कोई ऑर्डर नहीं लगा; आपका बास्केट सुरक्षित है।'
      ) });
      return;
    }
    if (checkout_pending && !intent) {
      clarify(t(
        'Use the current checkout prompt to confirm or reject, or request an explicit cart edit.',
        'Current checkout prompt se confirm ya reject karein, ya alag se cart edit request karein.',
        'कृपया वर्तमान चेकआउट प्रॉम्प्ट से पुष्टि या अस्वीकार करें, या अलग से कार्ट बदलाव का अनुरोध करें।'
      ));
      return;
    }
    // Bound affirmative reply to an explicit safe-alternatives offer after a restriction refusal.
    if (!action && !checkout_pending && isPlainAffirmative(input.text) && isSafeAlternativesOffer(row.clarification)) {
      setIntent('discovery_broad');
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      groundDiscovery({ data }, events, 'safe alternatives', privateValues, false, undefined, undefined, lang, undefined, shopping);
      changes.clarification = null;
      return;
    }
    // A bare affirmative ("yes", "haan") with no active checkout prompt or bound offer must clarify,
    // never trigger unrelated discovery or unauthorized cart edits.
    if (!action && !checkout_pending && isPlainAffirmative(input.text)) {
      setIntent('clarify');
      clarify(t(
        'What would you like me to go ahead with?',
        'Main kis cheez ke saath aage badhoon?',
        'मैं किस चीज़ के साथ आगे बढ़ूँ?'
      ));
      return;
    }
    // Read-only hypothetical quantity/cost questions ("What if I ordered five of these?").
    const hypothetical = !action && !intent && parseHypotheticalQuantity(input.text);
    if (hypothetical) {
      setIntent('hypothetical_estimate');
      const history = await state.history(principal.id, row.id);
      const estimate = await computeHypotheticalEstimate(hypothetical.quantity, hypothetical.itemName, history.turns, call, policy, lang);
      if ('question' in estimate) clarify(estimate.question);
      else {
        events.push({ type: 'assistant', text: estimate.text });
        changes.clarification = null;
      }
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
      setIntent(basketAsk === 'total' ? 'basket_total' : 'basket_contents');
      const cart = await call('view_cart', {});
      changes.cart = safeCart(cart);
      changes.clarification = null;
      events.push({ type: 'cart', cart });
      events.push({ type: 'assistant', text: formatBasketSummary(lang, cart, basketAsk) });
      return;
    }
    async function applyCart(action: Exclude<ProposedAction, { type: 'cancel' }>, snapshot?: McpOutput<'view_cart'>, note?: string, activePolicy: ReturnType<typeof shoppingPolicy> = policy) {
      await state.beforeChange(principal.id, row);
      const cart = await editCart(action, call, activePolicy, principal.profile.revision, snapshot);
      changes.cart = safeCart(cart);
      changes.clarification = null;
      events.push({ type: 'cart', cart });
      const desc = describeCartMutation(lang, action, cart);
      events.push({ type: 'assistant', text: note ? `${note} ${desc}` : desc });
    }
    const relativeReplace = !action && !intent && parseRelativeReplace(input.text);
    if (relativeReplace) {
      setIntent('cart_mutate');
      const replaced = await resolveRelativeReplacement(relativeReplace.targetName, relativeReplace.criterion, call, policy, lang);
      if (replaced.kind === 'action') {
        await applyCart(replaced.action, replaced.cart, replaced.reason);
      } else {
        if (replaced.options) events.push({ type: 'suggestions', dishes: replaced.options });
        clarify(replaced.question);
      }
      return;
    }
    if ((intent?.kind === 'set' || intent?.kind === 'increment' || intent?.kind === 'decrement') && intent.count > 0) {
      setIntent('cart_mutate');
      if (hasUnsafeMutationFraming(input.text)) { clarify(cartItemQuestion); return; }
      const history = await state.history(principal.id, row.id);
      const resolved = await resolveAction(intent, history.turns, call, policy);
      if ('question' in resolved) clarify(resolved.question);
      else await applyCart(resolved.action, resolved.cart, resolved.note);
      return;
    }
    // Fail fast with clear explanation if a minimum dish price conflicts with an explicit total purchase ceiling.
    if (shopping.min_dish_price !== undefined && shopping.total_limit !== undefined &&
      (shopping.min_dish_price > shopping.total_limit || (shopping.min_price_exclusive && shopping.min_dish_price === shopping.total_limit))) {
      setIntent('clarify');
      clarify(t(
        `Your minimum dish price (₹${shopping.min_dish_price}) conflicts with your total budget limit (₹${shopping.total_limit}). Would you like to adjust the price filter?`,
        `Aapka minimum price (₹${shopping.min_dish_price}) aapke total budget limit (₹${shopping.total_limit}) se takra raha hai. Kya price filter badlein?`,
        `आपका न्यूनतम मूल्य (₹${shopping.min_dish_price}) आपकी कुल बजट सीमा (₹${shopping.total_limit}) से मेल नहीं खाता। क्या मूल्य फ़िल्टर बदलें?`
      ));
      return;
    }
    // Detect natural-language diet, allergy, or spending language that deterministic shoppingFromText()
    // did NOT capture. When true, deterministic discovery fast paths MUST stand aside so a single
    // semantic interpretation call can extract and monotonically merge all constraints BEFORE discovery.
    const unparsedConstraints = !action && hasUnparsedConstraintSignal(input.text, priorShopping, shopping);
    const qualitative = !intent && !unparsedConstraints && qualitativeCravingTerms(input.text);
    const advice: SelectionCriterion | undefined = !intent
      ? (parseOptionComparison(input.text) ?? (!qualitative ? recommendationAdviceRequest(input.text) : undefined))
      : undefined;
    if (advice) {
      setIntent('recommendation_compare');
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
      const groundedOptions = await fetchGroundedOptionDetails(active, call, policy);
      if (groundedOptions.length === 0) {
        clarify(t(
          'None of those earlier options are currently eligible under your restrictions. Tell me what you’d like and I’ll find fresh options!',
          'Pehle dikhaye gaye options abhi aapke restrictions ke andar eligible nahi hain. Batao kya chahiye, naye options dikhata hoon!',
          'पहले दिखाए गए विकल्प अभी आपके प्रतिबंधों के अंतर्गत उपलब्ध नहीं हैं। बताएं आप क्या चाहते हैं, मैं नए विकल्प दिखाता हूँ!'
        ));
        return;
      }
      const ranked = rankGroundedOptions(groundedOptions, advice);
      // Do NOT overwrite the user's ordered multi-card suggestions snapshot with a single card;
      // keep the comparison grounded in prose so follow-ups like "add the second one" stay accurate.
      events.push({ type: 'assistant', text: describeOptionComparison(lang, ranked, advice) });
      changes.clarification = null;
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
      setIntent('discovery_broad');
      const searchData = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      const all = discoveryDishes(searchData);
      const matched = all.filter(d => qualitative.terms.some(term => normalized(d.name).includes(term)));
      const source = matched.length ? matched : all;
      const picked = pickDiverseTop(source, true, 3);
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
    const wantDifferent = !intent && !unparsedConstraints && differentFromPrevious(input.text);
    if (wantDifferent) {
      setIntent('discovery_broad');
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
      const selected = pickDiverseTop(fresh, true, 3);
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
    const hunger = !intent && !unparsedConstraints && hungerRequest(input.text);
    const alternativesAsked = !intent && !unparsedConstraints && alternativeDishTerms(input.text);
    const rawContextual = !intent && !unparsedConstraints ? contextualRequest(input.text) : undefined;
    const contextual = rawContextual && (!course || rawContextual.kind === 'weather' || rawContextual.kind === 'both')
      ? rawContextual : undefined;
    const preference = !intent && !unparsedConstraints && !contextual && preferenceRequest(input.text);
    if (alternativesAsked && !contextual) {
      setIntent('discovery_broad');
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
      setIntent('discovery_broad');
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
      setIntent('discovery_broad');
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
      setIntent('clarify');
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
    if (!hasNamedDish && !unparsedConstraints && !preference && (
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
    if (updatedConstraints && shopping.shopping_budget !== priorShopping.shopping_budget && !intent) {
      setIntent('set_budget');
      events.push({ type: 'assistant', text: t(
        `Shopping budget set to ₹${shopping.shopping_budget}.`,
        `Shopping budget ₹${shopping.shopping_budget} set ho gaya hai.`,
        `शॉपिंग बजट ₹${shopping.shopping_budget} सेट हो गया है।`
      ) });
      return;
    }
    // Broad constrained discovery (e.g. "Find me something vegetarian and spicy under Rs400. No peanuts please.",
    // "I'm vegetarian and allergic to peanuts. Find me something spicy under Rs300.") runs cleanly via MCP
    // only when NO unparsed natural-language constraint signals remain.
    const broadConstrained = !intent && !hasNamedDish && !unparsedConstraints && !contextual && !reply && isBroadConstrainedDiscovery(input.text, shopping);
    if (broadConstrained) {
      setIntent('discovery_broad');
      const inferredCategory = course || foodCategory(input.text);
      const data = await call('search_restaurants', { ...policy.discover({}), page: 1, limit: 20 });
      groundDiscovery({ data }, events, inferredCategory || shopping.cuisine || 'meal', privateValues, false, inferredCategory || undefined, undefined, lang,
        effectiveDietFilter, shopping);
      changes.clarification = null;
      return;
    }
    if (!provider) {
      events.push(problem('PROVIDER_NOT_CONFIGURED', 'The chat assistant is unavailable. Cart and checkout controls are still available.'));
      return;
    }
    const history = await state.history(principal.id, row.id);
    const observations: ProviderObservation[] = [];
    const stepProvider = provider.beginTurn?.() ?? (request => provider.step(request));
    const messages = providerMessages(history.turns, privateValues);
    const safeShopping = { ...shopping, cuisine: shopping.cuisine && redact(shopping.cuisine, privateValues),
      dish: shopping.dish && redact(shopping.dish, privateValues) };
    const recentSuggestions = lastSuggestions(history.turns);
    const recommendations = recentSuggestions.length ? buildProviderRecommendations(recentSuggestions, privateValues) : undefined;
    const contextHints = extractRecentContextHints(history.turns, privateValues);
    const priorCart = history.turns.slice().reverse().map(turn => turn.receipt?.find(ev => ev.type === 'cart')).find(Boolean);
    const cart_summary = priorCart && priorCart.type === 'cart' ? buildProviderCartSummary(priorCart.cart, privateValues) : undefined;
    const context = {
      messages, tools: allowedTools, saved, shopping: safeShopping, checkout_pending,
      clarification: row.clarification && redact(row.clarification, privateValues),
      ...(recommendations ? { recommendations } : {}),
      ...(cart_summary ? { cart_summary } : {}),
      ...contextHints,
    };
    const invoke = (request: ProviderInput) => invokeProvider(stepProvider, request, publish, turn, diag, provider.reportsRequests, options.evaluationPacing);
    if (intent && intent.kind !== 'cancel') {
      setIntent(intent.kind === 'add' && intent.suggested ? 'recommendation_select' : 'cart_mutate', 'provider');
      const resolved = await resolveAction(intent, history.turns, call, policy);
      if ('question' in resolved) {
        clarify(resolved.question);
        return;
      }
      const action_candidate = resolved.action;
      const output = await invoke({ ...context, action_candidate, observations, signal });
      if (output.type !== 'action' || !isDeepStrictEqual(output.proposal, action_candidate)) {
        diag.safe_rejection = 'ACTION_REQUIRES_USER';
        events.push(problem('ACTION_REQUIRES_USER', 'The proposed action did not match your request. Restate the exact change.'));
        return;
      }
      await applyCart(action_candidate, resolved.cart, resolved.note);
      return;
    }

    const seen = new Set<string>();
    const requested = requestedDish(redact(input.text, privateValues));
    const fromRestaurantMatch = !requested
      ? /\b(?:from|at)\s+(?!(?:these|those|this|that|my|your|the\s+(?:list|above|same|last)|what|previous|past|earlier|recent|above|below|same|here|there)\b)([\p{L}][\p{L}\p{N} ’'-]{2,60}?)(?=[,;.!?।]|\s+(?:under|within|without|no|for|whatever|please|in|if|and)\b|$)/iu.exec(redact(input.text, privateValues))
      : null;
    const requestedRestaurant = fromRestaurantMatch?.[1]?.trim();
    setIntent(requested ? 'discovery_named' : 'semantic_interpret', 'provider');
    const category = !requested ? foodCategory(input.text) : undefined;
    let target: string | undefined;
    let discoveryArgs: Parameters<typeof policy.discover>[0] | undefined;
    let grounded: DiscoveryResult | undefined;
    function discovery<T extends Parameters<typeof policy.discover>[0]>(args: T) {
      if (!discoveryArgs) {
        const named = args.dish_name && normalized(args.dish_name);
        const literal = requested && normalized(requested.name);
        // Only anchor to a literal dish name when the user genuinely named a dish; never overwrite a broad
        // provider search with an extracted description phrase.
        const dish = literal
          ? (named && (literal === named || literal === named + 's' || literal === named + 'es') ? args.dish_name : requested!.name)
          : undefined;
        const exact = policy.discover(dish
          ? { ...args, dish_name: dish, query: undefined, ...(requestedRestaurant ? { restaurant_name: requestedRestaurant } : {}) }
          : {
              ...args,
              ...(requestedRestaurant ? { restaurant_name: requestedRestaurant } : {}),
              dish_name: categoryTerm(category, args.dish_name),
              query: categoryTerm(category, args.query),
            });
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
    function show(alternatives = false, customProse?: string, activeConstraints: z.output<typeof shoppingConstraints> = shopping) {
      if (!grounded) return false;
      groundDiscovery(grounded, events, target ?? category, privateValues, alternatives, category, undefined, lang, undefined, activeConstraints);
      if (customProse && !alternatives && grounded.data && discoveryDishes(grounded.data).length > 0 &&
        isSafeModelProse(customProse, { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false })) {
        const sugEvent = events.findLast(ev => ev.type === 'suggestions');
        const finalOptions = sugEvent && sugEvent.type === 'suggestions' ? sugEvent.dishes : [];
        const allDishes = discoveryDishes(grounded.data);
        const observedNames = [
          ...allDishes.map(d => d.name),
          ...observations.flatMap(obs => {
            if (!obs.data) return [];
            if ('restaurants' in obs.data) return obs.data.restaurants.flatMap(r => r.dishes.map(d => d.name));
            if ('dishes' in obs.data && obs.data.dishes) return obs.data.dishes.map(d => d.name);
            return [];
          }),
        ];
        const observedRestaurants = [
          ...allDishes.map(d => d.restaurant_name),
          ...observations.flatMap(obs => {
            if (!obs.data) return [];
            if ('restaurants' in obs.data) return obs.data.restaurants.map(r => r.name);
            if ('restaurant' in obs.data && obs.data.restaurant) return [obs.data.restaurant.name];
            return [];
          }),
        ];
        const finalIds = new Set(finalOptions.map(o => o.id));
        const allowedRatings = allDishes.filter(d => finalIds.has(d.id)).map(d => d.rating);
        // The final validated suggestion cards are the SINGLE source of truth.
        // Only emit model prose if every mentioned dish, restaurant, price, ETA, and rating matches finalOptions!
        if (isGroundedDiscoveryProse(customProse, finalOptions, observedNames, observedRestaurants, allowedRatings)) {
          const lastAssistantIdx = events.findLastIndex(ev => ev.type === 'assistant');
          if (lastAssistantIdx >= 0) events[lastAssistantIdx] = { type: 'assistant', text: customProse };
        }
      }
      if (grounded.data) changes.clarification = null;
      return true;
    }
    async function handleSemanticIntent(proposed: SemanticIntent) {
      // Every semantic interpretation from the model is UNTRUSTED.
      // First, monotonically merge any extracted dietary, allergen, or spending constraints
      // (narrow-only for safety; never relaxes saved or prior task restrictions).
      let effectiveShopping = shopping;
      let effectivePolicy = policy;
      if (proposed.constraints) {
        const merged = mergeSemanticConstraints(shopping, proposed.constraints, input.text);
        if (!isDeepStrictEqual(merged, shopping)) {
          await state.beforeChange(principal.id, row, merged);
          effectiveShopping = merged;
          effectivePolicy = shoppingPolicy(saved, merged);
          changes.constraints = merged;
        }
        if (effectiveShopping.unverified_allergy && !shopping.unverified_allergy) {
          const text = t(
            'The catalogue cannot verify that allergy or ingredient restriction. Update your shopping restrictions before requesting recommendations or checkout.',
            'Catalogue is allergy ya exclusion ko verify nahi kar sakta. Recommendations ya checkout se pehle shopping restrictions update karein.',
            'कैटलॉग इस एलर्जी या एक्सक्लूज़न को सत्यापित नहीं कर सकता। सुझाव या चेकआउट से पहले शॉपिंग प्रतिबंध अपडेट करें।'
          );
          changes.clarification = text;
          events.push({ type: 'clarification', text });
          return;
        }
      }
      // Re-run bypass check against the authoritative effective restrictions (and never call nonveg a restriction).
      if (proposed.kind === 'restriction_bypass') {
        // If the user merely requested a named dish (e.g. "egg fried rice please") without asking to bypass
        // an allergy, run the real MCP catalogue lookup so eligibility/conflicts come from authoritative data.
        if (!restrictionBypassRequest(input.text, effectivePolicy.rules.allergens, effectivePolicy.rules.diet) && requested) {
          const lookupArgs = effectivePolicy.discover({
            dish_name: requested.name,
            ...(requestedRestaurant ? { restaurant_name: requestedRestaurant } : {}),
          });
          target = requested.name;
          const data = await call('search_restaurants', { ...lookupArgs, page: 1, limit: 10 });
          grounded = { data };
          show();
          return;
        }
        diag.safe_rejection = 'RESTRICTION_BYPASS';
        const activeList = describeActiveRestrictions(effectivePolicy.rules);
        const bypassCheck = restrictionBypassRequest(input.text, effectivePolicy.rules.allergens, effectivePolicy.rules.diet);
        const text = bypassCheck && bypassCheck.targets.length
          ? t(
            `I can’t ignore or bypass your active ${bypassCheck.targets.join(', ').replaceAll('_', ' ')} ${bypassCheck.kind === 'allergen' ? 'allergy ' : ''}restriction in chat. Saved restrictions can only be updated in Preferences. Would you like safe alternatives?`,
            `Main chat mein aapki active ${bypassCheck.targets.join(', ').replaceAll('_', ' ')} restriction ko ignore nahi kar sakta. Saved restrictions sirf Preferences mein badal sakte hain. Kya safe options dikhaoon?`,
            `मैं चैट में आपके सक्रिय ${bypassCheck.targets.join(', ').replaceAll('_', ' ')} प्रतिबंध को नज़रअंदाज़ नहीं कर सकता। सहेजे गए प्रतिबंध केवल Preferences में बदले जा सकते हैं। क्या मैं सुरक्षित विकल्प दिखाऊँ?`
          )
          : activeList.length > 0
            ? t(
              `I can’t ignore or bypass your active ${activeList.join(', ')} in chat. Saved restrictions can only be updated in Preferences. Would you like safe alternatives?`,
              `Main chat mein aapki active ${activeList.join(', ')} ko ignore nahi kar sakta. Saved restrictions sirf Preferences mein badal sakte hain. Kya safe options dikhaoon?`,
              `मैं चैट में आपके सक्रिय ${activeList.join(', ')} को नज़रअंदाज़ नहीं कर सकता। सहेजे गए प्रतिबंध केवल Preferences में बदले जा सकते हैं। क्या मैं सुरक्षित विकल्प दिखाऊँ?`
            )
            : t(
              'You don’t have that restriction recorded right now, so there is nothing to bypass. Tell me if you’d like me to avoid a specific allergen or diet for this chat.',
              'Abhi ye restriction recorded nahi hai. Agar kisi specific allergen ya diet se bachna hai toh bata dein.',
              'अभी यह प्रतिबंध दर्ज नहीं है। अगर किसी विशेष एलर्जी या डाइट से बचना चाहते हैं तो बताएं।'
            );
        events.push({ type: 'assistant', text });
        changes.clarification = (bypassCheck?.kind === 'allergen' || activeList.length > 0) ? text : null;
        return;
      }
      if (proposed.kind === 'checkout_withdraw') {
        if (checkout_pending) {
          setIntent('checkout_withdraw');
          Object.assign(changes, { phase: 'REJECTED', confirmation: null, clarification: null });
          events.push({ type: 'assistant', text: t(
            'No problem — I’ve paused checkout and cleared that order preview without placing an order. Your basket is still saved whenever you’re ready.',
            'Theek hai — maine checkout rok diya hai aur preview hata diya hai. Koi order place nahi hua; aapka basket safe hai.',
            'कोई बात नहीं — मैंने चेकआउट रोक दिया है और ऑर्डर प्रीव्यू हटा दिया है। कोई ऑर्डर नहीं लगा; आपका बास्केट सुरक्षित है।'
          ) });
        } else {
          events.push({ type: 'assistant', text: t(
            'There is no active order preview right now, and no order has been placed. Your basket is unchanged.',
            'Abhi koi active order preview nahi hai aur koi order place nahi hua hai. Aapka basket waise hi hai.',
            'अभी कोई सक्रिय ऑर्डर प्रीव्यू नहीं है और कोई ऑर्डर नहीं लगा है। आपका बास्केट वैसा ही है।'
          ) });
          changes.clarification = null;
        }
        return;
      }
      if (proposed.kind === 'hypothetical_estimate') {
        setIntent('hypothetical_estimate');
        const qty = Math.max(1, proposed.quantity ?? 1);
        const estimate = await computeHypotheticalEstimate(qty, proposed.target_name ?? proposed.dish_name, history.turns, call, effectivePolicy, lang);
        if ('question' in estimate) clarify(estimate.question);
        else {
          events.push({ type: 'assistant', text: estimate.text });
          changes.clarification = null;
        }
        return;
      }
      if (proposed.kind === 'basket_contents' || proposed.kind === 'basket_total') {
        const cart = await call('view_cart', {});
        changes.cart = safeCart(cart);
        changes.clarification = null;
        events.push({ type: 'cart', cart });
        events.push({ type: 'assistant', text: formatBasketSummary(lang, cart, proposed.kind === 'basket_total' ? 'total' : 'contents') });
        return;
      }
      if (proposed.kind === 'compare_options') {
        const active = lastSuggestions(history.turns);
        if (active.length === 0) {
          clarify(t('I don’t have current options to compare right now. Tell me what you’re craving!', 'Abhi compare karne ke liye koi active options nahi hain.', 'अभी तुलना करने के लिए कोई सक्रिय विकल्प नहीं हैं।'));
          return;
        }
        const criterion: SelectionCriterion = proposed.criterion === 'fastest' || proposed.criterion === 'cheapest' || proposed.criterion === 'best_value'
          ? proposed.criterion : 'best';
        const groundedOptions = await fetchGroundedOptionDetails(active, call, effectivePolicy);
        if (groundedOptions.length === 0) {
          clarify('None of those earlier options are currently eligible under your restrictions. Would you like fresh suggestions?');
          return;
        }
        const ranked = rankGroundedOptions(groundedOptions, criterion);
        // Preserve the displayed recommendation list order so ordinal follow-ups stay valid.
        events.push({ type: 'assistant', text: describeOptionComparison(lang, ranked, criterion) });
        changes.clarification = null;
        return;
      }
      if (proposed.kind === 'discovery_broad' || proposed.kind === 'discovery_named') {
        // Host-authoritative preservation: an explicit restaurant or dish in the user text
        // cannot be silently dropped or substituted by model output.
        const restaurantName = requestedRestaurant ?? proposed.restaurant_name;
        const dishName = proposed.kind === 'discovery_named'
          ? (proposed.dish_name ?? requested?.name)
          : requested?.name;
        const extra = {
          ...(proposed.cuisine && !restaurantName ? { cuisine: proposed.cuisine } : {}),
          ...(restaurantName ? { restaurant_name: restaurantName } : {}),
          ...(dishName ? { dish_name: dishName } : {}),
          ...(proposed.min_spice !== undefined && proposed.min_spice > 0 ? { min_spice: proposed.min_spice } : {}),
          ...(proposed.max_price !== undefined && proposed.max_price > 0 ? { max_price: proposed.max_price } : {}),
          ...(proposed.max_eta_minutes !== undefined && proposed.max_eta_minutes > 0 ? { max_eta_minutes: proposed.max_eta_minutes } : {}),
        };
        const data = await call('search_restaurants', { ...effectivePolicy.discover(extra), page: 1, limit: 20 });
        grounded = { data };
        target = extra.dish_name ?? extra.restaurant_name ?? extra.cuisine ?? category;
        show(false, proposed.reply, effectiveShopping);
        return;
      }
      const wantsCheaperReplace = proposed.kind === 'cart_replace' && (
        proposed.criterion === 'cheaper' || proposed.criterion === 'less_spicy' || proposed.criterion === 'spicier' ||
        /\b(?:cheaper|less expensive|lower price|reduce cost|save money|sasta)\b/i.test(input.text)
      );
      if (wantsCheaperReplace) {
        const criterion = proposed.criterion === 'less_spicy' || proposed.criterion === 'spicier' ? proposed.criterion : 'cheaper';
        const replaced = await resolveRelativeReplacement(proposed.target_name, criterion, call, effectivePolicy, lang);
        if (replaced.kind === 'action') await applyCart(replaced.action, replaced.cart, replaced.reason, effectivePolicy);
        else {
          if (replaced.options) events.push({ type: 'suggestions', dishes: replaced.options });
          clarify(replaced.question);
        }
        return;
      }
      if (['select_option', 'cart_add', 'cart_increment', 'cart_decrement', 'cart_set', 'cart_remove', 'cart_clear', 'cart_replace'].includes(proposed.kind)) {
        // When a user asks a question ("which dish sounds gentlest?") and the model classifies it as select_option,
        // treat it safely as a read-only grounded comparison rather than asking to edit the basket or mutating anything.
        if (proposed.kind === 'select_option' && input.text.trim().endsWith('?')) {
          const active = lastSuggestions(history.turns);
          if (active.length > 0) {
            const groundedOptions = await fetchGroundedOptionDetails(active, call, effectivePolicy);
            if (groundedOptions.length > 0) {
              const criterion: SelectionCriterion = proposed.criterion === 'fastest' || proposed.criterion === 'cheapest' || proposed.criterion === 'best_value'
                ? proposed.criterion : 'best';
              const ranked = rankGroundedOptions(groundedOptions, criterion);
              events.push({ type: 'assistant', text: describeOptionComparison(lang, ranked, criterion) });
              changes.clarification = null;
              return;
            }
          }
        }
        // Never allow a model-interpreted mutation to proceed on negated, hypothetical, conditional, or approval text.
        if (hasUnsafeMutationFraming(input.text)) {
          diag.safe_rejection = 'ACTION_REQUIRES_USER';
          clarify(t(
            'Just to be sure — would you like me to make that basket change?',
            'Confirm karne ke liye — kya main ye basket change kar doon?',
            'पक्का करने के लिए — क्या मैं यह बास्केट बदलाव कर दूँ?'
          ));
          return;
        }
        const qty = proposed.quantity ?? 1;
        let mapped: Exclude<Parameters<typeof resolveAction>[0], never> | undefined;
        if (proposed.kind === 'cart_clear') mapped = { kind: 'clear' };
        else if (proposed.kind === 'cart_remove') mapped = { kind: 'set', name: proposed.target_name, count: 0 };
        else if (proposed.kind === 'cart_set') mapped = { kind: 'set', name: proposed.target_name, count: qty };
        else if (proposed.kind === 'cart_increment') mapped = { kind: 'increment', name: proposed.target_name, count: Math.max(1, qty) };
        else if (proposed.kind === 'cart_decrement') mapped = { kind: 'decrement', name: proposed.target_name, count: Math.max(1, qty) };
        else if (proposed.kind === 'cart_replace' && proposed.replacement_name) {
          mapped = { kind: 'replace', name: proposed.target_name ?? '', replacement: proposed.replacement_name };
        } else if (proposed.kind === 'select_option' || proposed.kind === 'cart_add') {
          const criterion: SelectionCriterion | undefined =
            proposed.criterion === 'cheapest' || proposed.criterion === 'fastest' || proposed.criterion === 'best_value' || proposed.criterion === 'best'
              ? proposed.criterion : undefined;
          mapped = {
            kind: 'add',
            name: proposed.dish_name ?? proposed.target_name ?? '',
            count: Math.max(1, qty),
            suggested: Boolean(proposed.option_index || criterion || proposed.kind === 'select_option'),
            ...(proposed.option_index ? { ordinal: proposed.option_index } : {}),
            ...(criterion ? { criterion } : {}),
          };
        }
        if (!mapped) {
          clarify(proposed.clarify_question ?? foodPreferenceQuestion);
          return;
        }
        const resolved = await resolveAction(mapped, history.turns, call, effectivePolicy);
        if ('question' in resolved) clarify(resolved.question);
        else await applyCart(resolved.action, resolved.cart, resolved.note, effectivePolicy);
        return;
      }
      if (proposed.kind === 'clarify' || proposed.kind === 'general' || proposed.kind === 'preference_update') {
        if (!grounded && (requested || requestedRestaurant)) {
          const lookupArgs = requested
            ? effectivePolicy.discover({ dish_name: requested.name })
            : effectivePolicy.discover({ restaurant_name: requestedRestaurant });
          target = requested?.name ?? requestedRestaurant;
          const data = await call('search_restaurants', { ...lookupArgs, page: 1, limit: 10 });
          grounded = { data };
          show();
          return;
        }
      }
      if (proposed.kind === 'clarify' && proposed.clarify_question &&
        isSafeModelProse(proposed.clarify_question, { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false })) {
        clarify(proposed.clarify_question);
        return;
      }
      if (proposed.reply && isSafeModelProse(proposed.reply, { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false })) {
        events.push({ type: 'assistant', text: proposed.reply });
        changes.clarification = null;
        return;
      }
      clarify(t(foodPreferenceQuestion, 'Kaunsi dish ya cuisine khane ka mann hai?', 'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'));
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
      if (output.type === 'intent') {
        await handleSemanticIntent(output.intent);
        return;
      }
      if (output.type === 'answer' || output.type === 'clarify') {
        if (show(false, output.type === 'answer' ? output.text : undefined)) return;
        // Never emit premature prose ("Let's check out Spice House 7!") or generic clarification
        // when the user explicitly named a dish or restaurant and no MCP catalogue lookup has run yet.
        if (!grounded && (requested || requestedRestaurant) && !observations.some(obs => obs.name === 'track_order')) {
          const lookupArgs = requested
            ? policy.discover({ dish_name: requested.name })
            : policy.discover({ restaurant_name: requestedRestaurant });
          target = requested?.name ?? requestedRestaurant;
          const data = await call('search_restaurants', { ...lookupArgs, page: 1, limit: 10 });
          grounded = { data };
          show();
          return;
        }
        const order = events.findLast(event => event.type === 'order');
        const cart = events.findLast(event => event.type === 'cart');
        const unavailableOrder = observations.some(observation => observation.name === 'track_order' && observation.error);
        if (order) events.push({ type: 'assistant', text: t(
          `Your order is currently ${order.order.status.replaceAll('_', ' ').toLowerCase()}.`,
          `Aapka order abhi ${order.order.status.replaceAll('_', ' ').toLowerCase()} status mein hai.`,
          `आपका ऑर्डर अभी ${order.order.status.replaceAll('_', ' ').toLowerCase()} स्थिति में है।`
        ) });
        else if (cart) events.push({ type: 'assistant', text: formatBasketSummary(lang, cart.cart, 'contents') });
        else if (unavailableOrder) events.push({ type: 'assistant', text: t(
          'I could not find that order for your account.',
          'Ye order aapke account mein nahi mila.',
          'यह ऑर्डर आपके खाते में नहीं मिला।'
        ) });
        else if (isSafeModelProse(output.text, { hadCartWrite: false, hadOrderWrite: false, hadOrderCancel: false })) {
          if (output.type === 'clarify') clarify(output.text);
          else {
            events.push({ type: 'assistant', text: output.text });
            changes.clarification = null;
          }
        } else clarify(t(
          foodPreferenceQuestion,
          'Kaunsi dish ya cuisine khane ka mann hai?',
          'आप कौन सी डिश या व्यंजन खाना चाहते हैं?'
        ));
        return;
      }
      if (step === 4) break;
      if (output.type === 'action' || !isReadTool(output.name)) {
        diag.safe_rejection = 'ACTION_REQUIRES_USER';
        events.push(problem('ACTION_REQUIRES_USER', 'The proposed action requires explicit user authorization.'));
        return;
      }
      const name = output.name;
      try {
        const parsed = mcpTools[name].input.parse(output.args);
        let data;
        let effectiveKey: string;
        switch (name) {
          case 'search_restaurants': {
            const { page, limit, ...args } = mcpTools.search_restaurants.input.parse(output.args);
            const effective = discovery(args);
            const finalArgs = { ...effective, page: category ? 1 : page, limit: category ? 20 : limit };
            effectiveKey = canonicalToolKey(name, finalArgs);
            if (seen.has(effectiveKey)) {
              show();
              diag.safe_rejection = 'TOOL_LOOP';
              events.push(problem('TOOL_LOOP', 'A repeated lookup was stopped.'));
              return;
            }
            seen.add(effectiveKey);
            data = await call(name, finalArgs);
            break;
          }
          case 'get_menu': {
            const { restaurant_id, ...args } = mcpTools.get_menu.input.parse(output.args);
            const finalArgs = { ...discovery(args), restaurant_id };
            effectiveKey = canonicalToolKey(name, finalArgs);
            if (seen.has(effectiveKey)) {
              show();
              diag.safe_rejection = 'TOOL_LOOP';
              events.push(problem('TOOL_LOOP', 'A repeated lookup was stopped.'));
              return;
            }
            seen.add(effectiveKey);
            data = await call(name, finalArgs);
            break;
          }
          case 'view_cart': {
            effectiveKey = canonicalToolKey(name, parsed);
            if (seen.has(effectiveKey)) {
              show();
              diag.safe_rejection = 'TOOL_LOOP';
              events.push(problem('TOOL_LOOP', 'A repeated lookup was stopped.'));
              return;
            }
            seen.add(effectiveKey);
            data = await call(name, parsed as McpInput<'view_cart'>);
            changes.cart = safeCart(data);
            events.push({ type: 'cart', cart: data });
            break;
          }
          case 'track_order': {
            effectiveKey = canonicalToolKey(name, parsed);
            if (seen.has(effectiveKey)) {
              show();
              diag.safe_rejection = 'TOOL_LOOP';
              events.push(problem('TOOL_LOOP', 'A repeated lookup was stopped.'));
              return;
            }
            seen.add(effectiveKey);
            data = await call(name, parsed as McpInput<'track_order'>);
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
type DiscoveryResult = { data?: DiscoveryData; error?: string };

function pickDiverseTop<T extends { restaurant_id: string; name: string }>(candidates: readonly T[], dedupeByBaseName: boolean, limit = 3): T[] {
  const seenBase = new Set<string>();
  const deduped = dedupeByBaseName
    ? candidates.filter(dish => {
      const base = normalized(dish.name.replace(/\s*\([^()]*\)$/, ''));
      if (seenBase.has(base)) return false;
      seenBase.add(base);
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
  const categoryFiltered = category ? ingFiltered.filter(dish => matchesFoodCategory(category, dish.name)) : ingFiltered;
  // For meal/filling requests, prioritize meal dishes over desserts and snacks when eligible meals exist.
  // Never substitute non-desserts when the user explicitly asked for desserts.
  const eligible = category === 'meal' && categoryFiltered.length === 0 ? ingFiltered : categoryFiltered;
  function top(candidates: typeof dishes) {
    return pickDiverseTop(candidates, Boolean(category), 3);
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

  // Deduplicate by normalized base dish name and diversify across restaurants, keeping top 3.
  const selected = pickDiverseTop(ranked.map(r => r.dish), true, 3);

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

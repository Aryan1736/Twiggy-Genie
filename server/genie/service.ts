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
import { ownedOrderReference, resolveAction, type Call } from './actions.ts';
import { createGeminiProvider, providerTimeoutMs } from './gemini.ts';
import { mutationIntent, shoppingFromText, trackReference, unsupportedAllergy, wantsPreview } from './language.ts';
import { createGenieMcp, type AccountPrincipal } from './mcp.ts';
import {
  allowedTools, isReadTool, providerMessages, providerResult, providerStep, safeCart, safeCode, ProviderFailure,
  type GenieProvider, type ProviderInput, type ProviderObservation, type ProposedAction
} from './provider.ts';
import { redact } from './redaction.ts';
import { shoppingPolicy } from './shopping.ts';
import { createGenieState, invalidated, problem, type HistoryPage, type ListPage, type Message, type Receipt } from './state.ts';
import { traceInput, traceResult } from './trace.ts';

type TurnObserver = { started(): void; progress(index: number, event: GenieEvent): void };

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
} = {}) {
  const auth = createAuth(db, config);
  const clock = options.clock ?? (() => new Date());
  const state = createGenieState(db, clock);
  const openMcp = createGenieMcp(auth, config, options.transportFetch);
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
    const signal = AbortSignal.any([AbortSignal.timeout(35_000), ...(cancellation ? [cancellation] : [])]);
    const events: Receipt = [];
    function publish(event: GenieEvent) {
      events.push(event);
      observer?.progress(events.length, event);
    }
    const changes: Prisma.GenieConversationUpdateInput = {};
    const { call, close } = toolSession(principal, signal, publish);
    try {
      observer?.started();
      await run(principal, row, input, signal, call, events, changes, privateValues, publish);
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
          ? 'The cart contains items from another restaurant. Review or explicitly clear it before switching.'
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

  async function run(principal: AccountPrincipal, row: GenieConversation, input: Message, signal: AbortSignal,
    call: Call, events: Receipt, changes: Prisma.GenieConversationUpdateInput, privateValues: readonly (string | null | undefined)[],
    publish: (event: GenieEvent) => void) {
    const action = input.action ?? (input.reply_to ? { type: 'consent' as const, ...input.reply_to }
      : wantsPreview(input.text) ? { type: 'preview' as const } : undefined);
    const { city, diet, allergens, budget } = principal.profile;
    const saved = { city, diet, allergens, budget: budget ?? undefined };
    const priorShopping = shoppingConstraints.parse(row.constraints);
    if (!action && provider && unsupportedAllergy(input.text)) {
      const text = 'The catalogue cannot verify that allergy. Update the shopping restrictions before requesting recommendations or checkout.';
      await state.beforeChange(principal.id, row, { ...priorShopping, unverified_allergy: true });
      changes.clarification = text;
      events.push({ type: 'clarification', text });
      return;
    }
    const intent = !action && provider ? mutationIntent(input.text) : undefined;
    const track = !action && provider ? trackReference(input.text) : undefined;
    const remediation = action?.type === 'edit' && (action.args.action === 'clear' ||
      (action.args.action === 'set_quantity' && action.args.quantity === 0)) ||
      intent?.kind === 'clear' || (intent?.kind === 'set' && intent.count === 0);
    if (priorShopping.unverified_allergy && !remediation && !track && intent?.kind !== 'cancel' &&
      action?.type !== 'cancel' && action?.type !== 'constraints') {
      events.push(problem('ALLERGEN_UNKNOWN', 'The catalogue cannot verify the recorded allergy. Update the shopping restrictions to continue.'));
      return;
    }
    const shopping = !action && provider ? shoppingFromText(input.text, priorShopping) : priorShopping;
    const updatedConstraints = !isDeepStrictEqual(priorShopping, shopping);
    if (updatedConstraints) await state.beforeChange(principal.id, row, shopping);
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
      return;
    }
    const checkout_pending = !updatedConstraints && (row.phase === 'AWAITING_FIRST' || row.phase === 'AWAITING_SECOND');
    const clarify = (text: string) => {
      changes.clarification = text;
      events.push({ type: 'clarification', text });
    };
    if (!provider) {
      if (checkout_pending) clarify('Use the current checkout prompt to confirm or reject, or request an explicit cart edit.');
      else events.push(problem('PROVIDER_NOT_CONFIGURED', 'The chat assistant is unavailable. Cart and checkout controls are still available.'));
      return;
    }
    const history = await state.history(principal.id, row.id);
    if (checkout_pending && !intent) {
      clarify('Use the current checkout prompt to confirm or reject, or request an explicit cart edit.');
      return;
    }
    if (track) {
      const order_id = ownedOrderReference(track[1] ?? '', history.turns, /\blast\b/i.test(input.text));
      if (!order_id) clarify('Which order should I track? Send its order ID.');
      else events.push({ type: 'order', order: await call('track_order', { order_id }) });
      return;
    }
    if (updatedConstraints && shopping.shopping_budget !== priorShopping.shopping_budget && !intent) {
      events.push({ type: 'assistant', text: `Shopping budget set to ₹${shopping.shopping_budget}.` });
      return;
    }
    const observations: ProviderObservation[] = [];
    const stepProvider = provider.beginTurn?.() ?? (request => provider.step(request));
    const messages = providerMessages(history.turns, privateValues);
    const safeShopping = { ...shopping, cuisine: shopping.cuisine && redact(shopping.cuisine, privateValues),
      dish: shopping.dish && redact(shopping.dish, privateValues) };
    const context = { messages, tools: allowedTools, saved, shopping: safeShopping, checkout_pending,
      clarification: row.clarification && redact(row.clarification, privateValues) };
    if (intent) {
      const resolved = await resolveAction(intent, history.turns, call, policy);
      if ('question' in resolved) {
        clarify(resolved.question);
        return;
      }
      const action_candidate = resolved.action;
      const output = await invokeProvider(stepProvider, { ...context, action_candidate, observations, signal }, publish);
      if (output.type !== 'action' || !isDeepStrictEqual(output.proposal, action_candidate)) {
        events.push(problem('ACTION_REQUIRES_USER', 'The proposed action did not match your request. Restate the exact change.'));
        return;
      }
      if (action_candidate.type === 'cancel') {
        events.push({ type: 'order', order: await call('cancel_order', action_candidate.args) });
      } else {
        await state.beforeChange(principal.id, row);
        const cart = await editCart(action_candidate, call, policy, principal.profile.revision, resolved.cart);
        changes.cart = safeCart(cart);
        changes.clarification = null;
        events.push({ type: 'cart', cart });
      }
      return;
    }

    const seen = new Set<string>();
    for (let step = 0; step <= 4; step++) {
      signal.throwIfAborted();
      const output = await invokeProvider(stepProvider, { ...context, observations: [...observations], signal }, publish);
      if (output.type === 'answer' || output.type === 'clarify') {
        if (groundDiscovery(observations, events)) return;
        const order = events.findLast(event => event.type === 'order');
        const cart = events.findLast(event => event.type === 'cart');
        const unavailableOrder = observations.some(observation => observation.name === 'track_order' && observation.error);
        if (order) events.push({ type: 'assistant', text: `Current order status: ${order.order.status.replaceAll('_', ' ').toLowerCase()}.` });
        else if (cart) events.push({ type: 'assistant', text: `The current cart totals ₹${cart.cart.total}.` });
        else if (unavailableOrder) events.push({ type: 'assistant', text: 'That order is unavailable for this account.' });
        else clarify('What dish, cuisine, or restaurant would you like me to look up?');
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
          groundDiscovery(observations, events);
          events.push(problem('TOOL_LOOP', 'A repeated lookup was stopped.'));
          return;
        }
        seen.add(key);
        let data;
        switch (name) {
          case 'search_restaurants': {
            const args = mcpTools[name].input.parse(output.args);
            data = await call(name, { ...policy.discover(args), page: args.page, limit: args.limit });
            break;
          }
          case 'get_menu': {
            const { restaurant_id, ...args } = mcpTools[name].input.parse(output.args);
            data = await call(name, { restaurant_id, ...policy.discover(args) });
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
        observations.push({ name, data: providerResult(name, data) });
      } catch (error) {
        if (error instanceof ToolRejection) observations.push({ name, error: error.code });
        else if (error instanceof z.ZodError) observations.push({ name, error: 'INVALID_INPUT' });
        else throw error;
      }
    }
    groundDiscovery(observations, events);
    events.push(problem('TOOL_LIMIT', 'The tool limit for this turn was reached.'));
  }

  return {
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

async function invokeProvider(step: GenieProvider['step'], input: ProviderInput, publish: (event: GenieEvent) => void) {
  const started = performance.now();
  const deadline = AbortSignal.timeout(providerTimeoutMs);
  const signal = AbortSignal.any([input.signal, deadline]);
  let usage: z.output<typeof providerStep>['usage'];
  try {
    signal.throwIfAborted();
    const result = providerStep.safeParse(await abortable(step({ ...input, signal }), signal));
    if (!result.success) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
    usage = result.data.usage;
    return result.data.output;
  } catch (error) {
    if (input.signal.aborted) throw new ProviderFailure('TURN_CANCELLED');
    if (deadline.aborted) throw new ProviderFailure('PROVIDER_TIMEOUT');
    throw error instanceof ProviderFailure ? error : new ProviderFailure('PROVIDER_INVALID_RESPONSE');
  } finally {
    publish({ type: 'usage', requests: 1, duration_ms: Math.round(performance.now() - started),
      ...(usage?.input_tokens !== undefined ? { input_tokens: usage.input_tokens } : {}),
      ...(usage?.output_tokens !== undefined ? { output_tokens: usage.output_tokens } : {}) });
  }
}

function providerMessage(code: string) {
  if (code === 'PROVIDER_RATE_LIMIT') return 'The assistant is currently rate limited. Try again later.';
  if (code === 'PROVIDER_TIMEOUT') return 'The assistant timed out. Try again when ready.';
  if (code === 'TURN_CANCELLED') return 'The turn was cancelled.';
  return 'The assistant could not finish this request.';
}

function groundDiscovery(observations: ProviderObservation[], events: Receipt) {
  const result = [...observations].reverse().find(entry => entry.name === 'search_restaurants' || entry.name === 'get_menu');
  if (!result) return false;
  if (result.error && result.error !== 'NOT_FOUND') {
    events.push(problem(result.error, 'The catalogue lookup could not be completed. Try a new lookup.'));
    return true;
  }
  const data = result.data;
  const dishes = data && 'restaurants' in data
    ? data.restaurants.flatMap(restaurant => restaurant.dishes.map(dish => ({ ...dish, restaurant_name: restaurant.name })))
    : data && 'restaurant' in data && data.restaurant && data.dishes
      ? data.dishes.map(dish => ({ ...dish, restaurant_name: data.restaurant!.name })) : [];
  const options = dishes.slice(0, 3).map(({ id, restaurant_id, restaurant_name, name, price, eta_minutes }) => ({
    id, restaurant_id, restaurant_name, name, price, eta_minutes
  }));
  events.push({ type: 'suggestions', dishes: options });
  events.push({ type: 'assistant', text: options.length
    ? options.map(dish => `${dish.name} (${dish.id}) from ${dish.restaurant_name}, ₹${dish.price}, estimated ${dish.eta_minutes} min`).join('\n')
    : 'No eligible dishes matched this lookup. Would you like to try a different dish or restaurant?' });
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

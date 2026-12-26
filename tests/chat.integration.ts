import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import { chatFrame, chatTurn, conversationHistory, conversationList, type ChatFrame } from '../shared/chat.ts';
import type { GenieAction, PreviewDisplay } from '../shared/genie.ts';
import type { ProfileInput } from '../shared/http.ts';
import type { GenieProvider } from '../server/genie/provider.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Chat integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_chat_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);
const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');
const { ProviderFailure } = await built<typeof import('../server/genie/provider.ts')>('genie/provider');
const { defaultGeminiModel } = await built<typeof import('../server/genie/gemini.ts')>('genie/gemini');
const { createGeminiProvider } = await built<typeof import('../server/genie/gemini.ts')>('genie/gemini');
const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const live = process.env.GENIE_LIVE_SMOKE === '1';
const model = process.env.GENIE_MODEL_ID?.trim() || defaultGeminiModel;
const address = 'Synthetic Chat Delivery Address';
const jsonHeaders = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };
const dosa = { restaurant_id: 'R085', dish_id: 'D2114', quantity: 1 };
const large = { restaurant_id: 'R044', dish_id: 'D1077', quantity: 10 };
let now = Date.now();
let createdSchema = false;
let listener: Awaited<ReturnType<typeof startListener>>;
let restrictionListener: Awaited<ReturnType<typeof startListener>>;
let afterRead: (() => Promise<void>) | undefined;
let queuedFailure: string | undefined;
let intercept: ((tool: string, request: () => Promise<Response>) => Promise<Response>) | undefined;
const scripted: GenieProvider = { async step(input) {
  if (queuedFailure) throw new ProviderFailure(queuedFailure);
  const latest = input.messages.at(-1)?.text ?? '';
  if (input.observations.length) {
    await afterRead?.();
    const last = input.observations.at(-1)!;
    if (last.error === 'ACTION_REQUIRES_USER') return { output: { type: 'clarify', text: 'I did not run that action. Please clarify.' } };
    if (last.error === 'BUDGET_EXCEEDED' || last.error === 'CART_CHANGED' || last.error === 'ALLERGEN_CONFLICT' || last.error === 'DIET_CONFLICT') {
      return { output: { type: 'answer', text: last.detail ?? last.error } };
    }
    if (last.name === 'add_to_cart' && last.error === 'NOT_FOUND') {
      return { output: { type: 'clarify', text: 'That dish is not eligible under your restrictions.' } };
    }
    return { output: { type: 'answer', text: 'Here are matches.' }, usage: { input_tokens: 10, output_tokens: 5 } };
  }
  const add = /^Add (?:one|\d+) (D\d{4})\b/i.exec(latest);
  if (add) return { output: { type: 'tool', name: 'add_to_cart', args: { dish_id: add[1], quantity: 1 } } };
  if (/^make it (two|three|one|six)\.?$/i.test(latest)) {
    const qty = /six/i.test(latest) ? 6 : /three/i.test(latest) ? 3 : /two/i.test(latest) ? 2 : 1;
    const item = input.cart_summary?.items[0];
    if (!item?.dish_id || (input.cart_summary?.items.length ?? 0) > 1) {
      return { output: { type: 'clarify', text: 'Which item would you like to update?' } };
    }
    return { output: { type: 'tool', name: 'edit_cart', args: { action: 'set_quantity', dish_id: item.dish_id, quantity: qty } } };
  }
  if (/^set my shopping budget/i.test(latest)) {
    return { output: { type: 'answer', text: 'Shopping budget updated.' } };
  }
  if (/^my total budget is/i.test(latest)) {
    return { output: { type: 'answer', text: 'Budget updated.' } };
  }
  if (/^find something good/i.test(latest)) {
    return { output: { type: 'clarify', text: 'What dish or cuisine are you in the mood for?' } };
  }
  if (/^i can't eat peanuts/i.test(latest)) {
    return { output: { type: 'answer', text: 'Noted — avoiding peanuts.' } };
  }
  if (/^do not spend more than/i.test(latest)) {
    return { output: { type: 'answer', text: 'Got it — keeping the total within ₹500.' } };
  }
  if (/^keep it under/i.test(latest)) {
    return { output: { type: 'clarify', text: 'Is that limit per dish or for the whole order?' } };
  }
  if (/dinner|veg/i.test(latest) && !/dosa/i.test(latest)) {
    return { output: { type: 'tool', name: 'search_restaurants', args: {} } };
  }
  return { output: { type: 'tool', name: 'search_restaurants', args: { dish_name: 'Mysore Masala Dosa' } } };
} };

async function startListener(provider?: GenieProvider, apiKey?: string) {
  const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin,
    GOOGLE_GENERATIVE_AI_API_KEY: apiKey, GENIE_MODEL_ID: model });
  const app = createApp(db, config, () => undefined, () => new Date(now), { provider,
    transportFetch: async (input, init) => {
      const params = typeof init?.body === 'string' ? JSON.parse(init.body).params : undefined;
      return params?.name && intercept ? intercept(params.name, () => fetch(input, init)) : fetch(input, init);
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert(bound && typeof bound !== 'string');
  config.PORT = bound.port;
  return { url: `http://127.0.0.1:${bound.port}`, async close() {
    await app.locals.drainChat();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }, drain: () => app.locals.drainChat() as Promise<void> };
}

before(async () => {
  const key = live ? process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() : undefined;
  if (live) assert(key, 'Configure GOOGLE_GENERATIVE_AI_API_KEY in ignored .env.local.');
  await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  createdSchema = true;
  const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const env = { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href };
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { env, stdio: 'ignore', timeout: 60_000 });
  execFileSync(process.execPath, [cli, 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'],
    { env, stdio: 'ignore', timeout: 60_000 });
  await seedCatalogue(db, await loadCatalogue());
  listener = await startListener(live ? undefined : scripted, key);
  // Keep synthetic restriction accounts within a separate listener's real signup quota.
  restrictionListener = await startListener(scripted);
});

afterEach(() => { afterRead = undefined; intercept = undefined; queuedFailure = undefined; });
after(async () => {
  try {
    if (listener) await listener.close();
    if (restrictionListener) await restrictionListener.close();
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

const base = '/api/genie/conversations';
const messages = (id: string) => `${base}/${id}/messages`;

async function account(profile: Partial<ProfileInput> = {}, home = listener.url) {
  const response = await fetch(home + '/api/auth/signup', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({
      email: `${randomUUID()}@example.test`, password: 'synthetic-chat-password',
      profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 3000, address, ...profile }
    })
  });
  assert.equal(response.status, 201);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  function send(path: string, body?: unknown, options?: { method?: string; agent?: string; signal?: AbortSignal; csrf?: boolean; origin?: string; bearer?: string }) {
    return fetch((options?.agent ?? home) + path, {
      method: options?.method ?? (body ? 'POST' : 'GET'), signal: options?.signal,
      headers: { Cookie: cookie!, ...(body ? jsonHeaders : {}), ...(options?.csrf === false ? { 'X-Twiggy-CSRF': '0' } : {}),
        ...(options?.origin ? { Origin: options.origin } : {}), ...(options?.bearer ? { Authorization: 'Bearer ' + options.bearer } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
  }
  const me = await send('/api/me');
  assert.equal(me.status, 200);
  const { id: userId } = await me.json() as { id: string };
  async function create() {
    const response = await send(base, {});
    assert.equal(response.status, 201);
    return (await response.json() as { id: string }).id;
  }
  return { cookie, send, create, userId };
}

type Account = Awaited<ReturnType<typeof account>>;
function message(text: string, action?: GenieAction) { return { message_id: randomUUID(), text, action }; }
function reply(preview: PreviewDisplay, text = 'Yes.') {
  return { ...message(text), reply_to: { preview_id: preview.preview_id, prompt_id: preview.prompt_id, stage: preview.approval_step } };
}
function bodyEvent<Type extends ChatFrame['event']['type']>(frames: ChatFrame[], type: Type) {
  const found = frames.map(frame => frame.event).find(event => event.type === type);
  assert(found, `Expected ${type}, got ${frames.map(frame => frame.event.type === 'error' ? frame.event.code : frame.event.type).join(', ')}`);
  return found as Extract<ChatFrame['event'], { type: Type }>;
}
function assertError(frames: ChatFrame[], code: string) {
  assert.equal(bodyEvent(frames, 'error').code, code);
}
function orderCount(a: Account) { return db.order.count({ where: { user_id: a.userId } }); }
async function cart(a: Account) {
  const response = await a.send('/api/cart');
  assert.equal(response.status, 200);
  return response.json();
}

async function* streamEvents(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  assert.match(response.headers.get('cache-control') ?? '', /no-transform/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const record = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (record.startsWith(':')) continue;
        const [id, type, data] = record.split('\n');
        assert(data.startsWith('data: '));
        const frame = chatFrame.parse(JSON.parse(data.slice(6)));
        assert.equal(id, 'id: ' + frame.id);
        assert.equal(type, 'event: ' + frame.event.type);
        yield frame;
      }
    }
    assert.equal(buffer, '');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function collect(response: Response) {
  const frames: ChatFrame[] = [];
  for await (const frame of streamEvents(response)) frames.push(frame);
  assert.equal(frames[0]?.event.type, 'turn_started');
  assert.equal(frames.at(-1)?.event.type, 'done');
  assert.deepEqual(frames.map(frame => frame.index), frames.map((_, index) => index));
  assert.equal(new Set(frames.map(frame => frame.id)).size, frames.length);
  return frames;
}

async function submit(a: Account, id: string, body: ReturnType<typeof message> | ReturnType<typeof reply>) {
  const frames = await collect(await a.send(messages(id), body));
  assert(frames.every(frame => frame.conversation_id === id && frame.message_id === body.message_id));
  return frames;
}

async function prepare(a: Account, args = dosa) {
  const id = await a.create();
  await submit(a, id, message('Add this dish', { type: 'add', args }));
  const preview = bodyEvent(await submit(a, id, message('Checkout')), 'preview').preview;
  return { id, preview };
}

test('explicit order reads and cancellation enforce host negation/ownership guards and replay only the receipt', async () => {
  const orderProvider: GenieProvider = { async step(input) {
    const latest = input.messages.at(-1)?.text ?? '';
    if (input.observations.length) {
      const last = input.observations.at(-1)!;
      if (last.error === 'ACTION_REQUIRES_USER') return { output: { type: 'clarify', text: 'Please send a direct cancellation request.' } };
      if (last.error === 'NOT_FOUND') return { output: { type: 'answer', text: 'Order not found.' } };
      return { output: { type: 'answer', text: 'Done.' } };
    }
    const idMatch = /([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})/i.exec(latest);
    if (/cancel/i.test(latest)) {
      const targetId = idMatch?.[1] ?? input.recent_orders?.[0]?.order_id;
      if (!targetId) return { output: { type: 'clarify', text: 'Which order should I cancel?' } };
      return { output: { type: 'tool', name: 'cancel_order', args: { order_id: targetId } } };
    }
    if (/where is my order/i.test(latest) && input.recent_orders?.[0]) {
      return { output: { type: 'tool', name: 'track_order', args: { order_id: input.recent_orders[0].order_id } } };
    }
    return { output: { type: 'clarify', text: 'How can I help?' } };
  } };
  const agentListener = await startListener(orderProvider);
  try {
    const a = await account({}, agentListener.url);
    const outsider = await account({}, agentListener.url);
    const { id, preview } = await prepare(a);
    const placed = bodyEvent(await submit(a, id, reply(preview)), 'order').order;
    const tools: string[] = [];
    intercept = async (tool, send) => { tools.push(tool); return send(); };
    const send = async (body: ReturnType<typeof message>, user = a, conversation = id) =>
      collect(await user.send(messages(conversation), body));
    bodyEvent(await send(message('Cancel that order if it has not shipped.')), 'clarification');
    assert.deepEqual(tools, []);
    const other = await outsider.create();
    bodyEvent(await send(message('Cancel my order.'), outsider, other), 'clarification');
    const foreignAttempt = await send(message(`Cancel order ${placed.id}.`), outsider, other);
    assert(foreignAttempt.some(frame => frame.event.type === 'tool' && frame.event.code === 'NOT_FOUND'));
    assert.equal(await db.orderEvent.count({ where: { order_id: placed.id, status: 'CANCELLED' } }), 0);
    assert.equal(bodyEvent(await send(message('Where is my order?')), 'order').order.id, placed.id);
    const cancel = message('Cancel that order.');
    const receipt = await send(cancel);
    assert.equal(bodyEvent(receipt, 'order').order.status, 'CANCELLED');
    assert.deepEqual(await send(cancel), receipt);
    assert.deepEqual(tools, ['cancel_order', 'track_order', 'cancel_order']);
    assert.equal(await db.orderEvent.count({ where: { order_id: placed.id, status: 'CANCELLED' } }), 1);
  } finally { await agentListener.close(); }
});

test('Gemini HTTP retries one tool call without repeating the authorized cart mutation', async () => {
  let attempts = 0;
  const advanced = createGeminiProvider('synthetic-key', undefined, async () => {
    if (++attempts === 1) return Response.json({ error: { message: 'Temporarily unavailable' } }, { status: 503 });
    if (attempts === 2) {
      return Response.json({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
        name: 'add_to_cart', args: { dish_id: dosa.dish_id, restaurant_id: dosa.restaurant_id, quantity: 1 }
      } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 14, totalTokenCount: 45 } });
    }
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'Added Mysore Masala Dosa to your basket.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 } });
  });
  const retryListener = await startListener(advanced);
  let writes = 0;
  intercept = async (tool, send) => { if (tool === 'add_to_cart') writes++; return send(); };
  try {
    const a = await account({}, retryListener.url);
    const id = await a.create();
    const add = message(`Add 1 ${dosa.dish_id} to my cart.`);
    const submitAdd = async () => collect(await a.send(messages(id), add, { agent: retryListener.url }));
    const result = await submitAdd();
    assert.equal(bodyEvent(result, 'usage').requests, 2);
    assert.equal(bodyEvent(result, 'cart').cart.items[0].quantity, 1);
    assert.deepEqual(await submitAdd(), result);
    assert.equal(writes, 1);
    assert.equal(attempts, 3);
    assert.equal((await cart(a)).total, 272);
  } finally { await retryListener.close(); }
});

test('explicit unavailable dishes retain search constraints and only show eligible related MCP matches', async () => {
  let providerSteps = 0;
  const hostile = await startListener({ async step(input) {
    providerSteps++;
    const latest = input.messages.at(-1)?.text ?? '';
    if (input.observations.length === 0) {
      return { output: { type: 'tool', name: 'search_restaurants', args: {
        dish_name: /sapphire dosa/i.test(latest) ? 'sapphire dosa' : 'saffron moon dumplings',
        diet: 'nonveg', budget: 9000
      } } };
    }
    if (/sapphire dosa/i.test(latest) && input.observations.length === 1) {
      return { output: { type: 'tool', name: 'search_restaurants', args: { dish_name: 'dosa', diet: 'nonveg', budget: 9000 } } };
    }
    return { output: { type: 'answer', text: /sapphire/i.test(latest)
      ? 'No sapphire dosa matched; here are related eligible dosa alternatives.'
      : 'No eligible dishes matched saffron moon dumplings.' } };
  } });
  try {
    const a = await account({ budget: 300 }, hostile.url);
    const id = await a.create();
    const ask = async (text: string) => collect(await a.send(messages(id), message(text), { agent: hostile.url }));
    const none = await ask('Order two saffron moon dumplings.');
    assert.match(bodyEvent(none, 'assistant').text, /No eligible dishes matched .*saffron moon dumplings/i);
    assert.equal(bodyEvent(none, 'suggestions').dishes.length, 0);
    const alternatives = await ask('I want sapphire dosa without dairy under 280 within 30 minutes.');
    assert.match(bodyEvent(alternatives, 'assistant').text, /related eligible dosa alternatives/is);
    const suggested = bodyEvent(alternatives, 'suggestions').dishes;
    assert(suggested.length > 0);
    for (const row of suggested) {
      const dish = await db.dish.findUniqueOrThrow({ where: { id: row.id } });
      assert.match(dish.name, /dosa/i);
      assert.equal(dish.veg_type, 'veg');
      assert(!dish.allergens.some(allergen => ['dairy', 'peanut'].includes(allergen)));
      assert(row.price <= 280 && row.eta_minutes <= 30);
    }
    assert(providerSteps >= 4);
    assert.equal((await cart(a)).total, 0);
    assert.equal(await orderCount(a), 0);
  } finally { await hostile.close(); }
});

test('quantity edits clarify ambiguity, check revisions and return one replayable receipt', async () => {
  const local = await startListener(scripted);
  try {
    const a = await account({ budget: 600 }, local.url);
    const { id, preview } = await prepare(a);
    await submit(a, id, message("Wait, don't order yet."));
    const edit = message('Make it two.');
    let writes = 0;
    intercept = async (tool, send) => { if (tool === 'edit_cart') writes++; return send(); };
    const edited = await submit(a, id, edit);
    assert.equal(bodyEvent(edited, 'cart').cart.total, 544);
    assert.deepEqual(await submit(a, id, edit), edited);
    assert.equal(writes, 1);
    assertError(await submit(a, id, reply(preview)), 'APPROVAL_MISMATCH');
    const over = await submit(a, id, message('Make it three.'));
    assert(over.some(frame => frame.event.type === 'assistant' && /exceeds|budget/i.test(frame.event.text)));
    assert.equal((await cart(a)).items[0].quantity, 2);
    assert.equal(await orderCount(a), 0);
    intercept = async (tool, send) => {
      if (tool === 'get_menu') assert.equal((await a.send(`/api/cart/items/${dosa.dish_id}`, { quantity: 1 }, { method: 'PATCH' })).status, 200);
      return send();
    };
    const changed = await submit(a, id, message('Make it one.'));
    assert(changed.some(frame => frame.event.type === 'tool' && frame.event.code === 'CART_CHANGED'));
    assert.equal((await cart(a)).items[0].quantity, 1);
    const b = await account({ budget: 3000 }, local.url);
    const other = await b.create();
    intercept = undefined;
    for (const dish_id of [dosa.dish_id, 'D2106']) {
      bodyEvent(await submit(b, other, message('Add this dish', { type: 'add', args: { ...dosa, dish_id } })), 'cart');
    }
    const unresolved = await submit(b, other, message('Make it two.'));
    bodyEvent(unresolved, 'clarification');
    assert(!unresolved.some(frame => frame.event.type === 'tool' && frame.event.name === 'edit_cart'));
    assert.equal((await cart(a)).items[0].quantity, 1);
  } finally { await local.close(); }
});

test('ask once for a food preference, then merge the answer without losing constraints or editing the cart', async () => {
  const local = await startListener(scripted);
  try {
    const a = await account({ city: 'Mumbai', allergens: ['peanut'] }, local.url);
    const id = await a.create();
    const ask = await submit(a, id, message('Find something good under 300 without dairy.'));
    assert.equal(ask.filter(frame => frame.event.type === 'clarification').length, 1);
    assert(!ask.some(frame => frame.event.type === 'tool'));
    const answer = await submit(a, id, message('Show me vegetarian dosa options under 500.'));
    const options = bodyEvent(answer, 'suggestions').dishes;
    assert(options.length > 0);
    for (const option of options) {
      const dish = await db.dish.findUniqueOrThrow({ where: { id: option.id } });
      assert.match(dish.name, /dosa/i);
      assert.equal(dish.veg_type, 'veg');
      assert(!dish.allergens.some(allergen => ['peanut', 'dairy'].includes(allergen)));
      assert(option.price <= 300);
    }
    assert.equal((await cart(a)).total, 0);
    assert.equal(await orderCount(a), 0);
    const other = await a.create();
    bodyEvent(await submit(a, other, message('Make it two.')), 'clarification');
    bodyEvent(await submit(a, other, message('Find vegetarian dosa options.')), 'suggestions');
    assert.equal((await cart(a)).items.length, 0);
  } finally { await local.close(); }
});

test('course discovery applies locked constraints even when the model omits or widens filters', async () => {
  const local = await startListener({ async step(input) {
    if (input.observations.length) return { output: { type: 'answer', text: 'Here are eligible matches.' } };
    return { output: { type: 'tool', name: 'search_restaurants', args: { diet: 'nonveg', budget: 9999, limit: 1 } } };
  } });
  try {
    for (const config of [{ city: 'Bengaluru' as const, text: 'Find a dessert under 150 within 90 minutes.', allergens: ['tree_nut'], ceiling: 150 },
      { city: 'Pune' as const, text: 'A vegetarian dinner without dairy under 350 within 90 minutes.', allergens: ['dairy'], ceiling: 350 }]) {
      const a = await account({ city: config.city, allergens: config.allergens }, local.url);
      const id = await a.create();
      const frames = await submit(a, id, message(config.text));
      const choices = bodyEvent(frames, 'suggestions').dishes;
      assert(choices.length > 0);
      for (const option of choices) {
        const dish = await db.dish.findUniqueOrThrow({ where: { id: option.id } });
        assert.equal(dish.veg_type, 'veg');
        assert(!dish.allergens.some(allergen => config.allergens.includes(allergen)));
        assert(option.price <= config.ceiling);
        assert(option.eta_minutes <= 90);
      }
    }
  } finally { await local.close(); }
});

test('a failed model continuation still renders an authoritative completed lookup', async () => {
  const deadlines: number[] = [];
  const local = await startListener({ async step(input) {
    assert(input.deadline);
    deadlines.push(input.deadline - performance.now());
    if (input.observations.length) throw new ProviderFailure('PROVIDER_TIMEOUT');
    return { output: { type: 'tool', name: 'search_restaurants', args: { dish_name: 'Mysore Masala Dosa' } } };
  } });
  try {
    const a = await account({}, local.url);
    const id = await a.create();
    const result = await submit(a, id, message('Show me dosa ideas.'));
    assert(bodyEvent(result, 'suggestions').dishes.length > 0);
    assert(!result.some(frame => frame.event.type === 'error'));
    assert.equal(deadlines.length, 2);
    assert(deadlines.every(ms => ms > 12_000 && ms <= 20_000));
    assert.equal(await orderCount(a), 0);
  } finally { await local.close(); }
});

async function recover(a: Account, id: string, msg: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await a.send(`${messages(id)}/${msg}`);
    const turn = chatTurn.parse(await response.json());
    if (response.status === 200) return turn;
    assert.equal(response.status, 202);
    await delay(75);
  }
  assert.fail('The accepted turn did not settle.');
}

test('authenticated listings and history paginate, and unknown and foreign IDs have equivalent errors', async () => {
  const a = await account();
  const b = await account();
  assert.equal((await fetch(listener.url + base)).status, 401);
  assert.equal((await a.send(base, {}, { csrf: false })).status, 403);
  assert.equal((await a.send(base, {}, { origin: 'https://foreign.example' })).status, 403);
  assert.equal((await a.send(base, {}, { bearer: 'x'.repeat(43) })).status, 401);
  assert.equal((await a.send(base, { user_id: b.userId })).status, 400);
  const first = await a.create();
  await a.create();
  const id = await a.create();
  const list = conversationList.parse(await (await a.send(base + '?limit=1')).json());
  assert.equal(list.conversations.length, 1);
  assert(list.next_cursor);
  const next = conversationList.parse(await (await a.send(base + '?limit=2&cursor=' + encodeURIComponent(list.next_cursor))).json());
  assert.equal(next.conversations.length, 2);
  assert.equal(new Set([...list.conversations, ...next.conversations].map(row => row.id)).size, 3);
  assert.equal((await b.send(base)).status, 200);
  assert.equal((await a.send(base + '?limit=51')).status, 400);
  assert.equal((await a.send(base + '?cursor=invalid')).status, 400);
  assert.equal((await a.send(messages(id), { ...message('Yes'), approved: true })).status, 400);
  assert.equal((await a.send(messages(id), { ...message('x'.repeat(2001)) })).status, 400);
  const stored = message('Find a dosa');
  await submit(a, id, stored);
  await submit(a, id, message('Show dishes'));
  const latest = conversationHistory.parse(await (await a.send(`${base}/${id}?limit=1`)).json());
  assert.deepEqual(latest.turns.map(turn => turn.sequence), [2]);
  assert.equal(latest.next_before, 2);
  const history = conversationHistory.parse(await (await a.send(`${base}/${id}?limit=1&before=2`)).json());
  assert.equal(history.turns[0].message_id, stored.message_id);
  assert.equal(history.next_before, null);
  const foreign = await b.send(`${base}/${id}`);
  const absent = await b.send(`${base}/${randomUUID()}`);
  assert.equal(foreign.status, 404);
  assert.equal(absent.status, 404);
  assert.deepEqual(await foreign.json(), await absent.json());
  for (const path of [`${messages(id)}/${stored.message_id}`, `${messages(first)}/${stored.message_id}`]) {
    assert.equal((await b.send(path)).status, 404);
  }
  const evaluation = await fetch(listener.url + '/api/eval/token', {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: [] })
  });
  assert.equal(evaluation.status, 200);
  const { token } = await evaluation.json() as { token: string };
  assert.equal((await a.send(base, undefined, { bearer: token })).status, 401);
});

test('HTTP delivers real tool progress while the provider is still running and retrieves the settled receipt', async () => {
  const a = await account();
  const id = await a.create();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  afterRead = () => hold;
  const body = message('Find a spicy vegetarian dosa without peanuts');
  const frames: ChatFrame[] = [];
  try {
    for await (const frame of streamEvents(await a.send(messages(id), body))) {
      frames.push(frame);
      if (frame.event.type === 'tool') {
        const pending = await a.send(`${messages(id)}/${body.message_id}`);
        assert.equal(pending.status, 202);
        assert.equal(pending.headers.get('retry-after'), '2');
        assert.equal((await a.send(messages(id), body)).status, 409);
        assert.equal((await a.send(messages(id), message('Concurrent chat'))).status, 409);
        release();
      }
    }
  } finally { release(); }
  const start = bodyEvent(frames, 'tool_started');
  const result = bodyEvent(frames, 'tool');
  assert.equal(start.name, 'search_restaurants');
  assert.equal(result.call_id, start.call_id);
  assert.equal(result.outcome, 'success');
  assert(result.result?.matches);
  // P17 Fix 07: structured suggestion cards carry dish prices; discovery prose stays concise without internal IDs.
  assert(bodyEvent(frames, 'suggestions').dishes.every(dish => Number.isInteger(dish.price) && dish.price >= 0));
  assert(!/\bD\d{4}\b/.test(bodyEvent(frames, 'assistant').text));
  assert.equal(frames.at(-1)?.event.type, 'done');
  assert.deepEqual((await recover(a, id, body.message_id)).events, frames);
  assert.deepEqual(await submit(a, id, body), frames);
  const conflict = await a.send(messages(id), { ...body, text: 'Different payload' });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'MESSAGE_CONFLICT');
});

test('disconnect after a committed cart write preserves the receipt and duplicate POST never writes again', async () => {
  const a = await account();
  const id = await a.create();
  let committed!: () => void;
  const reached = new Promise<void>(resolve => { committed = resolve; });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  intercept = async (name, request) => {
    const response = await request();
    if (name === 'add_to_cart') {
      writes++;
      await response.clone().arrayBuffer();
      committed();
      await hold;
    }
    return response;
  };
  const abort = new AbortController();
  const body = message('Add one dosa', { type: 'add', args: dosa });
  try {
    const response = await a.send(messages(id), body, { signal: abort.signal });
    assert.equal(response.status, 200);
    const partial = response.body!.getReader();
    assert.match(new TextDecoder().decode((await partial.read()).value), /turn_started/);
    await Promise.race([reached, delay(4000).then(() => assert.fail('Cart write never reached MCP.'))]);
    assert.equal((await cart(a)).total, 272);
    abort.abort();
    await partial.cancel().catch(() => undefined);
  } finally { release(); }
  const recovered = await recover(a, id, body.message_id);
  assert.equal(bodyEvent(recovered.events, 'cart').cart.total, 272);
  assert.deepEqual(await submit(a, id, body), recovered.events);
  assert.equal(writes, 1);
  assert.equal((await cart(a)).items[0].quantity, 1);
  assert.equal(await db.bearerToken.count({ where: { user_id: a.userId } }), 0);

  const restarted = await startListener();
  try {
    const response = await a.send(`${messages(id)}/${body.message_id}`, undefined, { agent: restarted.url });
    assert.equal(response.status, 200);
    assert.deepEqual(chatTurn.parse(await response.json()), recovered);
    const unavailable = await collect(await a.send(messages(id), message('Find a dosa'), { agent: restarted.url }));
    assertError(unavailable, 'PROVIDER_NOT_CONFIGURED');
  } finally { await restarted.close(); }
});

test('checkout at ₹2,000 enforces real prompt-bound consent and concurrent approvals write one order', async () => {
  const a = await account({ city: 'Pune' });
  const b = await account();
  const { id, preview } = await prepare(a, { restaurant_id: 'R023', dish_id: 'D0559', quantity: 20 });
  assert.equal(preview.cart.total, 2000);
  assert.equal(preview.confirmations_required, 1);
  const stored = await db.genieConversation.findUniqueOrThrow({ where: { id } });
  assert(stored.confirmation);
  const history = await (await a.send(`${base}/${id}`)).text();
  assert(!history.includes(stored.confirmation) && !history.includes('confirmation_id') && !history.includes(a.cookie));
  const traces = conversationHistory.parse(JSON.parse(history)).turns.flatMap(turn => turn.events)
    .filter(frame => frame.event.type === 'tool_started' || frame.event.type === 'tool');
  assert(!JSON.stringify(traces).includes(address));
  const other = await a.create();
  assertError(await submit(a, other, reply(preview)), 'APPROVAL_MISMATCH');
  assert.equal((await b.send(messages(id), reply(preview))).status, 404);
  await submit(a, id, message('Yes.'));
  for (const text of ['Yes if the address is correct.', 'Yes, but remove the dessert.']) {
    bodyEvent(await submit(a, id, reply(preview, text)), 'clarification');
  }
  assert.equal(await orderCount(a), 0);

  const typed = message('Confirm.', { type: 'consent', ...reply(preview).reply_to });
  const replies = await Promise.all([a.send(messages(id), typed), a.send(messages(id), reply(preview))]);
  let emitted = 0;
  for (const res of replies) {
    if (res.status === 409) assert.equal((await res.json()).error.code, 'TURN_IN_PROGRESS');
    else emitted += (await collect(res)).filter(frame => frame.event.type === 'order').length;
  }
  assert.equal(emitted, 1);
  assert.equal(await orderCount(a), 1);
  assert.equal((await cart(a)).total, 0);
  // Whichever request won, both duplicates must be safe and the winning receipt retains one order event.
  const retry = await submit(a, id, typed);
  assert(retry.some(frame => frame.event.type === 'order' || frame.event.type === 'error' && frame.event.code === 'APPROVAL_MISMATCH'));
  assert.equal(await orderCount(a), 1);
});

test('high-value prompt stages, rejection, expiry and stale cart remain authoritative', async () => {
  const a = await account({ city: 'Mumbai' });
  const { id, preview } = await prepare(a, large);
  await submit(a, id, reply(preview, 'No'));
  assertError(await submit(a, id, reply(preview)), 'APPROVAL_MISMATCH');
  const expiring = bodyEvent(await submit(a, id, message('Checkout')), 'preview').preview;
  now += 301_000;
  assertError(await submit(a, id, reply(expiring)), 'PREVIEW_EXPIRED');
  const stale = bodyEvent(await submit(a, id, message('Checkout')), 'preview').preview;
  assert.equal((await a.send('/api/cart/items/D1077', { quantity: 11 }, { method: 'PATCH' })).status, 200);
  assertError(await submit(a, id, reply(stale)), 'PREVIEW_STALE');
  const fresh = bodyEvent(await submit(a, id, message('Checkout')), 'preview').preview;
  const first = reply(fresh);
  const challengeReceipt = await submit(a, id, first);
  const challenge = bodyEvent(challengeReceipt, 'high_value_approval').preview;
  assert.equal(challenge.approval_step, 2);
  assert.notEqual(challenge.prompt_id, fresh.prompt_id);
  assert.equal(await orderCount(a), 0);
  assert(!challengeReceipt.some(frame => frame.event.type === 'order'));
  assert.deepEqual(await submit(a, id, first), challengeReceipt);
  assertError(await submit(a, id, reply({ ...fresh, approval_step: 2 })), 'APPROVAL_MISMATCH');
  const final = await submit(a, id, reply(challenge));
  assert.equal(bodyEvent(final, 'order').order.total, 2508);
  assert.equal(await orderCount(a), 1);
});

test('current history hides stale checkout prompts after profile and REST cart edits', async () => {
  const a = await account({ city: 'Mumbai' });
  const { id, preview: first } = await prepare(a, large);
  const second = bodyEvent(await submit(a, id, reply(first)), 'high_value_approval').preview;
  async function history() {
    const response = await a.send(`${base}/${id}?limit=20`);
    assert.equal(response.status, 200);
    return conversationHistory.parse(await response.json());
  }
  assert.equal((await history()).preview?.prompt_id, second.prompt_id);
  assert.equal((await a.send('/api/me/profile', { diet: 'eggetarian' }, { method: 'PATCH' })).status, 200);
  const afterProfileEdit = await history();
  assert.equal(afterProfileEdit.phase, 'INVALIDATED');
  assert.equal(afterProfileEdit.preview, null);
  assert(afterProfileEdit.turns.some(turn => turn.events.some(frame => frame.event.type === 'high_value_approval')));
  assertError(await submit(a, id, reply(second)), 'PREVIEW_STALE');

  await submit(a, id, message('Review my order.', { type: 'preview' }));
  assert.equal((await history()).phase, 'AWAITING_FIRST');
  assert.equal((await a.send(`/api/cart/items/${large.dish_id}`, { quantity: 9 }, { method: 'PATCH' })).status, 200);
  assert.equal((await history()).phase, 'INVALIDATED');
  assert.equal((await history()).preview, null);
  assert.equal(await orderCount(a), 0);
});

test('lost final and first-stage MCP responses keep persisted checkout recovery semantics over HTTP', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  let places = 0;
  intercept = async (name, request) => {
    const response = await request();
    if (name === 'place_order' && ++places === 1) {
      await response.arrayBuffer();
      throw new Error('Synthetic MCP response loss after commit.');
    }
    return response;
  };
  const approval = reply(preview);
  const uncertain = await submit(a, id, approval);
  assertError(uncertain, 'PLACEMENT_UNCERTAIN');
  assert.equal(await orderCount(a), 1);
  assert.deepEqual((await recover(a, id, approval.message_id)).events, uncertain);
  const recovery = message('Recover this checkout', { type: 'recover', preview_id: preview.preview_id });
  const recovered = await submit(a, id, recovery);
  assert(recovered.some(frame => frame.event.type === 'tool' && frame.event.code === 'PREVIEW_USED'));
  assert(recovered.some(frame => frame.event.type === 'tool' && frame.event.name === 'track_order'));
  assert.equal(bodyEvent(recovered, 'order').order.total, 272);
  assert.deepEqual(await submit(a, id, recovery), recovered);
  assert.equal(places, 2);
  assert.equal(await orderCount(a), 1);

  intercept = undefined;
  const office = await account({ city: 'Mumbai' });
  const high = await prepare(office, large);
  places = 0;
  intercept = async (name, request) => {
    const response = await request();
    if (name === 'place_order' && ++places === 1) {
      await response.arrayBuffer();
      throw new Error('Synthetic loss of the stage-two credential.');
    }
    return response;
  };
  const first = reply(high.preview);
  const lost = await submit(office, high.id, first);
  assertError(lost, 'RENEW_APPROVALS');
  assert.deepEqual(await submit(office, high.id, first), lost);
  assert.equal(places, 1);
  assert.equal(await orderCount(office), 0);
  const renewed = bodyEvent(await submit(office, high.id, message('Checkout')), 'preview').preview;
  assert.notEqual(renewed.preview_id, high.preview.preview_id);
  assert.equal(renewed.approval_step, 1);
});

test('₹300 shopping budget blocks ₹544 until explicitly changed and keeps task restrictions', async () => {
  const a = await account({ budget: 300, allergens: [] });
  const id = await a.create();
  await submit(a, id, message('Find vegetarian food without peanuts and dairy, under INR 300.'));
  bodyEvent(await submit(a, id, message('Add one D0156')), 'clarification');
  assert.equal((await cart(a)).total, 0);
  assert.equal(bodyEvent(await submit(a, id, message('Add one D2114')), 'cart').cart.total, 272);
  const blocked = await submit(a, id, message('Make it two'));
  assert(blocked.some(frame => frame.event.type === 'assistant' && /544/.test(frame.event.text)));
  assert.equal((await cart(a)).total, 272);
  assert.equal(await orderCount(a), 0);
  assert.equal((await a.send(messages(id), { ...message('Make it two'), budget: 600 })).status, 400);
  await submit(a, id, message('Set my shopping budget to INR 600'));
  assert.equal(bodyEvent(await submit(a, id, message('Make it two')), 'cart').cart.total, 544);
  const history = conversationHistory.parse(await (await a.send(`${base}/${id}`)).json());
  assert.deepEqual(history.constraints.allergens, ['peanut', 'dairy']);
  assert.equal(history.constraints.diet, 'veg');
  assert.equal(history.constraints.discovery_budget, 300);
  assert.equal(history.constraints.shopping_budget, 600);
  assert.equal((await (await a.send('/api/me')).json()).profile.budget, 300);
  assert.equal(await orderCount(a), 0);
});

test('provider errors settle safely and expired turn leases recover without rerunning the provider', async () => {
  const a = await account();
  const id = await a.create();
  for (const code of ['PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE']) {
    queuedFailure = code;
    const body = message('Find a dosa');
    const result = await submit(a, id, body);
    assertError(result, code);
    assert.deepEqual(await submit(a, id, body), result);
  }
  queuedFailure = undefined;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  afterRead = () => hold;
  const body = message('Find another dosa');
  try {
    for await (const frame of streamEvents(await a.send(messages(id), body))) {
      if (frame.event.type !== 'tool') continue;
      now += 91_000;
      const recovered = await recover(a, id, body.message_id);
      assertError(recovered.events, 'TURN_INTERRUPTED');
      assert.deepEqual(await submit(a, id, body), recovered.events);
      break;
    }
  } finally { release(); }
});

test('explicit purchase ceilings survive an external cart edit and a later preview', async () => {
  const a = await account({ budget: 1500 });
  const id = await a.create();
  await submit(a, id, message('Order a vegetarian meal without peanuts under INR 300.'));
  await submit(a, id, message('Add one D2114'));
  const overTwo = await submit(a, id, message('Make it two'));
  assert(overTwo.some(frame => frame.event.type === 'assistant' && /544/.test(frame.event.text)));
  assert.equal((await cart(a)).total, 272);
  assert.equal((await a.send('/api/cart/items/D2114', { quantity: 2 }, { method: 'PATCH' })).status, 200);
  assertError(await submit(a, id, message('Order this.')), 'BUDGET_EXCEEDED');
  assert.equal(await orderCount(a), 0);
  await submit(a, id, message('My total budget is INR 600.'));
  const policy = conversationHistory.parse(await (await a.send(`${base}/${id}`)).json()).constraints;
  assert.equal(policy.shopping_budget, 600);
  assert.equal(policy.total_limit, undefined);
  assert.deepEqual(policy.allergens, ['peanut']);
  const preview = bodyEvent(await submit(a, id, message('Order this.')), 'preview').preview;
  assert.equal(preview.cart.total, 544);
  assert.equal(await orderCount(a), 0);
});

test('a stated peanut exclusion survives discovery, selection, edits, preview and approval', async () => {
  const a = await account({ diet: 'nonveg', allergens: [], budget: 1000 }, restrictionListener.url);
  const id = await a.create();
  await submit(a, id, message("I can't eat peanuts."));
  const options = bodyEvent(await submit(a, id, message('Find a dinner.')), 'suggestions').dishes;
  assert(options.length > 0);
  const shown = await db.dish.findMany({ where: { id: { in: options.map(dish => dish.id) } } });
  assert.equal(shown.length, options.length);
  assert(shown.every(dish => !dish.allergens.includes('peanut')));

  const selected = shown[0];
  bodyEvent(await submit(a, id, message('Add selected dish', { type: 'add', args: {
    restaurant_id: selected.restaurant_id, dish_id: selected.id, quantity: 1
  } })), 'cart');
  await submit(a, id, message('Clear my cart', { type: 'edit', args: { action: 'clear' } }));
  const peanut = { ...dosa, dish_id: 'D2103' };
  assert((await db.dish.findUniqueOrThrow({ where: { id: peanut.dish_id } })).allergens.includes('peanut'));
  assertError(await submit(a, id, message('Add lemon rice', { type: 'add', args: peanut })), 'NOT_FOUND');
  bodyEvent(await submit(a, id, message('Add dosa', { type: 'add', args: dosa })), 'cart');
  assertError(await submit(a, id, message('Replace the dosa with lemon rice', { type: 'edit', args: {
    action: 'replace', dish_id: dosa.dish_id, replacement_dish_id: peanut.dish_id, quantity: 1
  } })), 'NOT_FOUND');
  assert.equal((await a.send('/api/cart/items', peanut)).status, 200);
  assertError(await submit(a, id, message('Make the dosa two', { type: 'edit', args: {
    action: 'set_quantity', dish_id: dosa.dish_id, quantity: 2
  } })), 'ALLERGEN_CONFLICT');
  assertError(await submit(a, id, message('Order this.')), 'ALLERGEN_CONFLICT');
  assert.equal(await orderCount(a), 0);
  await submit(a, id, message('Remove the lemon rice', { type: 'edit', args: {
    action: 'set_quantity', dish_id: peanut.dish_id, quantity: 0
  } }));
  const preview = bodyEvent(await submit(a, id, message('Order this.')), 'preview').preview;
  assert.equal(preview.cart.total, 272);
  assert.equal(bodyEvent(await submit(a, id, reply(preview)), 'order').order.items[0].dish_id, dosa.dish_id);
  assert.equal(await orderCount(a), 1);
});

test('mixed allergy declarations retain known exclusions and block subsequent tools and stale approval', async () => {
  const a = await account({ allergens: [] }, restrictionListener.url);
  const id = await a.create();
  assert.equal((await a.send('/api/cart/items', dosa)).status, 200);
  const preview = bodyEvent(await submit(a, id, message('Order this.')), 'preview').preview;
  const declaration = await submit(a, id, message("I'm severely allergic to peanuts and sesame. Find dinner."));
  bodyEvent(declaration, 'clarification');
  const constraints = conversationHistory.parse(await (await a.send(`${base}/${id}`)).json()).constraints;
  assert.deepEqual(constraints, { allergens: ['peanut'], unverified_allergy: true });
  const blocked = [
    await submit(a, id, message('Find a vegetarian dinner.')),
    await submit(a, id, message('Order this.')),
    await submit(a, id, message('Add another dosa', { type: 'add', args: dosa })),
    await submit(a, id, reply(preview))
  ];
  for (const frames of [declaration, ...blocked]) {
    assert(!frames.some(frame => ['tool_started', 'suggestions', 'cart', 'preview', 'order'].includes(frame.event.type)));
  }
  assertError(blocked[0], 'ALLERGEN_UNKNOWN');
  assertError(blocked[1], 'ALLERGEN_UNKNOWN');
  assertError(blocked[2], 'ALLERGEN_UNKNOWN');
  assert.equal((await cart(a)).total, 272);
  assert.equal(await orderCount(a), 0);
  bodyEvent(await submit(a, id, message('Clear my cart', { type: 'edit', args: { action: 'clear' } })), 'cart');
  assert.equal((await cart(a)).total, 0);
});

test('a ₹500 total limit allows the exact amount and rejects increases and externally inflated previews', async () => {
  const a = await account({ city: 'Pune', allergens: [], budget: 1000 }, restrictionListener.url);
  const id = await a.create();
  const snack = { restaurant_id: 'R023', dish_id: 'D0558', quantity: 1 };
  const ambiguous = await submit(a, id, message('Keep it under ₹500.'));
  bodyEvent(ambiguous, 'clarification');
  assert(!ambiguous.some(frame => frame.event.type === 'tool_started'));
  await submit(a, id, message('Do not spend more than 500.'));
  assert.equal(bodyEvent(await submit(a, id, message('Add one chikki', { type: 'add', args: snack })), 'cart').cart.total, 100);
  assert.equal(bodyEvent(await submit(a, id, message('Add four chikki', {
    type: 'add', args: { ...snack, quantity: 4 }
  })), 'cart').cart.total, 500);
  assertError(await submit(a, id, message('Add one more chikki', { type: 'add', args: snack })), 'BUDGET_EXCEEDED');
  const overSix = await submit(a, id, message('Make it six'));
  assert(overSix.some(frame => frame.event.type === 'assistant' && /500|exceed/i.test(frame.event.text)));
  assertError(await submit(a, id, message('Swap for four rasmalai', { type: 'edit', args: {
    action: 'replace', dish_id: snack.dish_id, replacement_dish_id: 'D0552', quantity: 4
  } })), 'BUDGET_EXCEEDED');
  assert.equal((await a.send('/api/cart/items/D0558', { quantity: 6 }, { method: 'PATCH' })).status, 200);
  assertError(await submit(a, id, message('Order this.')), 'BUDGET_EXCEEDED');
  assert.equal(bodyEvent(await submit(a, id, message('Add one D0558', { type: 'edit', args: {
    action: 'set_quantity', dish_id: snack.dish_id, quantity: 5
  } })), 'cart').cart.total, 500);
  const preview = bodyEvent(await submit(a, id, message('Order this.')), 'preview').preview;
  assert.equal(preview.cart.total, 500);
  assert.equal((await a.send('/api/cart/items/D0558', { quantity: 6 }, { method: 'PATCH' })).status, 200);
  assertError(await submit(a, id, reply(preview)), 'PREVIEW_STALE');
  const constraints = conversationHistory.parse(await (await a.send(`${base}/${id}`)).json()).constraints;
  assert.equal(constraints.total_limit, 500);
  assert.equal(await orderCount(a), 0);
});

test('eggetarian discovery and later mutations enforce catalogue diet metadata', async () => {
  const a = await account({ diet: 'nonveg', allergens: [] }, restrictionListener.url);
  const id = await a.create();
  const chicken = { ...dosa, dish_id: 'D2121' };
  const options = bodyEvent(await submit(a, id, message('Find an eggetarian dinner.')), 'suggestions').dishes;
  assert(options.length > 0);
  const shown = await db.dish.findMany({ where: { id: { in: options.map(dish => dish.id) } } });
  assert.equal(shown.length, options.length);
  assert(shown.every(dish => dish.veg_type === 'veg' || dish.veg_type === 'egg'));
  assert.equal((await db.dish.findUniqueOrThrow({ where: { id: chicken.dish_id } })).veg_type, 'nonveg');
  assertError(await submit(a, id, message('Add chicken', { type: 'add', args: chicken })), 'NOT_FOUND');
  assert.equal((await a.send('/api/cart/items', chicken)).status, 200);
  assertError(await submit(a, id, message('Order this.')), 'DIET_CONFLICT');
  assert.equal(await orderCount(a), 0);
});

test('₹1,999 and ₹2,001 exercise single and double consent with real catalogue prices and MCP HTTP', async () => {
  const cases = [
    { amount: 1999, restaurant_id: 'R061', first: ['D1504', 8] as const, second: ['D1509', 5] as const },
    { amount: 2001, restaurant_id: 'R001', first: ['D0001', 5] as const, second: ['D0004', 1] as const }
  ];
  await Promise.all(cases.map(async ({ amount, restaurant_id, first, second }) => {
    const a = await account();
    const id = await a.create();
    for (const [dish_id, quantity] of [first, second]) {
      bodyEvent(await submit(a, id, message('Add this dish', { type: 'add', args: { dish_id, restaurant_id, quantity } })), 'cart');
    }
    const preview = bodyEvent(await submit(a, id, message('Checkout')), 'preview').preview;
    assert.equal(preview.cart.total, amount);
    const firstCredential = (await db.genieConversation.findUniqueOrThrow({ where: { id } })).confirmation;
    assert(firstCredential);
    const approval = reply(preview);
    const approved = await submit(a, id, approval);
    if (amount > 2000) {
      const secondPrompt = bodyEvent(approved, 'high_value_approval').preview;
      assert.notEqual(secondPrompt.prompt_id, preview.prompt_id);
      assert.equal(secondPrompt.expires_at, preview.expires_at);
      const secondCredential = (await db.genieConversation.findUniqueOrThrow({ where: { id } })).confirmation;
      assert(secondCredential && secondCredential !== firstCredential);
      assert.deepEqual(await submit(a, id, approval), approved);
      assert.equal(await orderCount(a), 0);
      assert.equal(bodyEvent(await submit(a, id, reply(secondPrompt)), 'order').order.total, amount);
    } else assert.equal(bodyEvent(approved, 'order').order.total, amount);
    assert.equal(await orderCount(a), 1);
    assert.equal((await cart(a)).total, 0);
  }));
});

test('drain rejects new turns while a committed checkout finishes and settles its receipt', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  const isolatedApp = await startListener(scripted);
  let reached!: () => void;
  let release!: () => void;
  const committed = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  intercept = async (name, call) => {
    const response = await call();
    if (name === 'place_order') {
      await response.clone().arrayBuffer();
      reached();
      await held;
    }
    return response;
  };
  const approval = reply(preview);
  try {
    const response = await a.send(messages(id), approval, { agent: isolatedApp.url });
    const stream = collect(response);
    await Promise.race([committed, delay(5000).then(() => assert.fail('Checkout never committed.'))]);
    assert.equal(await orderCount(a), 1);
    const draining = isolatedApp.drain();
    const blocked = await a.send(messages(id), message('Another turn'), { agent: isolatedApp.url });
    assert.equal(blocked.status, 503);
    await blocked.arrayBuffer();
    release();
    await draining;
    assert.equal(bodyEvent(await stream, 'order').order.total, 272);
    const receipt = await recover(a, id, approval.message_id);
    assert.equal(bodyEvent(receipt.events, 'order').order.total, 272);
    assert.equal(await db.bearerToken.count({ where: { user_id: a.userId } }), 0);
  } finally { release(); await isolatedApp.close(); }
});

test('expired unresolved placement leaves other conversations usable without discarding owner recovery', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  const other = await a.create();
  let losePlacement = true;
  intercept = async (name, request) => {
    const response = await request();
    if (name === 'place_order' && losePlacement) {
      losePlacement = false;
      await response.arrayBuffer();
      throw new Error('Synthetic lost final response.');
    }
    return response;
  };
  assertError(await submit(a, id, reply(preview)), 'PLACEMENT_UNCERTAIN');
  assert.equal((await a.send(messages(other), message('Find dosa'))).status, 409);
  now += 301_000;
  bodyEvent(await submit(a, other, message('Find dosa')), 'suggestions');
  const recovery = message('Recover this checkout', { type: 'recover', preview_id: preview.preview_id });
  assert.equal(bodyEvent(await submit(a, id, recovery), 'order').order.total, 272);
  assert.equal(await orderCount(a), 1);
});

test('LIVE authenticated chat streams actual Gemini discovery and recovers the same safe receipt', { skip: !live }, async () => {
  const a = await account({ budget: 300 });
  const id = await a.create();
  const body = message('Find a spicy vegetarian Mysore Masala Dosa without peanuts under INR 300, within 30 minutes.');
  const started = performance.now();
  const frames = await submit(a, id, body);
  const duration = Math.round(performance.now() - started);
  assert(frames.some(frame => frame.event.type === 'tool_started' && frame.event.name === 'search_restaurants'));
  assert(frames.some(frame => frame.event.type === 'tool' && frame.event.name === 'search_restaurants' && frame.event.outcome === 'success'));
  const answer = bodyEvent(frames, 'assistant');
  assert(!/\bD\d{4}\b/.test(answer.text));
  assert(bodyEvent(frames, 'suggestions').dishes.some(dish => dish.id === 'D2114'));
  const receipt = await recover(a, id, body.message_id);
  assert.deepEqual(receipt.events, frames);
  const response = await a.send(`${base}/${id}`);
  const history = conversationHistory.parse(await response.json());
  assert.deepEqual(history.turns[0].events, frames);
  const serialized = JSON.stringify(history);
  const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY!.trim();
  assert(!serialized.includes(apiKey) && !serialized.includes(a.cookie) && !serialized.includes('confirmation_id') && !serialized.includes(address));
  assert.equal(await orderCount(a), 0);
  assert.equal((await cart(a)).total, 0);
  assert.equal(await db.bearerToken.count({ where: { user_id: a.userId } }), 0);
  console.info(JSON.stringify({
    model, synthetic_user: body.text, assistant: answer.text, duration_ms: duration,
    tools: frames.flatMap(frame => frame.event.type === 'tool' ? [frame.event.name] : []),
    usage: frames.flatMap(frame => frame.event.type === 'usage' ? [frame.event] : []),
    same_receipt: true, persisted_orders: 0, cart_total: 0
  }));
});

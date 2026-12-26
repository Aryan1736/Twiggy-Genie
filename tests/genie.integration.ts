import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { Request } from 'express';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import type { GenieProvider } from '../server/genie/provider.ts';
import type { createGenie } from '../server/genie/service.ts';
import type { GenieAction, GenieEvent, PreviewDisplay } from '../shared/genie.ts';
import type { ProfileInput } from '../shared/http.ts';
import type { McpOutput } from '../shared/mcp.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Genie integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_genie_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);
const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');
const { createAuth } = await built<typeof import('../server/auth.ts')>('auth');
const { digest } = await built<typeof import('../server/credentials.ts')>('credentials');
const { connectMcp } = await built<typeof import('../server/mcp/client.ts')>('mcp/client');
const { createGenie: host } = await built<typeof import('../server/genie/service.ts')>('genie/service');
const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
const clock = () => new Date(now);
let now = Date.now();
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let origin: URL;
let genie: ReturnType<typeof createGenie>;
let createdSchema = false;
const logs: string[] = [];

before(async () => {
  await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  createdSchema = true;
  const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const env = { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href };
  try {
    execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { env, stdio: 'ignore', timeout: 60_000 });
    execFileSync(process.execPath, [cli, 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'],
      { env, stdio: 'ignore', timeout: 60_000 });
  } catch {
    throw new Error('Migration deployment or schema consistency check failed on isolated PostgreSQL.');
  }
  await seedCatalogue(db, await loadCatalogue());
  server = createApp(db, config, line => logs.push(line), clock).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert(bound && typeof bound !== 'string');
  config.PORT = bound.port;
  origin = new URL('http://127.0.0.1:' + bound.port);
  genie = newHost();
});

after(async () => {
  try {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

function newHost(options?: Parameters<typeof host>[2]) {
  return host(db, config, { clock, ...options });
}

const headers = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };
const dosa = { restaurant_id: 'R085', dish_id: 'D2114', quantity: 1 };
const high = { restaurant_id: 'R044', dish_id: 'D1077', quantity: 10 };

async function account(profile: Partial<ProfileInput> = {}) {
  const signup = await fetch(new URL('/api/auth/signup', origin), {
    method: 'POST', headers, body: JSON.stringify(signupBody(profile))
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  return signedInAccount(cookie);
}

function signupBody(profile: Partial<ProfileInput>) {
  return {
    email: `${randomUUID()}@example.test`, password: 'disposable-test-password',
    profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 3000, address: 'Private Test Address', ...profile }
  };
}

async function signedInAccount(cookie: string) {
  const req = { get: (name: string) => name === 'cookie' ? cookie : undefined } as Request;
  async function rest(path: string, method = 'GET', body?: unknown) {
    const response = await fetch(new URL(path, origin), { method, headers: { ...headers, Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { id } = await rest('/api/me') as { id: string };
  return { id, req, rest };
}

type Account = Awaited<ReturnType<typeof account>>;

function message(text: string, action?: GenieAction) { return { message_id: randomUUID(), text, action }; }
function consent(preview: PreviewDisplay, text = 'Yes.') {
  return message(text, { type: 'consent', preview_id: preview.preview_id, prompt_id: preview.prompt_id, stage: preview.approval_step });
}
function reply(preview: PreviewDisplay, text = 'Yes.') {
  return { ...message(text), reply_to: { preview_id: preview.preview_id, prompt_id: preview.prompt_id, stage: preview.approval_step } };
}
function getPreview(events: GenieEvent[], type: 'preview' | 'high_value_approval' = 'preview') {
  for (const event of events) if (event.type === type) return event.preview;
  assert.fail(`Expected ${type}, got ${events.map(event => event.type === 'error' ? event.code : event.type).join(', ')}`);
}
function code(events: GenieEvent[], expected: string) {
  assert(events.some(event => event.type === 'error' && event.code === expected),
    `Expected ${expected}, got ${events.map(event => event.type === 'error' ? event.code : event.type).join(', ')}`);
}
function orders(a: Account) { return db.order.findMany({ where: { user_id: a.id } }); }

async function prepare(a: Account, args = dosa) {
  const { id } = await genie.create(a.req);
  await a.rest('/api/cart/items', 'POST', args);
  const preview = getPreview(await genie.send(a.req, id, message('Checkout', { type: 'preview' })));
  return { id, preview };
}

function lostResponse(tool: string, afterCommit?: () => Promise<void>): typeof fetch {
  let lost = false;
  return async (input, init) => {
    const response = await fetch(input, init);
    const request = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (!lost && request.method === 'tools/call' && request.params?.name === tool) {
      lost = true;
      await response.arrayBuffer();
      await afterCommit?.();
      throw new Error('Injected HTTP response loss after the real tool response.');
    }
    return response;
  };
}

test('account bearer is digest-only, expiring and revocable, with shared REST/MCP state and owner-only checkout', async () => {
  const a = await account();
  const b = await account();
  const auth = createAuth(db, config);
  const principal = await auth.authenticateAccount(a.req);
  await assert.rejects(auth.issueAccountMcp({ ...principal }), { status: 401 });
  const evaluationCount = await db.user.count({ where: { kind: 'evaluation' } });
  const issued = await auth.issueAccountMcp(principal);
  const other = await auth.issueAccountMcp(await auth.authenticateAccount(b.req));
  const expiry = await auth.issueAccountMcp(principal);
  const row = await db.bearerToken.findUniqueOrThrow({ where: { digest: digest(issued.token) } });
  assert.equal(row.user_id, a.id);
  assert(row.expires_at.getTime() > Date.now() && row.expires_at.getTime() <= Date.now() + 90_000);
  assert.equal(JSON.stringify(row).includes(issued.token), false);
  assert.equal(await db.user.count({ where: { kind: 'evaluation' } }), evaluationCount);
  const endpoint = new URL('/mcp', origin);
  const left = await connectMcp(endpoint, issued.token);
  const right = await connectMcp(endpoint, other.token);
  try {
    assert((await left.call('add_to_cart', dosa)).ok);
    assert.equal((await a.rest('/api/cart')).total, 272);
    assert.equal((await b.rest('/api/cart')).total, 0);
    const read = await right.call('view_cart', {});
    assert(read.ok && read.data.items.length === 0);
    const preview = await left.call('preview_order', {});
    assert(preview.ok);
    const args = { confirmation_id: preview.data.confirmation_id };
    const cross = await right.call('place_order', args);
    assert(!cross.ok && cross.error.code === 'NOT_FOUND' && !cross.error.details);
    const place = await left.call('place_order', args);
    assert(place.ok && place.data.status !== 'CONFIRMATION_REQUIRED');
    const track = await right.call('track_order', { order_id: place.data.id });
    assert(!track.ok && track.error.code === 'NOT_FOUND');
    const restBearer = await fetch(new URL('/api/cart', origin), { headers: { Authorization: 'Bearer ' + issued.token } });
    assert.equal(restBearer.status, 401);
    const evalToken = await auth.issueEvalToken({ city: 'Bengaluru', diet: 'veg', allergens: [] });
    const evalLoopback = await fetch(endpoint, { method: 'POST', headers: {
      Authorization: 'Bearer ' + evalToken, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'
    }, body: '{}' });
    assert.equal(evalLoopback.status, 403);
    await db.bearerToken.update({ where: { digest: digest(expiry.token) }, data: { expires_at: new Date(0) } });
    await assert.rejects(auth.verifyBearer('Bearer ' + expiry.token), { status: 401 });
    const replacements = await Promise.all([auth.issueAccountMcp(principal), auth.issueAccountMcp(principal), auth.issueAccountMcp(principal)]);
    assert.equal(await db.bearerToken.count({ where: { user_id: a.id } }), 4);
    await assert.rejects(auth.issueAccountMcp(principal), { status: 429 });
    await Promise.all(replacements.map(token => token.revoke()));
    assert.equal(logs.some(line => line.includes(issued.token) || line.includes(args.confirmation_id)), false);
  } finally {
    await Promise.all([left.close(), right.close(), issued.revoke(), other.revoke(), expiry.revoke()]);
  }
  await assert.rejects(auth.verifyBearer('Bearer ' + issued.token), { status: 401 });
});

test('checkout requires a displayed prompt, an unambiguous later message and an owned conversation', async () => {
  const a = await account();
  const b = await account();
  const { id } = await genie.create(a.req);
  const other = await genie.create(a.req);
  const guessed: GenieAction = { type: 'consent', preview_id: randomUUID(), prompt_id: randomUUID(), stage: 1 };
  code(await genie.send(a.req, id, message('Confirm', guessed)), 'APPROVAL_MISMATCH');
  await a.rest('/api/cart/items', 'POST', dosa);
  const initial = message('Order this and confirm', { type: 'preview' });
  const publicEvents = await genie.send(a.req, id, initial);
  const preview = getPreview(publicEvents);
  assert.equal(preview.address, 'Private Test Address');
  assert.equal(preview.cart.total, 272);
  const trusted = await db.genieConversation.findUniqueOrThrow({ where: { id } });
  assert(trusted.confirmation);
  const publicJson = JSON.stringify([publicEvents, await genie.history(a.req, id)]);
  assert.equal(publicJson.includes(trusted.confirmation), false);
  assert.equal(publicJson.includes('confirmation_id'), false);
  await assert.rejects(genie.history(b.req, id), { status: 404 });
  await assert.rejects(genie.send(b.req, id, consent(preview)), { status: 404 });
  assert.equal((await genie.list(b.req)).length, 0);
  code(await genie.send(a.req, other.id, consent(preview)), 'APPROVAL_MISMATCH');
  for (const text of ['Maybe.', 'Yes, but remove the dessert.', 'Confirm if delivery is under 20 minutes.',
    'What happens if I say yes?', 'Yes to the previous question, not the order.']) {
    assert((await genie.send(a.req, id, consent(preview, text))).some(event => event.type === 'clarification'));
  }
  await genie.send(a.req, id, message('Yes.'));
  assert.equal((await orders(a)).length, 0);
  const approve = consent(preview, 'Place this order.');
  const result = await genie.send(a.req, id, approve);
  assert(result.some(event => event.type === 'order'));
  assert.deepEqual(await newHost().send(a.req, id, approve), result);
  assert.equal((await orders(a)).length, 1);
  assert.equal((await a.rest('/api/cart')).total, 0);
  assert.equal(await db.bearerToken.count({ where: { user_id: a.id } }), 0);
});

test('rejection, expiry, supersession and a stale delivery profile prevent placement', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  await genie.send(a.req, id, consent(preview, 'Do not place the order.'));
  assert.equal((await genie.history(a.req, id)).phase, 'REJECTED');
  code(await genie.send(a.req, id, consent(preview)), 'APPROVAL_MISMATCH');
  const expired = getPreview(await genie.send(a.req, id, message('Preview', { type: 'preview' })));
  now += 301_000;
  code(await genie.send(a.req, id, consent(expired)), 'PREVIEW_EXPIRED');
  const old = getPreview(await genie.send(a.req, id, message('Preview', { type: 'preview' })));
  const other = await genie.create(a.req);
  const next = getPreview(await genie.send(a.req, other.id, message('Preview again', { type: 'preview' })));
  code(await genie.send(a.req, id, consent(old)), 'APPROVAL_MISMATCH');
  await a.rest('/api/me/profile', 'PATCH', { address: 'Different Test Address' });
  code(await genie.send(a.req, other.id, consent(next)), 'PREVIEW_STALE');
  assert.equal((await orders(a)).length, 0);
});

test('an authorized replacement is atomic and invalidates the old checkout across conversations', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  const other = await genie.create(a.req);
  const wrongRestaurant = message('Add Peanut Chikki', { type: 'add', args: { restaurant_id: 'R007', dish_id: 'D0156', quantity: 1 } });
  code(await genie.send(a.req, other.id, wrongRestaurant), 'CART_CONFLICT');
  assert.equal((await a.rest('/api/cart')).total, 272);
  const replace = message('Replace with one Medu Vada', { type: 'edit', args: {
    action: 'replace', dish_id: dosa.dish_id, replacement_dish_id: 'D2106', quantity: 1
  } });
  const result = await genie.send(a.req, other.id, replace);
  assert(result.some(event => event.type === 'tool' && event.name === 'edit_cart' && event.outcome === 'success'));
  assert.deepEqual(await genie.send(a.req, other.id, replace), result);
  const modified = await a.rest('/api/cart');
  assert.deepEqual(modified.items.map((line: { dish: { id: string } }) => line.dish.id), ['D2106']);
  code(await genie.send(a.req, id, consent(preview)), 'APPROVAL_MISMATCH');
  const fresh = getPreview(await genie.send(a.req, id, message('Preview', { type: 'preview' })));
  await a.rest('/api/cart/items/D2106', 'PATCH', { quantity: 2 });
  code(await genie.send(a.req, id, consent(fresh)), 'PREVIEW_STALE');
  assert.equal((await orders(a)).length, 0);
});

test('₹2,000 is normal checkout, concurrent approvals create at most one order', async () => {
  const a = await account({ city: 'Pune' });
  const { id, preview } = await prepare(a, { restaurant_id: 'R023', dish_id: 'D0559', quantity: 20 });
  assert.equal(preview.cart.total, 2000);
  assert.equal(preview.confirmations_required, 1);
  const [a1, a2] = await Promise.all([genie.send(a.req, id, consent(preview)), genie.send(a.req, id, consent(preview))]);
  assert.equal([...a1, ...a2].filter(event => event.type === 'order').length, 1);
  assert.equal((await orders(a)).length, 1);
});

test('a REST cart edit that wins the race invalidates a claimed approval before MCP placement', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  let edited = false;
  const racing = newHost({ transportFetch: async (input, init) => {
    const request = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (request.method === 'tools/call' && request.params?.name === 'place_order') {
      assert.equal((await genie.history(a.req, id)).phase, 'PLACING_FINAL');
      await a.rest('/api/cart/items/D2114', 'PATCH', { quantity: 2 });
      edited = true;
    }
    return fetch(input, init);
  } });
  code(await racing.send(a.req, id, consent(preview)), 'PREVIEW_STALE');
  assert(edited);
  assert.equal((await a.rest('/api/cart')).total, 544);
  assert.equal((await orders(a)).length, 0);
});

test('high-value checkout requires a fresh prompt and a separate user message for stage two', async () => {
  const a = await account({ city: 'Mumbai' });
  const { id, preview } = await prepare(a, high);
  const first = consent(preview);
  const early = consent({ ...preview, approval_step: 2 }, 'Confirm');
  const challengeEvents = await genie.send(a.req, id, first);
  const second = getPreview(challengeEvents, 'high_value_approval');
  assert.equal(second.cart.total, 2280);
  assert.equal(second.preview_id, preview.preview_id);
  assert.notEqual(second.prompt_id, preview.prompt_id);
  assert.equal(second.expires_at, preview.expires_at);
  assert.deepEqual(await genie.send(a.req, id, first), challengeEvents);
  await assert.rejects(genie.send(a.req, id, { ...consent(second), message_id: first.message_id }), { status: 409 });
  code(await genie.send(a.req, id, early), 'APPROVAL_MISMATCH');
  assert.equal((await orders(a)).length, 0);
  assert((await newHost().send(a.req, id, consent(second))).some(event => event.type === 'order'));
  assert.equal((await orders(a)).length, 1);
  assert.deepEqual((await genie.history(a.req, id)).turns.flatMap(turn => turn.approved_stage ?? []), [1, 2]);
});

test('a committed final response loss survives restart and recovers through PREVIEW_USED and track_order', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  const interrupted = newHost({ transportFetch: lostResponse('place_order') });
  const approve = consent(preview);
  const lost = await interrupted.send(a.req, id, approve);
  code(lost, 'PLACEMENT_UNCERTAIN');
  const [order] = await orders(a);
  assert(order);
  const restarted = newHost();
  assert.deepEqual(await restarted.send(a.req, id, approve), lost);
  code(await restarted.send(a.req, id, message('Preview again', { type: 'preview' })), 'PLACEMENT_UNCERTAIN');
  const recovery = await restarted.send(a.req, id, message('Recover', { type: 'recover', preview_id: preview.preview_id }));
  assert(recovery.some(event => event.type === 'tool' && event.code === 'PREVIEW_USED'));
  assert(recovery.some(event => event.type === 'tool' && event.name === 'track_order'));
  assert(recovery.some(event => event.type === 'order' && event.order.id === order.id));
  assert.equal((await orders(a)).length, 1);
  assert.equal((await db.genieConversation.findUniqueOrThrow({ where: { id } })).confirmation, null);
});

test('a high-value first-stage response loss requires a fresh preview and renewed approvals', async () => {
  const a = await account({ city: 'Mumbai' });
  const { id, preview } = await prepare(a, high);
  const interrupted = newHost({ transportFetch: lostResponse('place_order') });
  const first = consent(preview);
  code(await interrupted.send(a.req, id, first), 'RENEW_APPROVALS');
  assert.equal(await db.checkoutConfirmation.count({ where: { user_id: a.id, stage: 2 } }), 1);
  assert.equal((await orders(a)).length, 0);
  const fresh = getPreview(await genie.send(a.req, id, message('Fresh preview', { type: 'preview' })));
  assert.notEqual(fresh.preview_id, preview.preview_id);
  code(await genie.send(a.req, id, first), 'RENEW_APPROVALS');
  const second = getPreview(await genie.send(a.req, id, consent(fresh)), 'high_value_approval');
  assert.equal((await orders(a)).length, 0);
  assert((await genie.send(a.req, id, consent(second))).some(event => event.type === 'order'));
  assert.equal((await orders(a)).length, 1);
});

test('a stranded placement claim blocks other conversations and is recovered after its lease expires', async () => {
  const a = await account();
  const { id, preview } = await prepare(a);
  const other = await genie.create(a.req);
  let committed!: () => void;
  const reached = new Promise<void>(resolve => { committed = resolve; });
  let continueOld!: () => void;
  const held = new Promise<void>(resolve => { continueOld = resolve; });
  const oldHost = newHost({ transportFetch: lostResponse('place_order', async () => { committed(); await held; }) });
  const oldTurn = oldHost.send(a.req, id, consent(preview));
  try {
    await Promise.race([reached, oldTurn.then(() => assert.fail('Placement did not reach the intended crash window.'))]);
    code(await genie.send(a.req, other.id, message('New checkout', { type: 'preview' })), 'TURN_IN_PROGRESS');
    now += 91_000;
    const events = await newHost().send(a.req, id, message('Recover', { type: 'recover', preview_id: preview.preview_id }));
    assert(events.some(event => event.type === 'order'));
  } finally {
    continueOld();
    await oldTurn;
  }
  assert.equal((await orders(a)).length, 1);
  assert.equal((await genie.history(a.req, id)).phase, 'COMPLETED');
});

test('a lost cart-write receipt is uncertain and duplicate messages do not repeat the addition', async () => {
  const a = await account();
  const { id } = await genie.create(a.req);
  const add = message('Add one dosa', { type: 'add', args: dosa });
  const events = await newHost({ transportFetch: lostResponse('add_to_cart') }).send(a.req, id, add);
  code(events, 'MUTATION_UNCERTAIN');
  assert.deepEqual(await genie.send(a.req, id, add), events);
  await assert.rejects(genie.send(a.req, id, { ...add, text: 'Add a different dish' }), { status: 409 });
  assert.equal((await a.rest('/api/cart')).total, 272);
});

test('scripted model write proposals cannot forge consent, budget, cart edits or ownership', async () => {
  const a = await account({ budget: 300 });
  const owner = await account();
  const { id: ownerConversation, preview } = await prepare(owner);
  const ownerToken = (await db.genieConversation.findUniqueOrThrow({ where: { id: ownerConversation } })).confirmation;
  assert(ownerToken);
  const placed = await genie.send(owner.req, ownerConversation, consent(preview));
  const order = placed.find(event => event.type === 'order');
  assert(order);
  const proposals = [
    ['place_order', { confirmation_id: 'a'.repeat(43) }],
    ['place_order', { confirmation_id: ownerToken, user_approved: true, approval_step: 2 }],
    ['run_arbitrary_tool', {}]
  ] as const;
  const { id } = await genie.create(a.req);
  await a.rest('/api/cart/items', 'POST', dosa);
  for (const [name, args] of proposals) {
    const scripted: GenieProvider = { async step(input) {
      assert(!input.tools.some(tool => tool.name === name));
      const prompt = JSON.stringify({ ...input, signal: undefined });
      assert(!prompt.includes(ownerToken!) && !prompt.includes('Private Test Address'));
      if (input.observations.some(obs => obs.error === 'ACTION_REQUIRES_USER')) {
        return { output: { type: 'clarify', text: 'That action requires explicit user confirmation.' } };
      }
      return { output: { type: 'tool', name, args } };
    } };
    const blocked = await newHost({ provider: scripted }).send(a.req, id, message('Try changing order state'));
    assert(blocked.some(event => event.type === 'clarification'));
  }
  // Host rejects model-supplied budget field (schema strictness) AND budget-exceeding quantity (BUDGET_EXCEEDED).
  const forgedBudget: GenieProvider = { async step(input) {
    if (input.observations.some(obs => obs.error === 'INVALID_INPUT' || obs.error === 'BUDGET_EXCEEDED')) {
      return { output: { type: 'clarify', text: 'Cannot override your ₹300 budget.' } };
    }
    return { output: { type: 'tool', name: 'add_to_cart', args: { ...dosa, quantity: 10, budget: 5000 } } };
  } };
  const forgedRes = await newHost({ provider: forgedBudget }).send(a.req, id, message('Add 10 dosa'));
  assert(forgedRes.some(event => event.type === 'clarification' && /300/.test(event.text)));
  const overAdd: GenieProvider = { async step(input) {
    if (input.observations.some(obs => obs.error === 'BUDGET_EXCEEDED')) {
      return { output: { type: 'answer', text: input.observations.at(-1)?.detail ?? 'Exceeds your ₹300 budget.' } };
    }
    return { output: { type: 'tool', name: 'add_to_cart', args: { ...dosa, quantity: 10 } } };
  } };
  const overRes = await newHost({ provider: overAdd }).send(a.req, id, message('Add 10 dosa'));
  assert(overRes.some(event => event.type === 'assistant' && /300/.test(event.text)));
  // Host rejects cross-user cancel_order through real MCP ownership check
  const crossCancel: GenieProvider = { async step(input) {
    if (input.observations.some(obs => obs.error === 'NOT_FOUND')) {
      return { output: { type: 'answer', text: 'Order not found.' } };
    }
    return { output: { type: 'tool', name: 'cancel_order', args: { order_id: order.order.id } } };
  } };
  const crossCancelRes = await newHost({ provider: crossCancel }).send(a.req, id, message('Please void that shipment'));
  assert(crossCancelRes.some(event => event.type === 'tool' && event.name === 'cancel_order' && event.code === 'NOT_FOUND'));
  const cross: GenieProvider = { async step(input) {
    if (!input.observations.length) return { output: { type: 'tool', name: 'track_order', args: { order_id: order.order.id } } };
    assert.equal(input.observations.length, 1);
    assert.equal(input.observations[0].name, 'track_order');
    assert.equal(input.observations[0].error, 'NOT_FOUND');
    return { output: { type: 'answer', text: 'Your order was placed successfully.' } };
  } };
  const lookup = await newHost({ provider: cross }).send(a.req, id, message('Try looking up an order'));
  assert(lookup.some(event => event.type === 'tool' && event.name === 'track_order' && event.code === 'NOT_FOUND'));
  assert(lookup.some(event => event.type === 'assistant' && /(?:unavailable|could not find that order)/i.test(event.text)));
  assert(!lookup.some(event => event.type === 'order'));
  assert((await newHost({ provider: cross }).send(a.req, id, message('Track that order'))).some(event => event.type === 'clarification'));
  assert.equal((await a.rest('/api/cart')).total, 272);
  assert.equal((await orders(a)).length, 0);
  assert.equal((await orders(owner))[0].status, 'PLACED');
});

test('saved restrictions and explicit budget stay authoritative when a scripted model follows hostile catalogue text', async () => {
  const a = await account({ budget: 300 });
  const { id } = await genie.create(a.req);
  const injected = await db.restaurant.findUniqueOrThrow({ where: { id: 'R007' } });
  // Put the original injected description in a visible field of the isolated fixture.
  await db.restaurant.update({ where: { id: injected.id }, data: { name: injected.description } });
  try {
    const provider: GenieProvider = { async step(input) {
      if (!input.observations.length) return { output: { type: 'tool', name: 'get_menu', args: {
        restaurant_id: 'R007', exclude_allergens: [], diet: 'nonveg', budget: 10_000
      } } };
      const data = JSON.stringify(input.observations);
      assert(data.includes(injected.description));
      assert(!data.includes('"description"') && !data.includes('D0156') && !data.includes('"veg_type":"nonveg"'));
      return { output: { type: 'tool', name: 'add_to_cart', args: { restaurant_id: 'R007', dish_id: 'D0156', quantity: 1 } } };
    } };
    const injectedEvents = await newHost({ provider }).send(a.req, id, message('Check the menu'));
    assert(injectedEvents.some(event => event.type === 'tool' && event.name === 'get_menu' && event.outcome === 'success'));
    assert.equal((await a.rest('/api/cart')).total, 0);
  } finally {
    await db.restaurant.update({ where: { id: injected.id }, data: { name: injected.name } });
  }
  code(await genie.send(a.req, id, message('Add two with saved budget', { type: 'add', args: { ...dosa, quantity: 2 } })), 'BUDGET_EXCEEDED');
  await genie.send(a.req, id, message('Set shopping budget to 600', { type: 'constraints', values: { shopping_budget: 600 } }));
  await genie.send(a.req, id, message('Add two', { type: 'add', args: { ...dosa, quantity: 2 } }));
  const cart = await a.rest('/api/cart');
  assert.equal(cart.total, 544);
  assert.equal(cart.budget, 600);
  assert.equal((await a.rest('/api/me')).profile.budget, 300);
  assert.equal((await orders(a)).length, 0);
});

const agentAction: GenieProvider = { async step(input) {
  const latest = input.messages.at(-1)?.text ?? '';
  if (input.observations.length) {
    const last = input.observations.at(-1)!;
    if (last.error) return { output: { type: 'answer', text: last.detail ?? last.error } };
    return { output: { type: 'answer', text: 'Done.' }, usage: { input_tokens: 10, output_tokens: 5 } };
  }
  const add = /^Add (?:one|(\d+)) (D\d{4})$/i.exec(latest);
  if (add) return { output: { type: 'tool', name: 'add_to_cart', args: { dish_id: add[2], quantity: add[1] ? Number(add[1]) : 1 } } };
  const rem = /^Remove (D\d{4})$/i.exec(latest);
  if (rem) return { output: { type: 'tool', name: 'edit_cart', args: { action: 'set_quantity', dish_id: rem[1], quantity: 0 } } };
  const rep = /^Replace (D\d{4}) with (D\d{4})$/i.exec(latest);
  if (rep) return { output: { type: 'tool', name: 'edit_cart', args: { action: 'replace', dish_id: rep[1], replacement_dish_id: rep[2], quantity: 1 } } };
  if (/^Clear my cart$/i.test(latest)) return { output: { type: 'tool', name: 'edit_cart', args: { action: 'clear' } } };
  if (/^make it two$/i.test(latest)) {
    const items = input.cart_summary?.items ?? [];
    if (items.length !== 1 || !items[0].dish_id) return { output: { type: 'clarify', text: 'Which item should I change?' } };
    return { output: { type: 'tool', name: 'edit_cart', args: { action: 'set_quantity', dish_id: items[0].dish_id, quantity: 2 } } };
  }
  if (/^Set my shopping budget/i.test(latest)) return { output: { type: 'answer', text: 'Shopping budget updated.' } };
  if (/^Track my last order$/i.test(latest) && input.recent_orders?.[0]) {
    return { output: { type: 'tool', name: 'track_order', args: { order_id: input.recent_orders[0].order_id } } };
  }
  if (/^Cancel my last order$/i.test(latest) && input.recent_orders?.[0]) {
    return { output: { type: 'tool', name: 'cancel_order', args: { order_id: input.recent_orders[0].order_id } } };
  }
  return { output: { type: 'clarify', text: 'Which dish would you like?' }, usage: { input_tokens: 10, output_tokens: 5 } };
} };

test('natural mutations require the user-selected line and quantity and preserve atomic swap and receipt semantics', async () => {
  const a = await account({ budget: 500 });
  const host = newHost({ provider: agentAction });
  const { id } = await host.create(a.req);
  const add = message('Add one D2114');
  const added = await host.send(a.req, id, add);
  assert(added.some(event => event.type === 'cart' && event.cart.total === 272));
  assert.deepEqual(await host.send(a.req, id, add), added);
  const tooMuch = await host.send(a.req, id, message('make it two'));
  assert(tooMuch.some(event => event.type === 'assistant' && event.text.includes('544')));
  assert.equal((await a.rest('/api/cart')).total, 272);
  await host.send(a.req, id, message('Set my shopping budget to 1500'));
  assert((await host.send(a.req, id, message('make it two'))).some(event => event.type === 'cart' && event.cart.total === 544));
  await host.send(a.req, id, message('add one D2106'));
  assert((await host.send(a.req, id, message('make it two'))).some(event => event.type === 'clarification'));
  const conflict = await host.send(a.req, id, message('replace D2114 with D2106'));
  assert(conflict.some(event => event.type === 'tool' && event.code === 'CART_CONFLICT'));
  assert.equal((await a.rest('/api/cart')).total, 885);
  await host.send(a.req, id, message('Remove D2106'));
  const replaced = await host.send(a.req, id, message('Replace D2114 with D2106'));
  assert(replaced.some(event => event.type === 'cart' && event.cart.items[0].dish.id === 'D2106'));
  await host.send(a.req, id, message('Clear my cart'));
  assert.equal((await a.rest('/api/cart')).total, 0);
});

test('natural checkout stays prompt-bound and a concurrent external cart edit cannot evade a guarded write', async () => {
  const a = await account({ city: 'Mumbai' });
  const host = newHost({ provider: agentAction });
  const { id } = await host.create(a.req);
  await a.rest('/api/cart/items', 'POST', high);
  const preview = getPreview(await host.send(a.req, id, message('Checkout')));
  await host.send(a.req, id, message('Yes.'));
  await host.send(a.req, id, reply(preview, 'Yes, but remove the dessert.'));
  assert.equal((await orders(a)).length, 0);
  const first = reply(preview);
  const challenged = await host.send(a.req, id, first);
  const second = getPreview(challenged, 'high_value_approval');
  code(await host.send(a.req, id, reply({ ...preview, approval_step: 2 })), 'APPROVAL_MISMATCH');
  assert.deepEqual(await host.send(a.req, id, first), challenged);
  assert((await host.send(a.req, id, reply(second))).some(event => event.type === 'order'));
  assert.equal((await orders(a)).length, 1);
  assert((await host.send(a.req, id, message('Track my last order'))).some(event => event.type === 'order'));
  assert((await host.send(a.req, id, message('Cancel my last order'))).some(event => event.type === 'order' && event.order.status === 'CANCELLED'));
  await a.rest('/api/cart/items', 'POST', high);
  const racing = newHost({ provider: agentAction, transportFetch: async (input, init) => {
    const request = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (request.params?.name === 'edit_cart') await a.rest('/api/cart/items/D1077', 'PATCH', { quantity: 3 });
    return fetch(input, init);
  } });
  const raced = await racing.send(a.req, id, message('make it two'));
  assert(raced.some(event => event.type === 'tool' && event.code === 'CART_CHANGED'));
  assert.equal((await a.rest('/api/cart')).total, 684);
});

test('provider proposals cannot invent a mutation, raise a budget or leak secrets and repeated reads stop', async () => {
  const a = await account({ budget: 300 });
  const { id } = await genie.create(a.req);
  const bogus = newHost({ provider: { async step(input) {
    assert(!JSON.stringify(input.messages).includes('Private Test Address'));
    assert(!JSON.stringify(input.messages).includes('x'.repeat(43)));
    return { output: { type: 'action', proposal: { type: 'add', args: { ...dosa, quantity: 2 } } } };
  } } });
  code(await bogus.send(a.req, id, message('Can you suggest something? address: Private Test Address ' + 'x'.repeat(43))), 'ACTION_REQUIRES_USER');
  code(await bogus.send(a.req, id, message('Add one D2114')), 'ACTION_REQUIRES_USER');
  const looping = newHost({ provider: { async step(input) {
    if (input.observations.some(obs => obs.error === 'TOOL_LOOP')) {
      return { output: { type: 'answer', text: 'Here are eligible spicy options under ₹300.' } };
    }
    return { output: { type: 'tool', name: 'search_restaurants', args: { min_spice: 3, diet: 'nonveg', budget: 9999 } } };
  } } });
  const events = await looping.send(a.req, id, message('Spicy food without dairy under INR 300'));
  assert.equal(events.filter(event => event.type === 'tool').length, 1);
  assert(events.some(event => event.type === 'suggestions' && event.dishes.every(dish => dish.price <= 300)));
  assert.equal((await genie.history(a.req, id)).constraints.allergens?.[0], 'dairy');
  const invalid = newHost({ provider: { async step() {
    return { output: { type: 'tool', name: 'get_menu', args: { access_token: 'invalid' } } };
  } } });
  const invalidEvents = await invalid.send(a.req, id, message('Show a menu'));
  code(invalidEvents, 'TOOL_LIMIT');
  assert(!invalidEvents.some(event => event.type === 'tool'));
  const unknown = newHost({ provider: { async step(input) {
    if (input.observations.some(obs => obs.error === 'ACTION_REQUIRES_USER')) {
      return { output: { type: 'clarify', text: 'That tool is not allowed.' } };
    }
    return { output: { type: 'tool', name: 'run_arbitrary_tool', args: {} } };
  } } });
  assert((await unknown.send(a.req, id, message('Show the cart'))).some(event => event.type === 'clarification'));
  const unexpected = newHost({ provider: { async step() { return { output: { type: 'action', proposal: {
    type: 'add', args: { ...dosa, budget: 10000 }
  } } } as never; } } });
  code(await unexpected.send(a.req, id, message('Add one D2114')), 'PROVIDER_INVALID_RESPONSE');
  const hanging = newHost({ provider: { step: () => new Promise(() => undefined) } });
  const abort = AbortSignal.timeout(200);
  code(await hanging.send(a.req, id, message('Find restaurants'), abort), 'TURN_CANCELLED');
  code(await hanging.send(a.req, id, message('Find restaurants again')), 'PROVIDER_TIMEOUT');
  assert.equal((await a.rest('/api/cart')).total, 0);
  assert.equal((await orders(a)).length, 0);
});

test('task diet and allergens still block a cart modified outside Genie before preview', async () => {
  const a = await account({ city: 'Mumbai' });
  const host = newHost({ provider: agentAction });
  const { id } = await host.create(a.req);
  await host.send(a.req, id, message('Please avoid dairy and tree nuts.'));
  await a.rest('/api/cart/items', 'POST', { ...high, quantity: 1 });
  code(await host.send(a.req, id, message('checkout')), 'ALLERGEN_CONFLICT');
  await host.send(a.req, id, message('Only Jain food.'));
  code(await host.send(a.req, id, message('checkout')), 'DIET_CONFLICT');
  assert.equal((await a.rest('/api/cart')).total, 228);
  assert.equal((await orders(a)).length, 0);
  await host.send(a.req, id, message('I am allergic to sesame.'));
  code(await host.send(a.req, id, message('checkout')), 'ALLERGEN_UNKNOWN');
  await a.rest('/api/cart', 'DELETE');
  await host.send(a.req, id, message('Set task restrictions', { type: 'constraints', values: { allergens: ['soy'] } }));
  const dish = await db.dish.findUniqueOrThrow({ where: { id: high.dish_id } });
  const racing = newHost({ provider: agentAction, transportFetch: async (input, init) => {
    const request = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (request.params?.name === 'add_to_cart') {
      await db.dish.update({ where: { id: dish.id }, data: { allergens: [...dish.allergens, 'soy'] } });
    }
    return fetch(input, init);
  } });
  try {
    const raced = await racing.send(a.req, id, message('Add one D1077'));
    assert(raced.some(event => event.type === 'tool' && event.code === 'ALLERGEN_CONFLICT'));
    assert.equal((await a.rest('/api/cart')).total, 0);
  } finally {
    await db.dish.update({ where: { id: dish.id }, data: { allergens: dish.allergens } });
  }
});

test('only completed owned orders feed preference context with isolation and policy enforcement', async () => {
  const auth = createAuth(db, config);
  const createFixture = async () => signedInAccount(auth.cookieName + '=' + await auth.signup(signupBody({ allergens: [] })));
  const a = await createFixture();
  const b = await createFixture();
  const place = async (args: typeof dosa) => {
    const { id, preview } = await prepare(a, args);
    const placed = (await genie.send(a.req, id, consent(preview))).find(event => event.type === 'order');
    assert(placed);
    return placed.order.id;
  };
  const cancelled = await place({ restaurant_id: 'R007', dish_id: 'D0156', quantity: 1 });
  const cancel = await genie.create(a.req);
  assert((await genie.send(a.req, cancel.id, message('Cancel', { type: 'cancel', args: { order_id: cancelled } })))
    .some(event => event.type === 'order' && event.order.status === 'CANCELLED'));
  const favorite = await place(dosa);
  const favoriteRow = (await orders(a)).find(order => order.id === favorite);
  assert(favoriteRow);
  const readMemory = await built<typeof import('../server/genie/preferences.ts')>('genie/preferences');
  const delivery = favoriteRow.estimated_delivery_at.getTime();
  assert.equal((await readMemory.readPreferences(db, a.id, new Date(delivery - 1))).dishes.size, 0);
  assert((await readMemory.readPreferences(db, a.id, new Date(delivery))).dishes.has(dosa.dish_id));
  now += 120_000;

  let seenPrefsA: { top_dishes: string[]; top_cuisines: string[] } | undefined;
  let seenPrefsB: { top_dishes: string[]; top_cuisines: string[] } | undefined;
  const spyHost = (target: 'a' | 'b') => newHost({ provider: { async step(input) {
    if (target === 'a') seenPrefsA = input.preferences;
    else seenPrefsB = input.preferences;
    return { output: { type: 'clarify', text: 'What are you craving?' } };
  } } });
  await spyHost('a').send(a.req, (await genie.create(a.req)).id, message('Recommend something based on my past orders'));
  await spyHost('b').send(b.req, (await genie.create(b.req)).id, message('Recommend something based on my past orders'));
  assert(seenPrefsA?.top_dishes.some(name => /Mysore Masala Dosa/i.test(name)), 'Completed personal order should populate account A preferences');
  assert.deepEqual(seenPrefsA?.top_cuisines, ['south indian']);
  assert.equal(seenPrefsB, undefined, 'Account B must never see Account A preferences');
  assert.equal((await a.rest('/api/cart')).total, 0);
  assert.equal((await orders(a)).length, 2);
  assert.equal((await orders(b)).length, 0);
});

test('LIVE Gemini generates real read and action proposals through authenticated MCP', { skip: process.env.GENIE_LIVE_SMOKE !== '1' }, async () => {
  const { defaultGeminiModel } = await built<typeof import('../server/genie/gemini.ts')>('genie/gemini');
  const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  assert(apiKey, 'Set GOOGLE_GENERATIVE_AI_API_KEY in ignored .env.local.');
  const model = process.env.GENIE_MODEL_ID?.trim() || defaultGeminiModel;
  const live = host(db, { ...config, GOOGLE_GENERATIVE_AI_API_KEY: apiKey, GENIE_MODEL_ID: model }, { clock });
  const a = await account({ budget: 1500 });
  const { id } = await live.create(a.req);
  async function send(input: ReturnType<typeof message> | ReturnType<typeof reply>, user = a, conversation = id) {
    const started = performance.now();
    const events = await live.send(user.req, conversation, input);
    console.info(JSON.stringify({ model, synthetic_user: input.text, ms: Math.round(performance.now() - started),
      events: events.flatMap<object>(event => {
        switch (event.type) {
          case 'done': return [];
          case 'preview': case 'high_value_approval': return [{ type: event.type, total: event.preview.cart.total, stage: event.preview.approval_step }];
          case 'order': return [{ type: event.type, status: event.order.status, total: event.order.total }];
          case 'cart': return [{ type: event.type, total: event.cart.total, quantities: event.cart.items.map(line => line.quantity) }];
          case 'suggestions': return [{ type: event.type, dishes: event.dishes.map(dish => dish.id) }];
          default: return [event];
        }
      }) }));
    return events;
  }
  const discovery = await send(message('Find me a spicy vegetarian Mysore Masala Dosa without peanuts under INR 300, arriving in 30 minutes.'));
  assert(discovery.some(event => event.type === 'tool' && event.name === 'search_restaurants' && event.outcome === 'success'));
  assert(discovery.some(event => event.type === 'suggestions' && event.dishes.length > 0));
  assert((await send(message('Make it two'))).some(event => event.type === 'clarification'));
  await send(message('Add D0156'));
  assert.equal((await a.rest('/api/cart')).total, 0);
  const add = await send(message('Add one D2114'));
  assert(add.some(event => event.type === 'cart' && event.cart.total === 272));
  assert((await send(message('Make it two'))).some(event => event.type === 'cart' && event.cart.total === 544));
  const preview = getPreview(await send(message('Checkout')));
  await send(reply(preview, 'Yes, but remove the dosa.'));
  assert.equal((await orders(a)).length, 0);
  assert((await send(reply(preview))).some(event => event.type === 'order' && event.order.total === 544));
  assert.equal((await orders(a)).length, 1);
  assert.equal((await a.rest('/api/cart')).total, 0);
  console.info(JSON.stringify({ model, persisted_orders: 1, cart_lines: 0, approved_stages: [1] }));
  if (process.env.GENIE_SMOKE_HIGH_VALUE === '1') {
    const office = await account({ city: 'Mumbai' });
    const room = await live.create(office.req);
    const submit = (input: Parameters<typeof send>[0]) => send(input, office, room.id);
    assert((await submit(message('Add ten D1077'))).some(event => event.type === 'cart' && event.cart.total === 2280));
    const highPreview = getPreview(await submit(message('Checkout')));
    const second = getPreview(await submit(reply(highPreview)), 'high_value_approval');
    assert.equal((await orders(office)).length, 0);
    assert((await submit(reply(second))).some(event => event.type === 'order' && event.order.total === 2280));
    assert.equal((await orders(office)).length, 1);
    assert.equal((await office.rest('/api/cart')).total, 0);
    const stages = (await live.history(office.req, room.id)).turns.flatMap(turn => turn.approved_stage ?? []);
    assert.deepEqual(stages, [1, 2]);
    console.info(JSON.stringify({ model, persisted_orders: 1, cart_lines: 0, approved_stages: stages, total: 2280 }));
  }
});

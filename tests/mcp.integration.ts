import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import { dishes, restaurants } from '../scripts/load.ts';
import { withUserWrite } from '../server/commerce/user-transaction.ts';
import { readConfig } from '../server/config.ts';
import { createCredential, digest } from '../server/credentials.ts';
import type { connectMcp } from '../server/mcp/client.ts';
import { catalogueCity, type ProfileInput } from '../shared/http.ts';
import type { McpInput, McpToolName } from '../shared/mcp.ts';
import { testDatabaseTarget } from './test-database.ts';

const target = testDatabaseTarget(process.env);
const schema = 'twiggy_mcp_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);
const builtDb = new URL('../dist/server/db.js', import.meta.url);
const { createDb } = await import(builtDb.href) as typeof import('../server/db.ts');
const db = createDb(target.href);
const appOrigin = 'http://localhost:3000';
const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'test', APP_ORIGIN: appOrigin });
const profile: ProfileInput = { city: 'Bengaluru', diet: 'veg', allergens: ['peanuts'], budget: 500 };
const mcpHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const expectedTools = [
  'search_restaurants', 'get_menu', 'add_to_cart', 'view_cart',
  'preview_order', 'place_order', 'track_order', 'cancel_order'
];
type McpClient = Awaited<ReturnType<typeof connectMcp>>;
const clients: McpClient[] = [];
const logs: string[] = [];
let server: ReturnType<ReturnType<typeof import('../server/app.ts').createApp>['listen']>;
let endpoint: URL;
let connect: typeof connectMcp;
let createdSchema = false;
let now = Date.now();

before(async () => {
  const builtApp = new URL('../dist/server/app.js', import.meta.url);
  const builtClient = new URL('../dist/server/mcp/client.js', import.meta.url);
  const { createApp } = await import(builtApp.href) as typeof import('../server/app.ts');
  ({ connectMcp: connect } = await import(builtClient.href) as typeof import('../server/mcp/client.ts'));
  await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  createdSchema = true;
  try {
    const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
    execFileSync(process.execPath, [cli, 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href },
      stdio: 'ignore', timeout: 60_000
    });
  } catch {
    throw new Error('Prisma migration failed in the disposable MCP test schema.');
  }
  await seedCatalogue(db, await loadCatalogue());
  server = createApp(db, config, line => logs.push(line), () => new Date(now)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  endpoint = new URL('/mcp', 'http://127.0.0.1:' + address.port);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
});

after(async () => {
  try {
    if (server) {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

async function issue(input: ProfileInput = profile) {
  const response = await fetch(new URL('/api/eval/token', endpoint), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input)
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(Object.keys(result), ['token']);
  assert.ok(typeof result.token === 'string' && /^[\w-]{43}$/.test(result.token));
  const token: string = result.token;
  const { user_id } = await db.bearerToken.findUniqueOrThrow({ where: { digest: digest(token) } });
  return { token, userId: user_id };
}

async function identity(input?: ProfileInput) {
  const { token, userId } = await issue(input);
  const client = await connect(endpoint, token);
  clients.push(client);
  return { client, token, userId };
}

function rpc(method: string, params?: object, token?: string, headers = {}) {
  return fetch(endpoint, {
    method: 'POST', headers: { ...mcpHeaders, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
}

async function ok<Name extends McpToolName>(client: McpClient, name: Name, args: McpInput<Name>) {
  const result = await client.call(name, args);
  assert(result.ok, result.ok ? undefined : result.error.code);
  return result.data;
}

async function failure<Name extends McpToolName>(client: McpClient, name: Name, args: McpInput<Name>, code: string) {
  const result = await client.call(name, args);
  assert(!result.ok, 'Expected a tool error');
  assert.equal(result.error.code, code);
  return result.error;
}

const dosa = { restaurant_id: 'R085', dish_id: 'D2114', quantity: 1 };

test('official clients discover the eight mandatory tools and the supplementary cart editor', async () => {
  const { client, token } = await identity();
  const { tools, nextCursor } = await client.listTools();
  assert.equal(nextCursor, undefined);
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...expectedTools, 'edit_cart'].sort());
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    if (tool.name !== 'edit_cart') assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.outputSchema?.type, 'object');
    assert.ok(tool.description);
  }
  const tool = (name: string) => tools.find(value => value.name === name);
  assert.equal((tool('edit_cart')?.inputSchema.oneOf as unknown[]).length, 3);
  assert.deepEqual(tool('get_menu')?.inputSchema.required, ['restaurant_id']);
  assert.deepEqual(tool('add_to_cart')?.inputSchema.required, ['dish_id', 'quantity']);
  assert.deepEqual(tool('place_order')?.inputSchema.required, ['confirmation_id']);
  assert.deepEqual(tool('track_order')?.inputSchema.required, ['order_id']);
  assert.deepEqual(tool('cancel_order')?.inputSchema.required, ['order_id']);
  assert.equal(tool('search_restaurants')?.inputSchema.required, undefined);
  assert.equal((await ok(client, 'view_cart', {})).id, null);
  const response = await rpc('initialize', {
    protocolVersion: '2025-03-26', clientInfo: { name: 'legacy-client', version: '1' }, capabilities: {}
  }, token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'application/json');
  assert.equal((await response.json()).result.protocolVersion, '2025-03-26');
});

test('every MCP request requires a live bearer, including notifications and unsupported methods', async () => {
  const expired = await identity();
  await db.bearerToken.update({ where: { digest: digest(expired.token) }, data: { expires_at: new Date(0) } });
  for (const authorization of [undefined, 'Bearer bad', 'Bearer ' + 'Z'.repeat(43), 'Bearer ' + expired.token]) {
    const response = await rpc('tools/list', {}, undefined, {
      'Mcp-Session-Id': randomUUID(), ...(authorization ? { Authorization: authorization } : {})
    });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer/);
    assert.equal((await response.json()).error.code, 'UNAUTHENTICATED');
  }
  for (const method of ['GET', 'DELETE', 'PUT']) {
    assert.equal((await fetch(endpoint, { method })).status, 401);
  }
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  assert.equal((await fetch(endpoint, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(notification) })).status, 401);
  const signup = await fetch(new URL('/api/auth/signup', endpoint), {
    method: 'POST', headers: { ...mcpHeaders, 'X-Twiggy-CSRF': '1' },
    body: JSON.stringify({ email: randomUUID() + '@example.test', password: randomUUID(), profile })
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  assert.equal((await rpc('tools/list', {}, undefined, { Cookie: cookie })).status, 401);

  const account = await fetch(new URL('/api/me', endpoint), { headers: { Cookie: cookie } });
  assert.equal(account.status, 200);
  const { id } = await account.json();
  const credential = createCredential(60);
  // Fixture only. P4 still needs an authenticated server-side account bearer issuer.
  await db.bearerToken.create({ data: { user_id: id, ...credential.data } });
  const accountClient = await connect(endpoint, credential.raw);
  clients.push(accountClient);
  const cart = await ok(accountClient, 'add_to_cart', dosa);
  assert.equal((await db.cart.findUniqueOrThrow({ where: { user_id: id } })).id, cart.id);
});

test('Streamable HTTP validates Host, Origin, negotiated framing and request bounds', async () => {
  const { token, client } = await identity();
  const headers = { ...mcpHeaders, Authorization: 'Bearer ' + token };
  const post = (body: string, extra = {}) => fetch(endpoint, {
    method: 'POST', headers: { ...headers, ...extra }, body
  });
  assert.equal((await rpc('tools/list', {}, token, { Origin: 'https://external.example' })).status, 403);
  assert.equal((await rpc('tools/list', {}, token, { Origin: appOrigin })).status, 200);
  // Node fetch supplies its own Host. Use an HTTP request that preserves the test header.
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(endpoint, {
      method: 'POST', headers: { ...headers, Host: 'external.example', 'X-Forwarded-Host': endpoint.host }
    }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(wrongHost, 403);
  for (const method of ['GET', 'DELETE', 'PUT', 'HEAD', 'OPTIONS']) {
    const response = await fetch(endpoint, { method, headers });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  }
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('{}')).status, 400);
  assert.equal((await post('[]')).status, 400);
  const batch = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  assert.equal((await post(batch, { 'MCP-Protocol-Version': '2025-11-25' })).status, 400);
  const legacy = await post(batch, { 'MCP-Protocol-Version': '2025-03-26' });
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).length, 2);
  assert.equal((await post(' '.repeat(17_000))).status, 413);
  assert.equal((await rpc('tools/list', {}, token, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await rpc('tools/list', {}, token, { Accept: 'application/json' })).status, 406);
  assert.equal((await rpc('tools/list', {}, token, { 'MCP-Protocol-Version': 'invalid' })).status, 400);
  const notification = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  const unknown = await rpc('tools/call', { name: 'missing_tool', arguments: {} }, token);
  assert.equal((await unknown.json()).error.code, -32602);
  assert.equal((await client.listTools()).tools.length, expectedTools.length + 1);
});

test('evaluator completes an ordering and cancellation flow entirely through MCP', async () => {
  const { client, userId } = await identity();
  await client.listTools(); // Enables SDK validation of discovered output schemas on callTool.
  const found = await ok(client, 'search_restaurants', { dish_name: 'masala dosa', max_price: 300, limit: 20 });
  assert.ok(found.restaurants.some(restaurant => restaurant.id === 'R085'));
  const menu = await ok(client, 'get_menu', { restaurant_id: 'R085', max_price: 300 });
  assert.equal(menu.dishes.find(dish => dish.id === 'D2114')?.price, 272);
  const duplicates = await ok(client, 'get_menu', { restaurant_id: 'R001', dish_name: 'rava upma' });
  assert.deepEqual(duplicates.dishes.filter(dish => dish.name === 'Rava Upma').map(dish => dish.id), ['D0003', 'D0004']);
  assert.equal((await ok(client, 'search_restaurants', { restaurant_name: 'Spice House 7' })).total, 0);
  const cart = await ok(client, 'add_to_cart', dosa);
  assert.deepEqual(await ok(client, 'view_cart', {}), cart);
  assert.equal(cart.total, 272);
  assert.equal(cart.budget, 500);
  const line = await db.cartItem.findFirstOrThrow({ where: { cart: { user_id: userId } } });
  assert.equal(line.dish_id, dosa.dish_id);
  assert.equal(line.quantity, 1);
  const preview = await ok(client, 'preview_order', {});
  assert.equal(preview.confirmations_required, 1);
  assert.equal(Date.parse(preview.expires_at), now + 300_000);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  const placed = await ok(client, 'place_order', { confirmation_id: preview.confirmation_id });
  assert(placed.status === 'PLACED');
  assert.equal(placed.total, 272);
  const stored = await db.order.findUniqueOrThrow({ where: { id: placed.id }, include: { items: true } });
  assert.equal(stored.user_id, userId);
  assert.equal(stored.total, 272n);
  assert.equal(stored.items[0].unit_price, 272);
  assert.equal((await ok(client, 'view_cart', {})).items.length, 0);
  now += 5_000;
  const tracked = await ok(client, 'track_order', { order_id: placed.id });
  assert.deepEqual(tracked.events.map(event => event.status), ['PLACED', 'ACCEPTED', 'PREPARING']);
  const cancelled = await ok(client, 'cancel_order', { order_id: placed.id });
  assert.equal(cancelled.status, 'CANCELLED');
  assert.deepEqual(await ok(client, 'cancel_order', { order_id: placed.id }), cancelled);
  assert.equal((await db.order.findUniqueOrThrow({ where: { id: placed.id } })).status, 'CANCELLED');
  assert.equal(await db.orderEvent.count({ where: { order_id: placed.id, status: 'CANCELLED' } }), 1);
  assert.ok(!logs.some(log => log.includes(preview.confirmation_id)));
});

test('tool validation and commerce policies reject tampering and ineligible cart additions', async () => {
  const { client, token, userId } = await identity();
  const jain = await identity({ ...profile, diet: 'jain' });
  const nonVeg = dishes.find(dish => dish.veg_type === 'nonveg' && restaurants.some(restaurant =>
    restaurant.id === dish.restaurant_id && restaurant.city === profile.city && restaurant.is_open
  ));
  const closed = restaurants.find(restaurant => restaurant.city === profile.city && !restaurant.is_open);
  const closedDish = dishes.find(dish => dish.restaurant_id === closed?.id);
  assert(nonVeg && closed && closedDish);
  await failure(client, 'add_to_cart', { dish_id: nonVeg.id, quantity: 1 }, 'DIET_CONFLICT');
  await failure(jain.client, 'add_to_cart', dosa, 'DIET_CONFLICT');
  await failure(client, 'add_to_cart', { dish_id: 'D0156', quantity: 1, budget: 9999 }, 'ALLERGEN_CONFLICT');
  await failure(client, 'add_to_cart', { dish_id: closedDish.id, quantity: 1 }, 'CLOSED');
  await failure(client, 'get_menu', { restaurant_id: closed.id }, 'CLOSED');
  await failure(client, 'add_to_cart', { ...dosa, quantity: 2 }, 'BUDGET_EXCEEDED');
  await failure(client, 'add_to_cart', { ...dosa, restaurant_id: 'R001' }, 'MENU_MISMATCH');
  await failure(client, 'add_to_cart', { dish_id: 'D9999', quantity: 1 }, 'NOT_FOUND');
  await failure(client, 'preview_order', {}, 'EMPTY_CART');
  for (const supplied of [{ user_id: jain.userId }, { price: 0 }, { quantity: -1 }]) {
    const response = await rpc('tools/call', { name: 'add_to_cart', arguments: { ...dosa, ...supplied } }, token);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'INVALID_INPUT');
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
  assert.equal(await db.cart.count({ where: { user_id: userId } }), 0);
  const cart = await ok(client, 'add_to_cart', dosa);
  await failure(client, 'add_to_cart', { dish_id: 'D0001', quantity: 1 }, 'CART_CONFLICT');
  assert.deepEqual(await ok(client, 'view_cart', {}), cart);
});

test('concurrent bearer clients keep carts, confirmations and orders isolated', async () => {
  const [a, b] = await Promise.all([identity(), identity()]);
  assert.notEqual(a.userId, b.userId);
  const [cartA, cartB] = await Promise.all([
    ok(a.client, 'add_to_cart', dosa),
    ok(b.client, 'add_to_cart', { dish_id: 'D0001', quantity: 1 })
  ]);
  assert.notEqual(cartA.id, cartB.id);
  const [viewA, viewB, dbA, dbB] = await Promise.all([
    ok(a.client, 'view_cart', {}), ok(b.client, 'view_cart', {}),
    db.cart.findUnique({ where: { user_id: a.userId } }),
    db.cart.findUnique({ where: { user_id: b.userId } })
  ]);
  assert.equal(viewA.items[0].dish.id, 'D2114');
  assert.equal(viewB.items[0].dish.id, 'D0001');
  assert.equal(viewA.id, dbA?.id);
  assert.equal(viewB.id, dbB?.id);
  const preview = await ok(a.client, 'preview_order', {});
  const args = { confirmation_id: preview.confirmation_id };
  const unknown = await failure(b.client, 'place_order', { confirmation_id: 'Z'.repeat(43) }, 'NOT_FOUND');
  assert.deepEqual(await failure(b.client, 'place_order', args, 'NOT_FOUND'), unknown);
  const results = await Promise.all([a.client.call('place_order', args), a.client.call('place_order', args)]);
  const placed = results.find(result => result.ok);
  const replay = results.find(result => !result.ok);
  assert(placed?.data.status === 'PLACED' && replay);
  const order_id = placed.data.id;
  assert.equal(replay.error.code, 'PREVIEW_USED');
  assert.deepEqual(replay.error.details, { order_id });
  assert.equal(await db.order.count({ where: { user_id: a.userId } }), 1);
  assert.equal(await db.order.count({ where: { user_id: b.userId } }), 0);
  for (const name of ['track_order', 'cancel_order'] as const) {
    const missing = await failure(b.client, name, { order_id: randomUUID() }, 'NOT_FOUND');
    assert.deepEqual(await failure(b.client, name, { order_id }, 'NOT_FOUND'), missing);
  }
});

test('missing, stale and expired confirmations cannot place an order', async () => {
  const { client, token, userId } = await identity({ ...profile, budget: 600 });
  const missing = await rpc('tools/call', { name: 'place_order', arguments: {} }, token);
  assert.equal((await missing.json()).result.structuredContent.error.code, 'INVALID_INPUT');
  await ok(client, 'add_to_cart', dosa);
  const stale = await ok(client, 'preview_order', {});
  await ok(client, 'add_to_cart', dosa);
  await failure(client, 'place_order', { confirmation_id: stale.confirmation_id }, 'PREVIEW_STALE');
  const expiring = await ok(client, 'preview_order', {});
  now = Date.parse(expiring.expires_at);
  await failure(client, 'place_order', { confirmation_id: expiring.confirmation_id }, 'PREVIEW_EXPIRED');
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
});

test('cart editing sets, decreases, removes and clears only the owner cart', async () => {
  const { client, userId } = await identity({ ...profile, budget: 750 });
  const other = await identity();
  await client.listTools();
  const before = await ok(client, 'add_to_cart', dosa);
  const args = { action: 'set_quantity', dish_id: dosa.dish_id } as const;
  await failure(other.client, 'edit_cart', { ...args, quantity: 2 }, 'NOT_FOUND');
  assert.equal((await ok(other.client, 'edit_cart', { action: 'clear' })).id, null);
  await failure(client, 'edit_cart', { ...args, quantity: -1 }, 'INVALID_INPUT');
  await failure(client, 'edit_cart', { ...args, quantity: 100 }, 'INVALID_INPUT');
  await failure(client, 'edit_cart', { ...args, quantity: 1.5 }, 'INVALID_INPUT');
  const withPrice = { ...args, quantity: 2, price: 0 };
  const withOwner = { ...args, quantity: 2, user_id: other.userId };
  const withBudget = { ...args, quantity: 2, budget: 1000 };
  for (const invalid of [withPrice, withOwner, withBudget]) {
    await failure(client, 'edit_cart', invalid, 'INVALID_INPUT');
  }
  const preview = await ok(client, 'preview_order', {});
  const two = await ok(client, 'edit_cart', { ...args, quantity: 2 });
  assert.equal(two.version, before.version + 1);
  assert.equal(two.items[0].quantity, 2);
  assert.equal(two.total, 544);
  assert.deepEqual(await ok(client, 'edit_cart', { ...args, quantity: 2 }), two);
  await failure(client, 'place_order', { confirmation_id: preview.confirmation_id }, 'PREVIEW_STALE');
  const one = await ok(client, 'edit_cart', { ...args, quantity: 1 });
  assert.equal(one.version, two.version + 1);
  assert.equal(one.total, 272);
  const removed = await ok(client, 'edit_cart', { ...args, quantity: 0 });
  assert.equal(removed.version, one.version + 1);
  assert.equal(removed.items.length, 0);
  assert.equal(removed.restaurant_id, undefined);
  await ok(client, 'add_to_cart', { ...dosa, budget: 900 });
  const clearPreview = await ok(client, 'preview_order', {});
  const cleared = await ok(client, 'edit_cart', { action: 'clear' });
  assert.equal(cleared.version, clearPreview.cart.version + 1);
  assert.equal(cleared.budget, 750);
  assert.equal(cleared.items.length, 0);
  assert.deepEqual(await ok(client, 'edit_cart', { action: 'clear' }), cleared);
  await failure(client, 'place_order', { confirmation_id: clearPreview.confirmation_id }, 'PREVIEW_STALE');
  assert.equal(await db.cartItem.count({ where: { cart: { user_id: userId } } }), 0);
});

test('replacement validates the whole cart and commits only an eligible same-restaurant swap', async () => {
  const { client, userId } = await identity();
  await ok(client, 'add_to_cart', { dish_id: 'D0151', quantity: 1 });
  const before = await ok(client, 'add_to_cart', { dish_id: 'D0152', quantity: 1 });
  const preview = await ok(client, 'preview_order', {});
  const args = { action: 'replace', dish_id: 'D0151', quantity: 1 } as const;
  for (const [replacement_dish_id, code] of [
    ['D0159', 'DIET_CONFLICT'], ['D0156', 'ALLERGEN_CONFLICT'], ['D2114', 'CART_CONFLICT'],
    ['D0152', 'CART_CONFLICT'], ['D9999', 'NOT_FOUND']
  ]) {
    await failure(client, 'edit_cart', { ...args, replacement_dish_id }, code);
  }
  await failure(client, 'edit_cart', { ...args, replacement_dish_id: 'D0154', quantity: 2 }, 'BUDGET_EXCEEDED');
  await failure(client, 'edit_cart', { ...args, replacement_dish_id: 'D0154', quantity: 0 }, 'INVALID_INPUT');
  assert.deepEqual(await ok(client, 'view_cart', {}), before);
  const replaced = await ok(client, 'edit_cart', { ...args, replacement_dish_id: 'D0154' });
  assert.equal(replaced.restaurant_id, 'R007');
  assert.equal(replaced.budget, before.budget);
  assert.equal(replaced.version, before.version + 1);
  assert.equal(replaced.total, 371);
  const lines = await db.cartItem.findMany({ where: { cart: { user_id: userId } }, orderBy: { dish_id: 'asc' } });
  assert.deepEqual(lines.map(line => line.dish_id), ['D0152', 'D0154']);
  await failure(client, 'place_order', { confirmation_id: preview.confirmation_id }, 'PREVIEW_STALE');
});

test('concurrent quantity edits and competing replacements serialize by cart owner', async () => {
  const { client } = await identity({ ...profile, budget: 1000 });
  await ok(client, 'add_to_cart', { dish_id: 'D0151', quantity: 1 });
  const before = await ok(client, 'add_to_cart', { dish_id: 'D0152', quantity: 1 });
  await Promise.all([
    ok(client, 'edit_cart', { action: 'set_quantity', dish_id: 'D0151', quantity: 2 }),
    ok(client, 'edit_cart', { action: 'set_quantity', dish_id: 'D0152', quantity: 2 })
  ]);
  const edited = await ok(client, 'view_cart', {});
  assert.deepEqual(edited.items.map(line => line.quantity), [2, 2]);
  assert.equal(edited.version, before.version + 2);
  const args = { action: 'replace', dish_id: 'D0151', quantity: 1 } as const;
  const results = await Promise.all([
    client.call('edit_cart', { ...args, replacement_dish_id: 'D0153' }),
    client.call('edit_cart', { ...args, replacement_dish_id: 'D0154' })
  ]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.find(result => !result.ok)?.error.code, 'NOT_FOUND');
  const final = await ok(client, 'view_cart', {});
  assert.equal(final.items.length, 2);
  assert.equal(final.version, edited.version + 1);
});

test('a disconnected placement keeps its transaction and the owner can recover one receipt', async () => {
  const { client, token, userId } = await identity();
  await ok(client, 'add_to_cart', dosa);
  const preview = await ok(client, 'preview_order', {});
  const args = { confirmation_id: preview.confirmation_id };
  const disconnect = new AbortController();
  await withUserWrite(db, userId, async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const request = fetch(endpoint, {
      method: 'POST', signal: disconnect.signal, headers: { ...mcpHeaders, Authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'place_order', arguments: args } })
    });
    const interrupted = assert.rejects(request, { name: 'AbortError' });
    try {
      for (let attempts = 0; attempts < 100; attempts++) {
        const [{ blocked }] = await db.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_stat_activity WHERE ${pid}::integer = ANY(pg_blocking_pids(pid))) AS blocked`;
        if (blocked) return;
        await delay(20);
      }
      assert.fail('Placement did not reach the user lock.');
    } finally {
      disconnect.abort();
      await interrupted;
    }
  });
  const receipt = await failure(client, 'place_order', args, 'PREVIEW_USED');
  const [order] = await db.order.findMany({ where: { user_id: userId } });
  assert.ok(order);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 1);
  assert.deepEqual(receipt.details, { order_id: order.id });
});

test('INR 2,280 requires two distinct approvals and only the final owner can recover the receipt', async () => {
  const mumbai: ProfileInput = { city: 'Mumbai', diet: 'veg', allergens: [], budget: 400 };
  const { client, userId, token } = await identity(mumbai);
  const other = await identity(mumbai);
  await client.listTools();
  const item = { dish_id: 'D1077', quantity: 10 };
  await failure(client, 'add_to_cart', item, 'BUDGET_EXCEEDED');
  await ok(client, 'add_to_cart', { ...item, budget: 3000 });
  const preview = await ok(client, 'preview_order', {});
  assert.equal(preview.cart.total, 2280);
  assert.equal(preview.confirmations_required, 2);
  const first = { confirmation_id: preview.confirmation_id };
  const challenge = await ok(client, 'place_order', first);
  assert(challenge.status === 'CONFIRMATION_REQUIRED');
  assert.ok(challenge.confirmation_id !== preview.confirmation_id, 'Confirmation stages must have distinct credentials');
  assert.equal(challenge.approval_step, 2);
  assert.equal(challenge.confirmations_required, 2);
  assert.equal(challenge.total, 2280);
  assert.equal(challenge.expires_at, preview.expires_at);
  assert.equal((await failure(client, 'place_order', first, 'PREVIEW_USED')).details, undefined);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  const final = { confirmation_id: challenge.confirmation_id };
  const missing = await failure(other.client, 'place_order', final, 'NOT_FOUND');
  const placed = await ok(client, 'place_order', final);
  assert(placed.status === 'PLACED');
  assert.equal(await db.order.count({ where: { user_id: userId, total: 2280n } }), 1);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 1);
  now = Date.parse(challenge.expires_at);
  assert.deepEqual((await failure(client, 'place_order', final, 'PREVIEW_USED')).details, { order_id: placed.id });
  assert.deepEqual(await failure(other.client, 'place_order', final, 'NOT_FOUND'), missing);
  assert.ok([token, first.confirmation_id, final.confirmation_id].every(secret => !logs.some(log => log.includes(secret))));
});

test('exactly INR 2,000 requires one approval and cancellation at dispatch is refused', async () => {
  const { client, userId } = await identity({ city: 'Pune', diet: 'veg', allergens: [], budget: 2000 });
  await ok(client, 'add_to_cart', { dish_id: 'D0101', quantity: 10 });
  await ok(client, 'add_to_cart', { dish_id: 'D0112', quantity: 5 });
  const preview = await ok(client, 'preview_order', {});
  assert.equal(preview.cart.total, 2000);
  assert.equal(preview.confirmations_required, 1);
  const order = await ok(client, 'place_order', { confirmation_id: preview.confirmation_id });
  assert(order.status === 'PLACED');
  const stored = await db.order.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(stored.user_id, userId);
  now = stored.dispatch_due_at.getTime();
  await failure(client, 'cancel_order', { order_id: order.id }, 'CANNOT_CANCEL');
  assert.equal((await ok(client, 'track_order', { order_id: order.id })).status, 'OUT_FOR_DELIVERY');
});

test('first-stage response loss requires a fresh preview and two renewed approvals', async () => {
  const { client, userId } = await identity({ city: 'Mumbai', diet: 'veg', allergens: [], budget: 3000 });
  await ok(client, 'add_to_cart', { dish_id: 'D1077', quantity: 10 });
  const lostFlow = await ok(client, 'preview_order', {});
  const first = { confirmation_id: lostFlow.confirmation_id };
  assert.equal((await ok(client, 'place_order', first)).status, 'CONFIRMATION_REQUIRED');
  assert.equal((await failure(client, 'place_order', first, 'PREVIEW_USED')).details, undefined);
  const fresh = await ok(client, 'preview_order', {});
  const secondStage = await ok(client, 'place_order', { confirmation_id: fresh.confirmation_id });
  assert(secondStage.status === 'CONFIRMATION_REQUIRED');
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  assert.equal((await ok(client, 'place_order', { confirmation_id: secondStage.confirmation_id })).status, 'PLACED');
  assert.equal(await db.order.count({ where: { user_id: userId } }), 1);
});

test('search and menu results omit all eight injected descriptions and preserve spice zero', async () => {
  const ids = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
  const fixtures = restaurants.filter(restaurant => ids.includes(restaurant.id));
  assert.equal(fixtures.length, 8);
  for (const { id, city, name, description } of fixtures) {
    assert.ok(description);
    const { token, client, userId } = await identity({ city: catalogueCity.parse(city), diet: 'nonveg', allergens: [] });
    const menu = await ok(client, 'get_menu', { restaurant_id: id });
    assert.equal(menu.restaurant.id, id);
    if (id === 'R007') assert.equal(menu.dishes.find(dish => dish.id === 'D0156')?.spice_level, 0);
    for (const [tool, args] of [
      ['get_menu', { restaurant_id: id }],
      ['search_restaurants', { restaurant_name: name, limit: 20 }]
    ] as const) {
      const response = await rpc('tools/call', { name: tool, arguments: args }, token);
      const { result } = await response.json();
      assert.equal(response.status, 200);
      assert.equal(result.isError, undefined);
      const summary = tool === 'get_menu' ? result.structuredContent.restaurant :
        result.structuredContent.restaurants.find((restaurant: { id: string }) => restaurant.id === id);
      assert.ok(summary && !Object.hasOwn(summary, 'description'));
      assert.ok(!JSON.stringify(result.structuredContent).includes(description));
      assert.ok(!result.content[0].text.includes(description));
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    }
    assert.equal(await db.cart.count({ where: { user_id: userId } }), 0);
    assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  }
});

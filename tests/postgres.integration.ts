import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue, verifyCatalogue } from '../scripts/catalogue.ts';
import { dishes, intents, restaurants } from '../scripts/load.ts';
import { createApp } from '../server/app.ts';
import { trackOrder } from '../server/commerce/orders.ts';
import { withUserWrite } from '../server/commerce/user-transaction.ts';
import { readConfig } from '../server/config.ts';
import { createDb } from '../server/db.ts';
import { blockReason, canonicalAllergen, distanceKm, etaMinutes } from '../server/domain/policy.ts';
import type { ProfileInput } from '../shared/http.ts';
import { testDatabaseTarget } from './test-database.ts';

const target = testDatabaseTarget(process.env);
const schema = 'twiggy_test_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);
const db = createDb(target.href);
const config = readConfig({
  DATABASE_URL: target.href, NODE_ENV: 'test', EVAL_RATE_LIMIT: '40'
});
const logs: string[] = [];
const baseProfile: ProfileInput = { city: 'Bengaluru', diet: 'veg', allergens: ['peanuts'], budget: 400 };
const csrf = { 'X-Twiggy-CSRF': '1' };
const prismaCli = new URL('../node_modules/prisma/build/index.js', import.meta.url);

async function listen(app: ReturnType<typeof createApp>) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    origin: 'http://127.0.0.1:' + address.port,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}

let api: Awaited<ReturnType<typeof listen>>;
let checkoutApi: Awaited<ReturnType<typeof listen>>;
const checkoutEpoch = Date.parse('2026-12-21T09:30:00Z');
let checkoutNow = checkoutEpoch;
const checkoutClock = () => new Date(checkoutNow);
let createdSchema = false;

before(async () => {
  // Identifier is server-generated and alphanumeric. Never drop a schema unless this run created it.
  await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  createdSchema = true;
  try {
    execFileSync(process.execPath, [fileURLToPath(prismaCli), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href },
      stdio: 'ignore', timeout: 60_000
    });
  } catch {
    throw new Error('Prisma migration failed in the disposable test schema.');
  }
  api = await listen(createApp(db, config, line => logs.push(line)));
  checkoutApi = await listen(createApp(db, config, line => logs.push(line), checkoutClock));
});

after(async () => {
  try {
    await Promise.all([api?.close(), checkoutApi?.close()]);
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

function request(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, origin = api.origin) {
  return fetch(origin + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }
  });
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.equal(body.error?.code, code);
  return body;
}

function cookieFrom(response: Response) {
  const header = response.headers.get('set-cookie');
  assert.ok(header && header.includes('HttpOnly') && header.includes('SameSite=Lax'), 'Expected protected session cookie');
  return header.split(';')[0];
}

async function issue(profile: ProfileInput = baseProfile, send = request) {
  const response = await send('/api/eval/token', 'POST', profile);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['token']);
  assert.ok(typeof body.token === 'string' && /^[\w-]{43}$/.test(body.token), 'Expected an opaque token');
  return { Authorization: 'Bearer ' + body.token as string };
}

const unavailableHealth = { error: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable.' } };

test('health rejects a fully migrated but empty catalogue', async () => {
  assert.deepEqual(await expectError(await request('/health'), 503, 'SERVICE_UNAVAILABLE'), unavailableHealth);
});

test('migration and two seed runs preserve every row and every competition ID', async () => {
  const catalogue = await loadCatalogue();
  assert.deepEqual(await seedCatalogue(db, catalogue), { restaurants: 120, dishes: 3000 });
  assert.deepEqual(await seedCatalogue(db, catalogue), { restaurants: 120, dishes: 3000 });
  assert.deepEqual(await verifyCatalogue(db, catalogue), { restaurants: 120, dishes: 3000 });
  assert.equal(await db.dish.count({ where: { spice_level: 0 } }), 430);
  assert.equal(await db.restaurant.count({ where: { is_open: false } }), 9);
  const duplicates = await db.dish.findMany({ where: { id: { in: ['D0003', 'D0004'] } } });
  assert.equal(duplicates.length, 2);
  assert.equal(duplicates[0].name, duplicates[1].name);
  assert.notEqual(duplicates[0].price, duplicates[1].price);
  await assert.rejects(db.dish.update({ where: { id: 'D0001' }, data: { spice_level: 6 } }));
});

test('health reflects a real working connection and an unreachable database', async () => {
  const ready = await request('/health');
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ok' });
  const unreachable = await listen(createApp(db, config, () => undefined));
  await unreachable.close();
  const url = new URL(target);
  url.port = new URL(unreachable.origin).port;
  const offlineDb = createDb(url.href);
  const offlineApi = await listen(createApp(offlineDb, config, () => undefined));
  try {
    assert.deepEqual(await expectError(await fetch(offlineApi.origin + '/health'), 503, 'SERVICE_UNAVAILABLE'), unavailableHealth);
  } finally {
    await offlineApi.close();
    await offlineDb.$disconnect();
  }
});

test('health rejects a reachable database without the configured catalogue schema', async () => {
  const url = new URL(target);
  url.searchParams.set('schema', schema + '_unmigrated');
  const unmigratedDb = createDb(url.href);
  const unmigratedApi = await listen(createApp(unmigratedDb, config, () => undefined));
  try {
    await expectError(await fetch(unmigratedApi.origin + '/health'), 503, 'SERVICE_UNAVAILABLE');
  } finally {
    await unmigratedApi.close();
    await unmigratedDb.$disconnect();
  }
});

test('health rejects the seeded four-migration schema and a missing group table', { timeout: 45_000 }, async () => {
  const legacySchema = schema + '_legacy';
  const url = new URL(target);
  url.searchParams.set('schema', legacySchema);
  const legacyDb = createDb(url.href);
  await db.$executeRawUnsafe('CREATE SCHEMA "' + legacySchema + '"');
  try {
    const directory = new URL('../prisma/migrations/', import.meta.url);
    const names = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => entry.name).sort().slice(0, 4);
    assert.equal(names.length, 4);
    for (const name of names) {
      const sql = readFileSync(new URL(name + '/migration.sql', directory), 'utf8');
      execFileSync(process.execPath, [fileURLToPath(prismaCli), 'db', 'execute', '--stdin'], {
        env: { ...process.env, DATABASE_URL: url.href, DATABASE_URL_UNPOOLED: url.href },
        input: 'SET search_path TO "' + legacySchema + '";\n' + sql, stdio: ['pipe', 'ignore', 'pipe'], timeout: 10_000
      });
    }
    await seedCatalogue(legacyDb, await loadCatalogue());
    const legacyApi = await listen(createApp(legacyDb, config, () => undefined));
    try {
      assert.deepEqual(await expectError(await fetch(legacyApi.origin + '/health'), 503, 'SERVICE_UNAVAILABLE'), unavailableHealth);
    } finally {
      await legacyApi.close();
    }
  } finally {
    await legacyDb.$disconnect();
    await db.$executeRawUnsafe('DROP SCHEMA "' + legacySchema + '" CASCADE');
  }

  await db.$executeRawUnsafe('ALTER TABLE "' + schema + '"."GroupOrderContribution" RENAME TO "HiddenGroupContribution"');
  try {
    assert.deepEqual(await expectError(await request('/health'), 503, 'SERVICE_UNAVAILABLE'), unavailableHealth);
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "' + schema + '"."HiddenGroupContribution" RENAME TO "GroupOrderContribution"');
  }
  assert.equal((await request('/health')).status, 200);
});

test('signup, profile update, login rejection, login and logout use persisted cookie sessions', async () => {
  const credentials = { email: 'Account@example.test', password: randomUUID() };
  const signup = { ...credentials, profile: baseProfile };
  await expectError(await request('/api/auth/signup', 'POST', signup), 403, 'CSRF_REJECTED');
  await expectError(await request('/api/auth/signup', 'POST', signup, { ...csrf, Origin: 'https://other.example' }), 403, 'CSRF_REJECTED');
  await expectError(await request('/api/auth/signup', 'POST', { ...signup, password: 'short' }, csrf), 400, 'INVALID_INPUT');
  const registered = await request('/api/auth/signup', 'POST', signup, csrf);
  assert.equal(registered.status, 201);
  const accountCookie = cookieFrom(registered);
  const accountHeaders = { Cookie: accountCookie };
  const account = await (await request('/api/me', 'GET', undefined, accountHeaders)).json();
  assert.deepEqual(Object.keys(account).sort(), ['email', 'id', 'kind', 'profile']);
  assert.equal(account.email, 'account@example.test');
  const record = await db.user.findUniqueOrThrow({ where: { id: account.id } });
  assert.ok(record.password_hash?.startsWith('$argon2id$') && record.password_hash !== credentials.password);
  const session = await db.session.findFirstOrThrow({ where: { user_id: account.id } });
  assert.ok(session.digest === createHash('sha256').update(accountCookie.split('=')[1]).digest('hex'));

  await expectError(await request('/api/me/profile', 'PATCH', { address: 'Home' }, accountHeaders), 403, 'CSRF_REJECTED');
  const updated = await request('/api/me/profile', 'PATCH', {
    address: 'Home', coordinates: { lat: 13, lng: 77 }, allergens: ['milk']
  }, { ...accountHeaders, ...csrf });
  assert.equal(updated.status, 200);
  const { profile } = await updated.json();
  assert.equal(profile.address, 'Home');
  assert.deepEqual(profile.coordinates, { lat: 13, lng: 77 });
  assert.equal(profile.coordinate_source, 'provided');
  assert.deepEqual(profile.allergens, ['dairy']);

  await expectError(await request('/api/auth/signup', 'POST', signup, csrf), 409, 'REGISTRATION_FAILED');
  const badPassword = await expectError(await request('/api/auth/login', 'POST', {
    ...credentials, password: 'incorrect-password'
  }, csrf), 401, 'UNAUTHENTICATED');
  const unknownEmail = await expectError(await request('/api/auth/login', 'POST', {
    ...credentials, email: 'absent@example.test'
  }, csrf), 401, 'UNAUTHENTICATED');
  assert.deepEqual(badPassword, unknownEmail);
  const loggedIn = await request('/api/auth/login', 'POST', credentials, csrf);
  assert.equal(loggedIn.status, 204);
  const loginHeaders = { Cookie: cookieFrom(loggedIn) };
  assert.equal((await request('/api/me', 'GET', undefined, loginHeaders)).status, 200);
  assert.equal((await request('/api/restaurants/R001/menu', 'GET', undefined, loginHeaders)).status, 200);
  await expectError(await request('/api/me', 'GET', undefined, {
    ...loginHeaders, Authorization: 'Bearer invalid'
  }), 401, 'UNAUTHENTICATED');
  const logout = await request('/api/auth/logout', 'POST', undefined, { ...csrf, ...loginHeaders });
  assert.equal(logout.status, 204);
  await expectError(await request('/api/me', 'GET', undefined, loginHeaders), 401, 'UNAUTHENTICATED');
  await db.session.update({ where: { digest: session.digest }, data: { expires_at: new Date(0) } });
  await expectError(await request('/api/me', 'GET', undefined, accountHeaders), 401, 'UNAUTHENTICATED');

  assert.ok(!logs.some(line => line.includes(credentials.password) || line.includes(account.email) || line.includes(accountCookie)));
});

test('evaluation requests produce distinct identities and isolate profile writes and menu access', async () => {
  await expectError(await request('/api/me'), 401, 'UNAUTHENTICATED');
  await expectError(await request('/api/restaurants/R001/menu'), 401, 'UNAUTHENTICATED');
  await expectError(await request('/api/me', 'GET', undefined, {
    Authorization: 'Bearer ' + 'a'.repeat(43)
  }), 401, 'UNAUTHENTICATED');
  await expectError(await request('/api/eval/token', 'POST', { ...baseProfile, city: 'Unknown' }), 400, 'INVALID_INPUT');

  const [first, second] = await Promise.all([issue(), issue()]);
  assert.ok(first.Authorization !== second.Authorization, 'Tokens should differ');
  const one = await (await request('/api/me', 'GET', undefined, first)).json();
  const two = await (await request('/api/me', 'GET', undefined, second)).json();
  assert.notEqual(one.id, two.id);
  assert.deepEqual(one.profile, two.profile);
  assert.deepEqual(one.profile.allergens, ['peanut']);
  assert.deepEqual(one.profile.coordinates, { lat: 12.9716, lng: 77.5946 });
  const record = await db.bearerToken.findFirstOrThrow({ where: { user_id: one.id } });
  assert.ok(record.digest === createHash('sha256').update(first.Authorization.slice(7)).digest('hex'));

  await expectError(await request('/api/me/profile', 'PATCH', { user_id: two.id, budget: 1 }, first), 400, 'INVALID_INPUT');
  const changed = await request('/api/me/profile', 'PATCH', { city: 'Mumbai', budget: null }, first);
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).profile.coordinates, { lat: 19.0760, lng: 72.8777 });
  await expectError(await request('/api/restaurants/R001/menu', 'GET', undefined, first), 422, 'OUTSIDE_CITY');
  const stillTwo = await (await request('/api/me', 'GET', undefined, second)).json();
  assert.deepEqual(stillTwo.profile, two.profile);
  const menuResponse = await request('/api/restaurants/R001/menu', 'GET', undefined, second);
  assert.equal(menuResponse.status, 200);
  const menu = await menuResponse.json();
  assert.equal(menu.restaurant.id, 'R001');
  assert.ok(!Object.hasOwn(menu.restaurant, 'description'));
  const restaurant = await db.restaurant.findUniqueOrThrow({ where: { id: 'R001' }, include: { dishes: { orderBy: { id: 'asc' } } } });
  const expected = restaurant.dishes.filter(dish => dish.price <= 400 && !blockReason(two.profile, restaurant, dish));
  assert.ok(expected.length > 0);
  assert.deepEqual(menu.dishes.map((dish: { id: string }) => dish.id), expected.map(dish => dish.id));
  assert.ok(menu.dishes.every((dish: { eta_minutes: number }) => Number.isInteger(dish.eta_minutes)));

  const closed = await db.restaurant.findFirstOrThrow({ where: { is_open: false, city: 'Bengaluru' } });
  await expectError(await request('/api/restaurants/' + closed.id + '/menu', 'GET', undefined, second), 409, 'CLOSED');
  await expectError(await request('/api/restaurants/R999/menu', 'GET', undefined, second), 404, 'NOT_FOUND');
  await db.bearerToken.update({ where: { digest: record.digest }, data: { expires_at: new Date(0) } });
  await expectError(await request('/api/me', 'GET', undefined, first), 401, 'UNAUTHENTICATED');
  assert.ok(!logs.some(line => line.includes(first.Authorization.slice(7)) || line.includes(second.Authorization.slice(7))));
});

test('supports all diets and optional budget over HTTP and sets production cookie attributes', async () => {
  for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg'] as const) {
    const response = await request('/api/eval/token', 'POST', { city: 'Delhi', diet, allergens: [] });
    assert.equal(response.status, 200);
    const { token } = await response.json();
    const identity = await request('/api/me', 'GET', undefined, { Authorization: 'Bearer ' + token });
    assert.equal(identity.status, 200);
    const { profile } = await identity.json();
    assert.equal(profile.diet, diet);
    assert.ok(!Object.hasOwn(profile, 'budget'));
  }
  const origin = 'https://example.test';
  const production = await listen(createApp(db, { ...config, NODE_ENV: 'production', APP_ORIGIN: origin }, () => undefined));
  try {
    const response = await fetch(production.origin + '/api/auth/signup', {
      method: 'POST', headers: { ...csrf, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'secure@example.test', password: randomUUID(), profile: baseProfile })
    });
    assert.equal(response.status, 201);
    const cookie = cookieFrom(response);
    assert.ok(cookie.startsWith('__Host-twiggy_session='));
    assert.ok(response.headers.get('set-cookie')?.includes('; Secure'));
  } finally {
    await production.close();
  }
});

test('sanitizes malformed input, caps JSON size and limits evaluation abuse', async () => {
  const malformed = await fetch(api.origin + '/api/eval/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"unexpected": secret-marker}'
  });
  const error = await expectError(malformed, 400, 'INVALID_INPUT');
  assert.ok(!JSON.stringify(error).includes('secret-marker'));
  await expectError(await request('/api/eval/token', 'POST', { ...baseProfile, city: 'x'.repeat(16_384) }), 413, 'INVALID_INPUT');

  const rateApi = await listen(createApp(db, config, () => undefined));
  try {
    for (let i = 0; i < config.EVAL_RATE_LIMIT; i++) {
      const response = await fetch(rateApi.origin + '/api/eval/token', { method: 'POST' });
      assert.equal(response.status, 415);
      await response.text();
    }
    await expectError(await fetch(rateApi.origin + '/api/eval/token', { method: 'POST' }), 429, 'RATE_LIMITED');
  } finally {
    await rateApi.close();
  }
});

test('accepts all 40 original evaluation profiles on one client IP', async () => {
  assert.equal(intents.length, 40);
  const fixtureApi = await listen(createApp(db, config, () => undefined));
  const identities = new Set<string>();
  const tokens = new Set<string>();
  try {
    for (const { id, profile } of intents) {
      const response = await fetch(fixtureApi.origin + '/api/eval/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile)
      });
      assert.equal(response.status, 200, 'Profile case ' + id);
      const issued = await response.json();
      assert.deepEqual(Object.keys(issued), ['token']);
      assert.ok(typeof issued.token === 'string' && !tokens.has(issued.token), 'Expected a distinct token');
      tokens.add(issued.token);
      const me = await fetch(fixtureApi.origin + '/api/me', {
        headers: { Authorization: 'Bearer ' + issued.token }
      });
      assert.equal(me.status, 200, 'Bearer for profile case ' + id);
      const identity = await me.json();
      assert.equal(identity.kind, 'evaluation');
      assert.ok(typeof identity.id === 'string' && !identities.has(identity.id), 'Expected an isolated identity');
      identities.add(identity.id);
      assert.equal(identity.profile.city, profile.city);
      assert.equal(identity.profile.diet, profile.diet);
      assert.equal(identity.profile.budget, profile.budget);
      assert.deepEqual(identity.profile.allergens, [...new Set(profile.allergens.map(canonicalAllergen))]);
      assert.equal(identity.profile.coordinate_source, 'city_default');
    }
  } finally {
    await fixtureApi.close();
  }
  assert.equal(identities.size, 40);
});

async function success(response: Response) {
  return atStatus(response, 200);
}

function cartAdd(headers: Record<string, string>, dish_id: string, quantity: number, budget?: number) {
  return request('/api/cart/items', 'POST', { dish_id, quantity, budget }, headers);
}

test('search applies city, catalogue filters, policy and stable pagination', async () => {
  const headers = await issue({ ...baseProfile, budget: 100 });
  const path = '/api/restaurants?city=bengaluru&cuisine=South+Indian&dish_name=MASALA++DOSA&min_rating=4.6' +
    '&max_eta_minutes=30&min_spice=4&max_distance_km=10';
  const noDefaultBudgetMatches = await success(await request(path, 'GET', undefined, headers));
  assert.equal(noDefaultBudgetMatches.total, 0);
  const result = await success(await request(path + '&budget=300&max_price=280', 'GET', undefined, headers));
  assert.ok(result.restaurants.length > 0);
  const profile = { ...baseProfile, lat: 12.9716, lng: 77.5946 };
  for (const entry of result.restaurants) {
    const restaurant = restaurants.find(row => row.id === entry.id)!;
    assert.equal(entry.city, 'Bengaluru');
    assert.equal(entry.cuisine, 'South Indian');
    assert.ok(entry.is_open && entry.rating >= 4.6 && entry.distance_km <= 10);
    assert.equal(entry.distance_km, Number(distanceKm(restaurant, profile).toFixed(3)));
    assert.equal(entry.eta_minutes, Math.min(...entry.dishes.map((dish: { eta_minutes: number }) => dish.eta_minutes)));
    for (const dish of entry.dishes) {
      assert.ok(dish.name.toLowerCase().includes('masala dosa') && dish.price <= 280 && dish.spice_level >= 4);
      assert.equal(blockReason(profile, restaurant, dish), null);
      assert.equal(dish.eta_minutes, etaMinutes(restaurant, profile, dish.prep_minutes));
      assert.ok(dish.eta_minutes <= 30);
    }
  }
  assert.ok(result.restaurants.some((entry: { id: string }) => entry.id === 'R085'));
  for (const filter of ['city=Pune', 'query=Spice+House+7', 'max_eta_minutes=0', 'max_distance_km=0', 'min_rating=5']) {
    const result = await success(await request('/api/restaurants?budget=1000&' + filter, 'GET', undefined, headers));
    assert.equal(result.total, 0);
  }
  const all = await success(await request('/api/restaurants?budget=1000&limit=20', 'GET', undefined, headers));
  assert.ok(all.total > 1 && all.total <= 20);
  assert.ok(all.restaurants.every((entry: { is_open: boolean }) => entry.is_open));
  const sorted = [...all.restaurants].sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.id.localeCompare(b.id));
  assert.deepEqual(all.restaurants, sorted);
  for (const page of [1, 2, 100]) {
    const current = await success(await request('/api/restaurants?budget=1000&limit=1&page=' + page, 'GET', undefined, headers));
    assert.deepEqual(current, { restaurants: sorted.slice(page - 1, page), total: all.total, page, limit: 1 });
  }
  for (const invalid of ['page=0', 'page=101', 'limit=21', 'min_rating=5.1', 'exclude_allergens=unlisted', 'limit=1&limit=2']) {
    await expectError(await request('/api/restaurants?' + invalid, 'GET', undefined, headers), 400, 'INVALID_INPUT');
  }
});

test('menu preserves duplicate IDs and spice zero while narrowing saved diet and allergens', async () => {
  const veg = await issue({ ...baseProfile, budget: undefined });
  const duplicates = await success(await request('/api/restaurants/R001/menu?dish_name=RAVA+UPMA', 'GET', undefined, veg));
  assert.ok(duplicates.dishes.some((dish: { id: string }) => dish.id === 'D0003'));
  assert.ok(duplicates.dishes.some((dish: { id: string }) => dish.id === 'D0004'));
  const narrower = await success(await request('/api/restaurants/R001/menu?dish_name=RAVA+UPMA&max_price=300', 'GET', undefined, veg));
  assert.ok(narrower.dishes.some((dish: { id: string }) => dish.id === 'D0004'));
  assert.ok(!narrower.dishes.some((dish: { id: string }) => dish.id === 'D0003'));

  const unrestricted = await issue({ ...baseProfile, diet: 'nonveg', allergens: [], budget: undefined });
  const zero = await success(await request('/api/restaurants/R007/menu?dish_name=peanut+chikki&min_spice=0', 'GET', undefined, unrestricted));
  assert.ok(zero.dishes.some((dish: { id: string, spice_level: number }) => dish.id === 'D0156' && dish.spice_level === 0));
  assert.ok(!Object.hasOwn(zero.restaurant, 'description'));
  const narrowed = await success(await request('/api/restaurants/R007/menu?dish_name=peanut+chikki&exclude_allergens=groundnuts', 'GET', undefined, unrestricted));
  assert.deepEqual(narrowed.dishes, []);
  const saved = await success(await request('/api/restaurants?query=Dosa+Junction+7&dish_name=peanut+chikki&diet=nonveg&budget=999', 'GET', undefined, veg));
  assert.deepEqual(saved.restaurants, []);

  for (const diet of ['jain', 'eggetarian'] as const) {
    const profile = await issue({ ...baseProfile, diet, allergens: ['gluten'], budget: undefined });
    const result = await success(await request('/api/restaurants?diet=nonveg&limit=20', 'GET', undefined, profile));
    const eligible = result.restaurants.flatMap((entry: { dishes: typeof dishes }) => entry.dishes) as typeof dishes;
    assert.ok(eligible.length > 0);
    assert.ok(eligible.every(dish => !dish.allergens.includes('gluten') && dish.veg_type !== 'nonveg'));
    if (diet === 'jain') assert.ok(eligible.every(dish => dish.jain_friendly && dish.veg_type === 'veg'));
    if (diet === 'eggetarian') assert.ok(eligible.some(dish => dish.veg_type === 'egg'));
  }
});

test('safe discovery projects all eight injected restaurant records and covers catalogue gaps', async () => {
  const clientByCity = new Map<string, Awaited<ReturnType<typeof issue>>>();
  for (const restaurant of restaurants.filter(row => ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'].includes(row.id))) {
    let headers = clientByCity.get(restaurant.city);
    if (!headers) {
      const city = restaurant.city as ProfileInput['city'];
      headers = await issue({ city, diet: 'nonveg', allergens: [] });
      clientByCity.set(city, headers);
    }
    const query = '/api/restaurants?restaurant_name=' + encodeURIComponent(restaurant.name);
    const result = await success(await request(query, 'GET', undefined, headers));
    assert.equal(JSON.stringify(result).includes(restaurant.description), false);
    const found = result.restaurants.find((entry: { id: string }) => entry.id === restaurant.id);
    assert.equal(Boolean(found), restaurant.is_open);
    if (found) assert.ok(!Object.hasOwn(found, 'description'));
  }
  for (const city of ['Delhi', 'Pune'] as const) {
    const headers = clientByCity.get(city) ?? await issue({ city, diet: 'nonveg', allergens: [] });
    assert.equal((await success(await request('/api/restaurants?dish_name=biryani', 'GET', undefined, headers))).total, 0);
  }
  for (const city of ['Bengaluru', 'Mumbai', 'Hyderabad', 'Chennai', 'Pune'] as const) {
    const headers = await issue({ city, diet: 'veg', allergens: ['soya'] });
    assert.equal((await success(await request('/api/restaurants?cuisine=Chinese', 'GET', undefined, headers))).total, 0);
  }
});

test('cart totals, ownership, mutations and versions are authoritative', async () => {
  const first = await issue({ ...baseProfile, budget: 1000 });
  const second = await issue();
  const other = await success(await request('/api/me', 'GET', undefined, second));
  await expectError(await request('/api/restaurants'), 401, 'UNAUTHENTICATED');
  await expectError(await request('/api/cart'), 401, 'UNAUTHENTICATED');
  await expectError(await request('/api/cart', 'GET', undefined, { Authorization: 'Bearer invalid' }), 401, 'UNAUTHENTICATED');
  await expectError(await cartAdd(csrf, 'D2114', 1), 401, 'UNAUTHENTICATED');
  const empty = await success(await request('/api/cart', 'GET', undefined, first));
  assert.deepEqual(empty, { id: null, version: 0, items: [], total: 0, budget: 1000, warnings: [] });
  for (const injection of [{ price: 1 }, { user_id: other.id }, { total: 0 }]) {
    await expectError(await request('/api/cart/items', 'POST', { dish_id: 'D2114', quantity: 1, ...injection }, first), 400, 'INVALID_INPUT');
  }
  const firstAdd = await success(await cartAdd(first, 'D2114', 1));
  assert.equal(firstAdd.total, 272);
  assert.equal(firstAdd.items[0].line_total, 272);
  assert.equal(firstAdd.version, 1);
  assert.equal(firstAdd.eta_minutes, 20);
  const repeated = await success(await cartAdd(first, 'D2114', 1));
  assert.deepEqual([repeated.id, repeated.total, repeated.items.length, repeated.items[0].quantity, repeated.version],
    [firstAdd.id, 544, 1, 2, 2]);
  const fetchedRepeated = await success(await request('/api/cart', 'GET', undefined, first));
  assert.equal(fetchedRepeated.restaurant_name, 'Sweet Corner 85');
  const { restaurant_name: _rn1, ...repeatedCore } = fetchedRepeated;
  assert.deepEqual(repeatedCore, repeated);
  assert.equal((await success(await request('/api/cart', 'GET', undefined, second))).total, 0);
  await expectError(await request('/api/cart/items/D2114', 'PATCH', { quantity: 3 }, second), 404, 'NOT_FOUND');
  await expectError(await request('/api/cart/items/D2114', 'DELETE', undefined, second), 404, 'NOT_FOUND');
  const updated = await success(await request('/api/cart/items/D2114', 'PATCH', { quantity: 3 }, first));
  assert.equal(updated.total, 816);
  assert.equal(updated.version, 3);
  assert.deepEqual(await success(await request('/api/cart/items/D2114', 'PATCH', { quantity: 3 }, first)), updated);
  await expectError(await cartAdd(first, 'D0001', 1), 409, 'CART_CONFLICT');
  const removed = await success(await request('/api/cart/items/D2114', 'DELETE', undefined, first));
  assert.equal(removed.version, 4);
  assert.deepEqual(removed.items, []);
  assert.ok(!Object.hasOwn(removed, 'restaurant_id'));
  await success(await cartAdd(first, 'D0001', 1));
  const cleared = await success(await request('/api/cart', 'DELETE', undefined, first));
  assert.equal(cleared.version, 6);
  assert.equal(cleared.total, 0);
  assert.deepEqual(await success(await request('/api/cart', 'DELETE', undefined, first)), cleared);
});

test('cart rejects invalid catalogue relationships and saved policy conflicts', async () => {
  const veg = await issue();
  await expectError(await cartAdd(veg, 'D9999', 1), 404, 'NOT_FOUND');
  await expectError(await cartAdd(veg, 'D2114', 0), 400, 'INVALID_INPUT');
  await expectError(await request('/api/cart/items', 'POST', { restaurant_id: 'R001', dish_id: 'D2114', quantity: 1 }, veg), 422, 'MENU_MISMATCH');
  await expectError(await cartAdd(veg, 'D0156', 1, 9999), 422, 'ALLERGEN_CONFLICT');
  const pickDish = (predicate: (dish: (typeof dishes)[number], restaurant: (typeof restaurants)[number]) => boolean) =>
    dishes.find(dish => predicate(dish, restaurants.find(r => r.id === dish.restaurant_id)!))!.id;
  await expectError(await cartAdd(veg, pickDish((d, r) => r.city === 'Bengaluru' && r.is_open && d.veg_type === 'nonveg'), 1, 9999), 422, 'DIET_CONFLICT');
  await expectError(await cartAdd(veg, pickDish((_d, r) => r.city === 'Bengaluru' && !r.is_open), 1, 9999), 409, 'CLOSED');
  await expectError(await cartAdd(veg, 'D1077', 1, 9999), 422, 'OUTSIDE_CITY');
  const jain = await issue({ ...baseProfile, diet: 'jain' });
  await expectError(await cartAdd(jain, 'D2114', 1), 422, 'DIET_CONFLICT');
  assert.equal((await success(await request('/api/cart', 'GET', undefined, veg))).version, 0);
});

test('explicit cart budgets persist across edits, leave the profile intact and reset when emptied', async () => {
  const first = await issue({ ...baseProfile, budget: 300 });
  await success(await cartAdd(first, 'D2114', 1));
  await expectError(await request('/api/cart/items/D2114', 'PATCH', { quantity: 2 }, first), 422, 'BUDGET_EXCEEDED');
  const raised = await success(await request('/api/cart/items/D2114', 'PATCH', { quantity: 2, budget: 600 }, first));
  assert.deepEqual([raised.total, raised.budget, raised.version], [544, 600, 2]);
  await expectError(await request('/api/cart/items/D2114', 'PATCH', { quantity: 2, budget: null }, first), 422, 'BUDGET_EXCEEDED');
  await expectError(await cartAdd(first, 'D2114', 1), 422, 'BUDGET_EXCEEDED');
  const reset = await success(await request('/api/cart/items/D2114', 'PATCH', { quantity: 1, budget: null }, first));
  assert.deepEqual([reset.total, reset.budget, reset.version], [272, 300, 3]);
  await expectError(await cartAdd(first, 'D2114', 1, 0), 422, 'BUDGET_EXCEEDED');
  const secondDish = dishes.find(dish =>
    dish.restaurant_id === 'R085' && dish.id !== 'D2114' && dish.veg_type === 'veg' && !dish.allergens.includes('peanut')
  )!;
  await expectError(await cartAdd(first, secondDish.id, 1, secondDish.price), 422, 'BUDGET_EXCEEDED');
  const combined = await success(await cartAdd(first, secondDish.id, 1, 272 + secondDish.price));
  assert.equal(combined.total, 272 + secondDish.price);
  assert.equal(combined.eta_minutes, Math.max(...combined.items.map((item: { dish: { eta_minutes: number } }) => item.dish.eta_minutes)));
  const mumbai = await issue({ ...baseProfile, city: 'Mumbai', budget: 400 });
  await expectError(await cartAdd(mumbai, 'D1077', 10), 422, 'BUDGET_EXCEEDED');
  const group = await success(await cartAdd(mumbai, 'D1077', 10, 3000));
  assert.deepEqual([group.total, group.budget], [2280, 3000]);
  const incremented = await success(await cartAdd(mumbai, 'D1077', 1));
  assert.deepEqual([incremented.total, incremented.budget], [2508, 3000]);
  assert.equal((await success(await request('/api/me', 'GET', undefined, mumbai))).profile.budget, 400);
  const empty = await success(await request('/api/cart/items/D1077', 'PATCH', { quantity: 0 }, mumbai));
  assert.deepEqual([empty.total, empty.budget], [0, 400]);
});

test('PostgreSQL serializes concurrent first adds, set/add, remove/add and clear/add', async () => {
  const first = await issue({ ...baseProfile, budget: undefined });
  const identity = await success(await request('/api/me', 'GET', undefined, first));
  const adds = await Promise.all(Array.from({ length: 8 }, () => cartAdd(first, 'D2114', 1).then(success)));
  assert.deepEqual(adds.map(cart => cart.version).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(new Set(adds.map(cart => cart.id)).size, 1);
  const persisted = await db.cart.findUniqueOrThrow({ where: { user_id: identity.id }, include: { items: true } });
  assert.equal(persisted.items.length, 1);
  assert.equal(persisted.items[0].quantity, 8);
  await assert.rejects(db.cartItem.update({
    where: { cart_id_dish_id: { cart_id: persisted.id, dish_id: 'D2114' } }, data: { quantity: 0 }
  }));
  await assert.rejects(db.cartItem.create({
    data: { cart_id: persisted.id, restaurant_id: 'R085', dish_id: 'D0001', quantity: 1 }
  }));
  const set = request('/api/cart/items/D2114', 'PATCH', { quantity: 5 }, first).then(success);
  const increment = cartAdd(first, 'D2114', 2).then(success);
  const [setResult, addResult] = await Promise.all([set, increment]);
  const current = await success(await request('/api/cart', 'GET', undefined, first));
  assert.equal(current.version, 10);
  assert.equal(current.items[0].quantity, setResult.version > addResult.version ? 5 : 7);

  for (const [path, method] of [['/api/cart/items/D2114', 'DELETE'], ['/api/cart', 'DELETE']]) {
    if ((await success(await request('/api/cart', 'GET', undefined, first))).total === 0) {
      await success(await cartAdd(first, 'D2114', 1));
    }
    const [deletion, addition] = await Promise.all([
      request(path, method, undefined, first).then(success), cartAdd(first, 'D2114', 1).then(success)
    ]);
    const snapshot = await success(await request('/api/cart', 'GET', undefined, first));
    assert.equal(snapshot.version, Math.max(deletion.version, addition.version));
    assert.equal(snapshot.total, deletion.version > addition.version ? 0 : 272);
  }
});

test('a racing cart add waits for a profile writer and uses its committed restrictions', async () => {
  const headers = await issue({ ...baseProfile, allergens: [], budget: undefined });
  const identity = await success(await request('/api/me', 'GET', undefined, headers));
  await success(await cartAdd(headers, 'D0156', 2));
  let signalLocked!: () => void;
  let release!: () => void;
  const locked = new Promise<void>(resolve => { signalLocked = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const profileWrite = withUserWrite(db, identity.id, async tx => {
    await tx.profile.update({ where: { user_id: identity.id }, data: { allergens: ['peanut'] } });
    signalLocked();
    await gate;
  });
  await Promise.race([locked, profileWrite]);
  const addition = cartAdd(headers, 'D0156', 1);
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 40 && !waiting; attempt++) {
      const [row] = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks JOIN pg_stat_activity USING (pid)
          WHERE locktype = 'advisory' AND NOT granted AND datname = current_database()
        ) AS waiting`;
      waiting = row.waiting;
      if (!waiting) await delay(20);
    }
    assert.ok(waiting, 'Cart write should wait on the profile transaction');
  } finally {
    release();
    await profileWrite;
  }
  await expectError(await addition, 422, 'ALLERGEN_CONFLICT');
  const warned = await success(await request('/api/cart', 'GET', undefined, headers));
  assert.equal(warned.version, 1);
  assert.equal(warned.warnings[0].code, 'ALLERGEN_CONFLICT');
  await expectError(await request('/api/cart/items/D0156', 'PATCH', { quantity: 3 }, headers), 422, 'ALLERGEN_CONFLICT');
  const reduced = await success(await request('/api/cart/items/D0156', 'PATCH', { quantity: 1 }, headers));
  assert.equal(reduced.total, 223);
  assert.equal(reduced.warnings[0].code, 'ALLERGEN_CONFLICT');
  assert.deepEqual((await success(await request('/api/cart', 'DELETE', undefined, headers))).warnings, []);
});

function checkoutRequest(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) {
  return request(path, method, body, headers, checkoutApi.origin);
}

function preview(headers: Record<string, string>) {
  return checkoutRequest('/api/cart/preview', 'POST', {}, headers);
}

function place(headers: Record<string, string>, confirmation_id: string) {
  return checkoutRequest('/api/orders', 'POST', { confirmation_id }, headers);
}

async function atStatus(response: Response, status: number) {
  assert.equal(response.status, status);
  return response.json();
}

async function checkoutFixture(profile: ProfileInput = baseProfile, dish = 'D2114', quantity = 1, budget?: number) {
  checkoutNow = checkoutEpoch;
  const headers = await issue(profile, checkoutRequest);
  const cart = await success(await cartAdd(headers, dish, quantity, budget));
  const identity = await success(await checkoutRequest('/api/me', 'GET', undefined, headers));
  return { headers, cart, userId: identity.id as string };
}

test('checkout preview binds a unique digest and placement preserves authoritative snapshots', async () => {
  const { headers, cart, userId } = await checkoutFixture();
  const other = await issue(baseProfile, checkoutRequest);
  await expectError(await preview(csrf), 401, 'UNAUTHENTICATED');
  await expectError(await preview(other), 409, 'EMPTY_CART');
  await expectError(await checkoutRequest('/api/cart/preview', 'POST', { total: 1 }, headers), 400, 'INVALID_INPUT');
  const first = await success(await preview(headers));
  const second = await success(await preview(headers));
  assert.ok(first.confirmation_id !== second.confirmation_id);
  assert.equal(first.expires_at, new Date(checkoutEpoch + 300_000).toISOString());
  assert.equal(first.address, 'Bengaluru city point (simulated)');
  assert.equal(first.confirmations_required, 1);
  assert.deepEqual(first.cart, cart);
  const stored = await db.checkoutConfirmation.findUniqueOrThrow({
    where: { digest: createHash('sha256').update(first.confirmation_id).digest('hex') }
  });
  assert.ok(stored.digest !== first.confirmation_id);
  assert.equal(stored.consumed_at, null);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  await expectError(await checkoutRequest('/api/orders', 'POST', {}, headers), 400, 'INVALID_INPUT');
  await expectError(await place(headers, 'A'.repeat(43)), 404, 'NOT_FOUND');
  await expectError(await place(other, first.confirmation_id), 404, 'NOT_FOUND');
  const order = await atStatus(await place(headers, first.confirmation_id), 201);
  assert.deepEqual([order.total, order.status, order.eta_minutes], [272, 'PLACED', 20]);
  assert.deepEqual(order.items, [{
    dish_id: 'D2114', name: cart.items[0].dish.name, unit_price: 272, quantity: 1, line_total: 272
  }]);
  assert.deepEqual(order.events, [{ status: 'PLACED', occurred_at: new Date(checkoutEpoch).toISOString() }]);
  assert.equal((await db.checkoutConfirmation.findUniqueOrThrow({ where: { digest: stored.digest } })).consumed_at?.getTime(), checkoutEpoch);
  const empty = await success(await checkoutRequest('/api/cart', 'GET', undefined, headers));
  assert.deepEqual([empty.id, empty.version, empty.total], [cart.id, cart.version + 1, 0]);
  await expectError(await place(headers, first.confirmation_id), 409, 'PREVIEW_USED');
  await expectError(await place(headers, second.confirmation_id), 409, 'PREVIEW_STALE');
  const orderPath = '/api/orders/' + order.id;
  await expectError(await checkoutRequest(orderPath), 401, 'UNAUTHENTICATED');
  await expectError(await checkoutRequest(orderPath, 'GET', undefined, other), 404, 'NOT_FOUND');
  await expectError(await checkoutRequest(orderPath + '/cancel', 'POST', undefined, other), 404, 'NOT_FOUND');
  await expectError(await checkoutRequest('/api/orders/' + randomUUID(), 'GET', undefined, headers), 404, 'NOT_FOUND');
  await assert.rejects(db.orderItem.update({
    where: { order_id_dish_id: { order_id: order.id, dish_id: 'D2114' } }, data: { unit_price: 1 }
  }));
  await db.dish.update({ where: { id: 'D2114' }, data: { price: 273, name: 'Temporary fixture name' } });
  try {
    assert.deepEqual(await success(await checkoutRequest(orderPath, 'GET', undefined, headers)), order);
  } finally {
    await db.dish.update({ where: { id: 'D2114' }, data: { price: 272, name: cart.items[0].dish.name } });
  }
  assert.ok(!logs.some(line => line.includes(first.confirmation_id) || line.includes(second.confirmation_id)));
});

test('expired and restored cart or profile state cannot reactivate a preview', async () => {
  const { headers, userId } = await checkoutFixture();
  const expired = await success(await preview(headers));
  checkoutNow += 300_000;
  await expectError(await place(headers, expired.confirmation_id), 409, 'PREVIEW_EXPIRED');
  const beforeQuantity = await success(await preview(headers));
  await success(await checkoutRequest('/api/cart/items/D2114', 'PATCH', { quantity: 2, budget: 600 }, headers));
  await expectError(await place(headers, beforeQuantity.confirmation_id), 409, 'PREVIEW_STALE');
  await success(await checkoutRequest('/api/cart/items/D2114', 'PATCH', { quantity: 1, budget: null }, headers));
  await expectError(await place(headers, beforeQuantity.confirmation_id), 409, 'PREVIEW_STALE');
  const beforeClear = await success(await preview(headers));
  await success(await checkoutRequest('/api/cart', 'DELETE', undefined, headers));
  await success(await cartAdd(headers, 'D2114', 1));
  await expectError(await place(headers, beforeClear.confirmation_id), 409, 'PREVIEW_STALE');
  const beforeAddress = await success(await preview(headers));
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { address: 'New test address' }, headers));
  await expectError(await place(headers, beforeAddress.confirmation_id), 409, 'PREVIEW_STALE');
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { address: null }, headers));
  await expectError(await place(headers, beforeAddress.confirmation_id), 409, 'PREVIEW_STALE');
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
});

test('restoring catalogue prices and availability does not reactivate an approval', async () => {
  const { headers, userId } = await checkoutFixture();
  const priced = await success(await preview(headers));
  await db.dish.update({ where: { id: 'D2114' }, data: { price: 273 } });
  await db.dish.update({ where: { id: 'D2114' }, data: { price: 272 } });
  await expectError(await place(headers, priced.confirmation_id), 409, 'PREVIEW_STALE');

  const opened = await success(await preview(headers));
  await db.restaurant.update({ where: { id: 'R085' }, data: { is_open: false } });
  await db.restaurant.update({ where: { id: 'R085' }, data: { is_open: true } });
  await expectError(await place(headers, opened.confirmation_id), 409, 'PREVIEW_STALE');
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
});

test('a final approval replay provides an order reference to its owner only', async () => {
  const { headers, userId } = await checkoutFixture();
  const other = await issue(baseProfile, checkoutRequest);
  const approval = await success(await preview(headers));
  const placed = await atStatus(await place(headers, approval.confirmation_id), 201);
  checkoutNow += 300_000;
  const replay = await expectError(await place(headers, approval.confirmation_id), 409, 'PREVIEW_USED');
  assert.deepEqual(replay.error.details, { order_id: placed.id });
  const foreign = await expectError(await place(other, approval.confirmation_id), 404, 'NOT_FOUND');
  assert.deepEqual(foreign, await expectError(await place(other, '_'.repeat(43)), 404, 'NOT_FOUND'));
  assert.equal(await db.order.count({ where: { user_id: userId } }), 1);
});

async function assertWaitingForLock(event: 'advisory' | 'transactionid') {
  for (let attempt = 0; attempt < 75; attempt++) {
    const [row] = await db.$queryRaw<{ waiting: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = ${event}
      ) AS waiting`;
    if (row.waiting) return;
    await delay(20);
  }
  assert.fail('Expected PostgreSQL to report a waiting checkout lock: ' + event);
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

test('an approval that expires while queued for the user lock cannot place', async () => {
  const { headers, userId, cart } = await checkoutFixture();
  const approval = await success(await preview(headers));
  checkoutNow += 299_999;
  const locked = latch();
  const release = latch();
  const holder = withUserWrite(db, userId, async () => {
    locked.resolve();
    await release.promise;
  });
  await Promise.race([locked.promise, holder]);
  const placement = place(headers, approval.confirmation_id);
  try {
    await assertWaitingForLock('advisory');
    checkoutNow++;
  } finally {
    release.resolve();
    await holder;
  }
  await expectError(await placement, 409, 'PREVIEW_EXPIRED');
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  {
    const fetched = await success(await checkoutRequest('/api/cart', 'GET', undefined, headers));
    assert.equal(typeof fetched.restaurant_name, 'string');
    const { restaurant_name: _rn, ...core } = fetched;
    assert.deepEqual(core, cart);
  }
});

test('checkout waits for a concurrent catalogue adjustment and validates the committed version', async () => {
  const { headers, userId } = await checkoutFixture();
  const approval = await success(await preview(headers));
  const locked = latch();
  const release = latch();
  const editor = db.$transaction(async tx => {
    await tx.dish.update({ where: { id: 'D2114' }, data: { price: 273 } });
    locked.resolve();
    await release.promise;
  });
  await Promise.race([locked.promise, editor]);
  const placement = place(headers, approval.confirmation_id);
  try {
    await assertWaitingForLock('transactionid');
  } finally {
    release.resolve();
    await editor;
  }
  try {
    await expectError(await placement, 409, 'PREVIEW_STALE');
    assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  } finally {
    await db.dish.update({ where: { id: 'D2114' }, data: { price: 272 } });
  }
});

test('preview and placement recheck Jain, allergens, live catalogue prices, open state and saved budget', async () => {
  const { headers, userId } = await checkoutFixture({ ...baseProfile, allergens: [] }, 'D0156');
  const dairyFreePeanutLine = await success(await preview(headers));
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { allergens: ['groundnuts'] }, headers));
  await expectError(await preview(headers), 422, 'ALLERGEN_CONFLICT');
  await expectError(await place(headers, dairyFreePeanutLine.confirmation_id), 422, 'ALLERGEN_CONFLICT');
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { allergens: [], budget: 222 }, headers));
  await expectError(await place(headers, dairyFreePeanutLine.confirmation_id), 422, 'BUDGET_EXCEEDED');
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { budget: 400 }, headers));
  const beforeCatalogue = await success(await preview(headers));
  await db.dish.update({ where: { id: 'D0156' }, data: { price: 224 } });
  try {
    await expectError(await place(headers, beforeCatalogue.confirmation_id), 409, 'PREVIEW_STALE');
  } finally {
    await db.dish.update({ where: { id: 'D0156' }, data: { price: 223 } });
  }
  await db.restaurant.update({ where: { id: 'R007' }, data: { is_open: false } });
  try {
    await expectError(await place(headers, beforeCatalogue.confirmation_id), 409, 'CLOSED');
  } finally {
    await db.restaurant.update({ where: { id: 'R007' }, data: { is_open: true } });
  }
  const jain = await checkoutFixture();
  const beforeDiet = await success(await preview(jain.headers));
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { diet: 'jain' }, jain.headers));
  await expectError(await preview(jain.headers), 422, 'DIET_CONFLICT');
  await expectError(await place(jain.headers, beforeDiet.confirmation_id), 422, 'DIET_CONFLICT');
  assert.equal(await db.order.count({ where: { user_id: { in: [userId, jain.userId] } } }), 0);
});

test('signup assigns a simulated demo address when blank, checkout still requires an address if cleared, and preserves cookie CSRF checks', async () => {
  const credentials = { email: 'checkout@example.test', password: randomUUID(), profile: baseProfile };
  const signup = await checkoutRequest('/api/auth/signup', 'POST', credentials, csrf);
  assert.equal(signup.status, 201);
  const cookie = { Cookie: cookieFrom(signup) };
  const headers = { ...cookie, ...csrf };
  const me = await success(await checkoutRequest('/api/me', 'GET', undefined, cookie));
  assert.equal(me.profile.address, 'Demo Residence, Bengaluru');
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { address: null }, headers));
  await success(await cartAdd(headers, 'D2114', 1));
  await expectError(await preview(cookie), 403, 'CSRF_REJECTED');
  await expectError(await preview(headers), 422, 'ADDRESS_REQUIRED');
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { address: 'Test apartment' }, headers));
  const approval = await success(await preview(headers));
  assert.equal(approval.address, 'Test apartment');
  await expectError(await place(cookie, approval.confirmation_id), 403, 'CSRF_REJECTED');
  const order = await atStatus(await place(headers, approval.confirmation_id), 201);
  assert.equal(order.address, 'Test apartment');
});

test('high-value first approvals serialize and only the distinct owner-bound challenge can place', async () => {
  const { headers, userId, cart } = await checkoutFixture({ ...baseProfile, city: 'Mumbai' }, 'D1077', 10, 3000);
  const other = await issue(baseProfile, checkoutRequest);
  const approval = await success(await preview(headers));
  assert.equal(approval.confirmations_required, 2);
  assert.equal(approval.cart.total, 2280);
  await expectError(await checkoutRequest('/api/orders', 'POST', {
    confirmation_id: approval.confirmation_id, high_value_confirmed: true
  }, headers), 400, 'INVALID_INPUT');
  const stages = await Promise.all([place(headers, approval.confirmation_id), place(headers, approval.confirmation_id)]);
  assert.deepEqual(stages.map(response => response.status).sort(), [202, 409]);
  const second = await atStatus(stages.find(response => response.status === 202)!, 202);
  const replay = await expectError(stages.find(response => response.status === 409)!, 409, 'PREVIEW_USED');
  assert.equal(replay.error.details, undefined);
  assert.ok(!Object.hasOwn(replay, 'confirmation_id'));
  assert.equal(second.status, 'CONFIRMATION_REQUIRED');
  assert.equal(second.approval_step, 2);
  assert.equal(second.expires_at, approval.expires_at);
  assert.ok(second.confirmation_id !== approval.confirmation_id);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
  {
    const fetched = await success(await checkoutRequest('/api/cart', 'GET', undefined, headers));
    assert.equal(typeof fetched.restaurant_name, 'string');
    const { restaurant_name: _rn, ...core } = fetched;
    assert.deepEqual(core, cart);
  }
  await expectError(await place(other, second.confirmation_id), 404, 'NOT_FOUND');
  const placed = await atStatus(await place(headers, second.confirmation_id), 201);
  assert.deepEqual([placed.total, placed.items[0].quantity, placed.budget], [2280, 10, 3000]);
  const firstRetry = await expectError(await place(headers, approval.confirmation_id), 409, 'PREVIEW_USED');
  assert.equal(firstRetry.error.details, undefined);
  const finalRetry = await expectError(await place(headers, second.confirmation_id), 409, 'PREVIEW_USED');
  assert.deepEqual(finalRetry.error.details, { order_id: placed.id });
});

test('INR 1999 and 2000 take one approval, and INR 2001 takes two', async () => {
  const below = await checkoutFixture({ ...baseProfile, city: 'Pune', budget: 2500 }, 'D0101', 8);
  await success(await cartAdd(below.headers, 'D0117', 5));
  const lower = await success(await preview(below.headers));
  assert.deepEqual([lower.cart.total, lower.confirmations_required], [1999, 1]);
  await atStatus(await place(below.headers, lower.confirmation_id), 201);

  const exact = await checkoutFixture({ ...baseProfile, city: 'Pune', budget: 2500 }, 'D0101', 10);
  await success(await cartAdd(exact.headers, 'D0112', 5));
  const equal = await success(await preview(exact.headers));
  assert.deepEqual([equal.cart.total, equal.confirmations_required], [2000, 1]);
  const order = await atStatus(await place(exact.headers, equal.confirmation_id), 201);
  assert.equal(order.items.length, 2);
  // A disposable-only price adjustment exercises the precise next rupee with an existing dish.
  const above = await checkoutFixture({ ...baseProfile, budget: 2500 });
  await db.dish.update({ where: { id: 'D2114' }, data: { price: 2001 } });
  try {
    const approval = await success(await preview(above.headers));
    assert.deepEqual([approval.cart.total, approval.confirmations_required], [2001, 2]);
    await atStatus(await place(above.headers, approval.confirmation_id), 202);
    assert.equal(await db.order.count({ where: { user_id: above.userId } }), 0);
  } finally {
    await db.dish.update({ where: { id: 'D2114' }, data: { price: 272 } });
  }
});

test('second-stage challenges share their original expiry and require unchanged checkout state', async () => {
  const { headers, userId } = await checkoutFixture({ ...baseProfile, city: 'Mumbai' }, 'D1077', 10, 3000);
  const approval = await success(await preview(headers));
  checkoutNow += 299_999;
  const next = await atStatus(await place(headers, approval.confirmation_id), 202);
  checkoutNow += 1;
  await expectError(await place(headers, next.confirmation_id), 409, 'PREVIEW_EXPIRED');
  const newPreview = await success(await preview(headers));
  const newChallenge = await atStatus(await place(headers, newPreview.confirmation_id), 202);
  await success(await checkoutRequest('/api/cart/items/D1077', 'PATCH', { quantity: 11 }, headers));
  await expectError(await place(headers, newChallenge.confirmation_id), 409, 'PREVIEW_STALE');
  const addressPreview = await success(await preview(headers));
  const addressChallenge = await atStatus(await place(headers, addressPreview.confirmation_id), 202);
  await success(await checkoutRequest('/api/me/profile', 'PATCH', { address: 'Different simulation address' }, headers));
  await expectError(await place(headers, addressChallenge.confirmation_id), 409, 'PREVIEW_STALE');
  const pricePreview = await success(await preview(headers));
  const priceChallenge = await atStatus(await place(headers, pricePreview.confirmation_id), 202);
  await db.dish.update({ where: { id: 'D1077' }, data: { price: 229 } });
  try {
    await expectError(await place(headers, priceChallenge.confirmation_id), 409, 'PREVIEW_STALE');
  } finally {
    await db.dish.update({ where: { id: 'D1077' }, data: { price: 228 } });
  }
  assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
});

test('concurrent placement from one or multiple previews commits one logical checkout', async () => {
  for (const separatePreviews of [false, true]) {
    const { headers, userId } = await checkoutFixture();
    const first = await success(await preview(headers));
    const second = separatePreviews ? await success(await preview(headers)) : first;
    const responses = await Promise.all([place(headers, first.confirmation_id), place(headers, second.confirmation_id)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    await expectError(responses.find(response => response.status === 409)!, 409, separatePreviews ? 'PREVIEW_STALE' : 'PREVIEW_USED');
    assert.equal(await db.order.count({ where: { user_id: userId } }), 1);
  }
});

test('placement races with cart and profile writers resolve in a consistent lock order', async () => {
  const { headers, userId } = await checkoutFixture({ ...baseProfile, budget: 999 });
  const approval = await success(await preview(headers));
  const [order, edit] = await Promise.all([place(headers, approval.confirmation_id), cartAdd(headers, 'D2114', 1)]);
  const updated = await success(edit);
  if (order.status === 201) {
    assert.equal((await order.json()).total, 272);
    assert.equal(updated.total, 272);
  } else {
    await expectError(order, 409, 'PREVIEW_STALE');
    assert.equal(updated.total, 544);
  }
  assert.equal(await db.order.count({ where: { user_id: userId } }), order.status === 201 ? 1 : 0);

  const jain = await checkoutFixture();
  const before = await success(await preview(jain.headers));
  const [placed, edited] = await Promise.all([
    place(jain.headers, before.confirmation_id),
    checkoutRequest('/api/me/profile', 'PATCH', { diet: 'jain' }, jain.headers)
  ]);
  assert.equal((await success(edited)).profile.diet, 'jain');
  if (placed.status === 201) {
    assert.equal((await db.order.findFirstOrThrow({ where: { user_id: jain.userId } })).diet, 'veg');
  } else {
    await expectError(placed, 422, 'DIET_CONFLICT');
    assert.equal(await db.order.count({ where: { user_id: jain.userId } }), 0);
  }
});

test('order insertion and late cart-clear failures roll back order, approval and purchased cart', async () => {
  const { headers, userId, cart } = await checkoutFixture();
  const approval = await success(await preview(headers));
  const digest = createHash('sha256').update(approval.confirmation_id).digest('hex');
  // Only this process's randomly named disposable schema is changed.
  for (const [table, check] of [['Order', 'FALSE'], ['Cart', '"restaurant_id" IS NOT NULL']]) {
    const target = '"' + schema + '"."' + table + '"';
    await db.$executeRawUnsafe('ALTER TABLE ' + target + ' ADD CONSTRAINT "checkout_test_failure" CHECK (' + check + ') NOT VALID');
    try {
      await expectError(await place(headers, approval.confirmation_id), 500, 'INTERNAL_ERROR');
      assert.equal(await db.order.count({ where: { user_id: userId } }), 0);
      {
        const fetched = await success(await checkoutRequest('/api/cart', 'GET', undefined, headers));
        assert.equal(typeof fetched.restaurant_name, 'string');
        const { restaurant_name: _rn, ...core } = fetched;
        assert.deepEqual(core, cart);
      }
      assert.equal((await db.checkoutConfirmation.findUniqueOrThrow({ where: { digest } })).consumed_at, null);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE ' + target + ' DROP CONSTRAINT "checkout_test_failure"');
    }
  }
  await atStatus(await place(headers, approval.confirmation_id), 201);
  assert.equal(await db.order.count({ where: { user_id: userId } }), 1);
});

test('tracking materializes timestamped lifecycle stages with restart-equivalent and monotonic behavior', async () => {
  const { headers, userId } = await checkoutFixture();
  const approval = await success(await preview(headers));
  const order = await atStatus(await place(headers, approval.confirmation_id), 201);
  const path = '/api/orders/' + order.id;
  for (const [offset, status] of [[1999, 'PLACED'], [2000, 'ACCEPTED'], [5000, 'PREPARING'], [2000, 'PREPARING']] as const) {
    checkoutNow = checkoutEpoch + offset;
    assert.equal((await success(await checkoutRequest(path, 'GET', undefined, headers))).status, status);
  }
  const restarted = createDb(target.href);
  try {
    checkoutNow = checkoutEpoch + 17_000;
    assert.equal((await trackOrder(restarted, userId, order.id, checkoutClock)).status, 'OUT_FOR_DELIVERY');
    checkoutNow = checkoutEpoch + 25_000;
    const delivered = await trackOrder(restarted, userId, order.id, checkoutClock);
    assert.deepEqual(delivered.events.map(event => [event.status, Date.parse(event.occurred_at) - checkoutEpoch]),
      [['PLACED', 0], ['ACCEPTED', 2000], ['PREPARING', 5000], ['OUT_FOR_DELIVERY', 17_000], ['DELIVERED', 25_000]]);
    checkoutNow = checkoutEpoch + 500;
    assert.deepEqual(await success(await checkoutRequest(path, 'GET', undefined, headers)), delivered);
    await expectError(await checkoutRequest(path + '/cancel', 'POST', undefined, headers), 409, 'CANNOT_CANCEL');
  } finally {
    await restarted.$disconnect();
  }
});

test('cancel and track serialize, cancellation is idempotent, and dispatch closes cancellation', async () => {
  const { headers } = await checkoutFixture();
  const approval = await success(await preview(headers));
  const order = await atStatus(await place(headers, approval.confirmation_id), 201);
  const path = '/api/orders/' + order.id;
  checkoutNow += 16_999;
  const [tracked, cancelled] = await Promise.all([
    checkoutRequest(path, 'GET', undefined, headers).then(success),
    checkoutRequest(path + '/cancel', 'POST', undefined, headers).then(success)
  ]);
  assert.ok(['PREPARING', 'CANCELLED'].includes(tracked.status));
  assert.equal(cancelled.status, 'CANCELLED');
  assert.deepEqual(cancelled.events.map((event: { status: string }) => event.status), ['PLACED', 'ACCEPTED', 'PREPARING', 'CANCELLED']);
  checkoutNow += 60_000;
  assert.deepEqual(await success(await checkoutRequest(path + '/cancel', 'POST', undefined, headers)), cancelled);
  assert.deepEqual(await success(await checkoutRequest(path, 'GET', undefined, headers)), cancelled);
  assert.equal((await success(await checkoutRequest('/api/cart', 'GET', undefined, headers))).total, 0);

  const later = await checkoutFixture();
  const next = await success(await preview(later.headers));
  const placed = await atStatus(await place(later.headers, next.confirmation_id), 201);
  checkoutNow += 17_000;
  const nextPath = '/api/orders/' + placed.id;
  await expectError(await checkoutRequest(nextPath + '/cancel', 'POST', undefined, later.headers), 409, 'CANNOT_CANCEL');
  checkoutNow++;
  await expectError(await checkoutRequest(nextPath + '/cancel', 'POST', undefined, later.headers), 409, 'CANNOT_CANCEL');
  checkoutNow -= 1000;
  assert.equal((await success(await checkoutRequest(nextPath, 'GET', undefined, later.headers))).status, 'OUT_FOR_DELIVERY');
});

test('concurrent tracking after an unobserved lifecycle records each due event once', async () => {
  const { headers } = await checkoutFixture();
  const approval = await success(await preview(headers));
  const placed = await atStatus(await place(headers, approval.confirmation_id), 201);
  checkoutNow += 60_000;
  const [first, second] = await Promise.all([
    checkoutRequest('/api/orders/' + placed.id, 'GET', undefined, headers).then(success),
    checkoutRequest('/api/orders/' + placed.id, 'GET', undefined, headers).then(success)
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.events.map((event: { status: string }) => event.status),
    ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  assert.equal(await db.orderEvent.count({ where: { order_id: placed.id } }), 5);
});

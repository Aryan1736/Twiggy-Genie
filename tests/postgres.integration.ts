import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue, verifyCatalogue } from '../scripts/catalogue.ts';
import { intents } from '../scripts/load.ts';
import { createApp } from '../server/app.ts';
import { readConfig } from '../server/config.ts';
import { createDb } from '../server/db.ts';
import { blockReason, canonicalAllergen } from '../server/domain/policy.ts';
import { testDatabaseTarget } from './test-database.ts';

const target = testDatabaseTarget(process.env);
const schema = 'twiggy_p1b_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);
const db = createDb(target.href);
const config = readConfig({
  DATABASE_URL: target.href, NODE_ENV: 'test', EVAL_RATE_LIMIT: '40'
});
const logs: string[] = [];
const baseProfile = { city: 'Bengaluru', diet: 'veg' as const, allergens: ['peanuts'], budget: 400 };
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
});

after(async () => {
  try {
    await api?.close();
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

function request(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return fetch(api.origin + path, {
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

async function issue(profile = baseProfile) {
  const response = await request('/api/eval/token', 'POST', profile);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['token']);
  assert.ok(typeof body.token === 'string' && /^[\w-]{43}$/.test(body.token), 'Expected an opaque token');
  return { Authorization: 'Bearer ' + body.token as string };
}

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
    await expectError(await fetch(offlineApi.origin + '/health'), 503, 'SERVICE_UNAVAILABLE');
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

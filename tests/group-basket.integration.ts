import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import type { GroupBasketSnapshot, GroupInvitationIssued, GroupSnapshot } from '../shared/group.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Group basket integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_group_basket_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);

const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');

const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const jsonHeaders = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };

let clockMs = Date.parse('2026-12-22T12:00:00.000Z');
let createdSchema = false;
let restaurantId = '';
let otherRestaurantDishId = '';
let vegCleanDish: { id: string; price: number };
let nonVegDish: { id: string; price: number };
let peanutDish: { id: string; price: number };
let nonJainVegDish: { id: string; price: number };
let listener: { url: string; close: () => Promise<void> };

async function startListener() {
  const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
  const app = createApp(db, config, () => undefined, () => new Date(clockMs));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert(bound && typeof bound !== 'string');
  config.PORT = bound.port;
  return {
    url: `http://127.0.0.1:${bound.port}`,
    close: async () => {
      app.locals.closeOrderStreams();
      await app.locals.drainChat();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  };
}

before(async () => {
  await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  createdSchema = true;
  const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const env = { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href };
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { env, stdio: 'ignore', timeout: 60_000 });
  await seedCatalogue(db, await loadCatalogue());

  // Find an open restaurant that has veg clean, nonveg, peanut, and non-jain veg dishes.
  const openRests = await db.restaurant.findMany({ where: { is_open: true }, include: { dishes: true } });
  const chosen = openRests.find(r =>
    r.dishes.some(d => d.veg_type === 'veg' && d.allergens.length === 0 && d.jain_friendly && d.price >= 50) &&
    r.dishes.some(d => d.veg_type === 'nonveg' && d.allergens.length === 0) &&
    r.dishes.some(d => d.veg_type === 'veg' && d.allergens.includes('peanut')) &&
    r.dishes.some(d => d.veg_type === 'veg' && !d.jain_friendly)
  );
  assert(chosen, 'Expected an open restaurant with diverse dish types.');
  restaurantId = chosen.id;
  const vc = chosen.dishes.find(d => d.veg_type === 'veg' && d.allergens.length === 0 && d.jain_friendly && d.price >= 50)!;
  const nv = chosen.dishes.find(d => d.veg_type === 'nonveg' && d.allergens.length === 0)!;
  const pn = chosen.dishes.find(d => d.veg_type === 'veg' && d.allergens.includes('peanut'))!;
  const nj = chosen.dishes.find(d => d.veg_type === 'veg' && !d.jain_friendly)!;
  vegCleanDish = { id: vc.id, price: vc.price };
  nonVegDish = { id: nv.id, price: nv.price };
  peanutDish = { id: pn.id, price: pn.price };
  nonJainVegDish = { id: nj.id, price: nj.price };

  const otherDish = await db.dish.findFirst({ where: { restaurant_id: { not: restaurantId } } });
  assert(otherDish);
  otherRestaurantDishId = otherDish.id;

  listener = await startListener();
});

after(async () => {
  try {
    if (listener) await listener.close();
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

async function createAccount(label: string, profile: { diet?: string; allergens?: string[]; budget?: number | null } = {}) {
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const bodyProfile: Record<string, unknown> = {
    city: 'Bengaluru',
    diet: profile.diet ?? 'veg',
    allergens: profile.allergens ?? [],
    address: '123 Private Ave'
  };
  if (profile.budget !== null) bodyProfile.budget = profile.budget ?? 5000;
  const signup = await fetch(listener.url + '/api/auth/signup', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ email, password: 'group-basket-password-123', profile: bodyProfile })
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.getSetCookie()[0].split(';', 1)[0];
  const me = await (await fetch(listener.url + '/api/me', { headers: { Cookie: cookie } })).json() as { id: string };
  return { id: me.id, email, cookie, headers: { ...jsonHeaders, Cookie: cookie } };
}

async function createGroupWithInvite(host: Awaited<ReturnType<typeof createAccount>>, budget?: number) {
  const res = await fetch(listener.url + '/api/groups', {
    method: 'POST',
    headers: host.headers,
    body: JSON.stringify({ restaurant_id: restaurantId, name: 'Basket Test', ...(budget === undefined ? {} : { budget }) })
  });
  assert.equal(res.status, 201);
  const group = await res.json() as GroupSnapshot;
  const invRes = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(invRes.status, 201);
  const inv = await invRes.json() as GroupInvitationIssued;
  return { group, token: inv.token };
}

test('collaborative contributions, independent ownership, aggregation, no-op revision and stale revision', async () => {
  const host = await createAccount('bhost', { diet: 'veg', budget: 5000 });
  const friend = await createAccount('bfriend', { diet: 'nonveg', budget: 5000 });
  const stranger = await createAccount('bstranger', { diet: 'veg', budget: 5000 });
  const { group, token } = await createGroupWithInvite(host, 5000);

  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token })
  })).status, 200);

  // Empty basket
  const emptyRes = await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: host.cookie } });
  assert.equal(emptyRes.status, 200);
  const empty = await emptyRes.json() as GroupBasketSnapshot;
  assert.equal(empty.item_count, 0);
  assert.equal(empty.checkout_ready, false);

  // Non-member cannot read or add
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: stranger.cookie } })).status, 404);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: stranger.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1 })
  })).status, 404);

  // Host adds veg dish x1, then x1 again -> x2
  const add1 = await (await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1 })
  })).json() as GroupBasketSnapshot;
  assert.equal(add1.items.length, 1);
  assert.equal(add1.items[0].quantity, 1);
  assert.equal(add1.checkout_ready, true);

  const add2 = await (await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1, expected_revision: add1.revision })
  })).json() as GroupBasketSnapshot;
  assert.equal(add2.items[0].quantity, 2);
  assert.equal(add2.revision, add1.revision + 1);

  // Stale expected_revision rejected
  const stale = await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1, expected_revision: add1.revision })
  });
  assert.equal(stale.status, 409);

  // Friend independently adds the same dish x3
  const fAdd = await (await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 3 })
  })).json() as GroupBasketSnapshot;
  assert.equal(fAdd.items.length, 2);
  assert.equal(fAdd.aggregated_items[0].total_quantity, 5);
  assert.equal(fAdd.total, vegCleanDish.price * 5);

  // Host can only edit own contribution, never friend's
  const hostLine = fAdd.items.find(i => i.user_id === host.id)!;
  const friendLine = fAdd.items.find(i => i.user_id === friend.id)!;
  assert.equal(hostLine.can_edit, false); // viewer is friend
  assert.equal(friendLine.can_edit, true);

  // Setting same quantity is a no-op (revision unchanged)
  const noopPatch = await (await fetch(listener.url + `/api/groups/${group.id}/basket/items/${vegCleanDish.id}`, {
    method: 'PATCH', headers: friend.headers, body: JSON.stringify({ quantity: 3 })
  })).json() as GroupBasketSnapshot;
  assert.equal(noopPatch.revision, fAdd.revision);

  // Wrong restaurant dish rejected
  const wrongRest = await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ dish_id: otherRestaurantDishId, quantity: 1 })
  });
  assert.equal(wrongRest.status, 422);

  // Friend clears own contributions; host's contribution remains untouched
  const cleared = await (await fetch(listener.url + `/api/groups/${group.id}/basket/clear`, {
    method: 'POST', headers: friend.headers, body: '{}'
  })).json() as GroupBasketSnapshot;
  assert.equal(cleared.items.length, 1);
  assert.equal(cleared.items[0].user_id, host.id);
  assert.equal(cleared.items[0].quantity, 2);
});

test('individual diet/allergen enforcement, privacy masking and corrective edits', async () => {
  const host = await createAccount('dhost', { diet: 'veg', allergens: [], budget: 5000 });
  const jain = await createAccount('djain', { diet: 'jain', allergens: [], budget: 5000 });
  const allergic = await createAccount('dallergy', { diet: 'veg', allergens: ['peanut'], budget: 5000 });
  const meat = await createAccount('dmeat', { diet: 'nonveg', allergens: [], budget: 5000 });
  const { group, token } = await createGroupWithInvite(host, 10000);

  for (const u of [jain, allergic, meat]) {
    assert.equal((await fetch(listener.url + '/api/groups/join', {
      method: 'POST', headers: u.headers, body: JSON.stringify({ token })
    })).status, 200);
  }

  // Non-veg allowed for meat, blocked for veg host
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: meat.headers, body: JSON.stringify({ dish_id: nonVegDish.id, quantity: 1 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: nonVegDish.id, quantity: 1 })
  })).status, 422);

  // Peanut dish blocked for allergic, non-jain blocked for jain
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: allergic.headers, body: JSON.stringify({ dish_id: peanutDish.id, quantity: 1 })
  })).status, 422);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: jain.headers, body: JSON.stringify({ dish_id: nonJainVegDish.id, quantity: 1 })
  })).status, 422);

  // Host adds peanut dish while allowed, then adds peanut allergy to profile -> invalidated
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: peanutDish.id, quantity: 1 })
  })).status, 200);
  assert.equal((await fetch(listener.url + '/api/me/profile', {
    method: 'PATCH', headers: host.headers, body: JSON.stringify({ allergens: ['peanut'] })
  })).status, 200);

  // Host sees exact ALLERGEN_CONFLICT; meat sees generic NEEDS_ATTENTION (no allergy leak!)
  const hostView = await (await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: host.cookie } })).json() as GroupBasketSnapshot;
  assert.equal(hostView.checkout_ready, false);
  assert.equal(hostView.items.find(i => i.user_id === host.id)!.issue_code, 'ALLERGEN_CONFLICT');

  const meatView = await (await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: meat.cookie } })).json() as GroupBasketSnapshot;
  assert.equal(meatView.checkout_ready, false);
  const hostItemForMeat = meatView.items.find(i => i.user_id === host.id)!;
  assert.equal(hostItemForMeat.issue_code, 'NEEDS_ATTENTION');
  assert(!JSON.stringify(meatView).includes('peanut'));
  assert(!JSON.stringify(meatView).includes('allergen'));

  // Host can remove their invalid item -> basket becomes checkout_ready again
  const afterRemove = await (await fetch(listener.url + `/api/groups/${group.id}/basket/items/${peanutDish.id}`, {
    method: 'DELETE', headers: host.headers
  })).json() as GroupBasketSnapshot;
  assert.equal(afterRemove.checkout_ready, true);
});

test('individual and combined group budgets, concurrent races, cleanup on leave/remove, and personal cart isolation', async () => {
  const unit = vegCleanDish.price;
  const host = await createAccount('bghHost', { diet: 'veg', budget: unit * 2 }); // individual cap = 2x
  const f1 = await createAccount('bghF1', { diet: 'veg', budget: unit * 5 });
  const f2 = await createAccount('bghF2', { diet: 'veg', budget: unit * 5 });
  const { group, token } = await createGroupWithInvite(host, unit * 3); // group cap = 3x

  for (const u of [f1, f2]) {
    assert.equal((await fetch(listener.url + '/api/groups/join', {
      method: 'POST', headers: u.headers, body: JSON.stringify({ token })
    })).status, 200);
  }

  // Host can add 2x (equal to individual budget), blocked on 3rd (even though group budget allows 3x)
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 2 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1 })
  })).status, 422);

  // Concurrent race: f1 and f2 both try to add 1x when only 1x remains in group budget -> EXACTLY ONE succeeds
  const [r1, r2] = await Promise.all([
    fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
      method: 'POST', headers: f1.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1 })
    }),
    fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
      method: 'POST', headers: f2.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1 })
    })
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 422]);

  const winner = r1.status === 200 ? f1 : f2;
  const afterRace = await (await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: host.cookie } })).json() as GroupBasketSnapshot;
  assert.equal(afterRace.total, unit * 3);
  assert.equal(afterRace.remaining_group_budget, 0);

  // Winner voluntarily leaves -> contributions deleted atomically; rejoin does not restore
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/leave`, {
    method: 'POST', headers: winner.headers, body: '{}'
  })).status, 200);
  const afterLeave = await (await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: host.cookie } })).json() as GroupBasketSnapshot;
  assert.equal(afterLeave.total, unit * 2);
  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: winner.headers, body: JSON.stringify({ token })
  })).status, 200);
  const afterRejoin = await (await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: host.cookie } })).json() as GroupBasketSnapshot;
  assert.equal(afterRejoin.total, unit * 2);

  // Winner adds again, host removes winner -> contributions deleted atomically
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: winner.headers, body: JSON.stringify({ dish_id: vegCleanDish.id, quantity: 1 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/members/${winner.id}/remove`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).status, 200);
  const afterRemoval = await (await fetch(listener.url + `/api/groups/${group.id}/basket`, { headers: { Cookie: host.cookie } })).json() as GroupBasketSnapshot;
  assert.equal(afterRemoval.total, unit * 2);

  // Personal carts remain completely empty and isolated
  const hostPersonal = await (await fetch(listener.url + '/api/cart', { headers: { Cookie: host.cookie } })).json() as { items: unknown[] };
  assert.equal(hostPersonal.items.length, 0);
});


test('group-scoped menu allows cross-city active participant while enforcing diet, allergens and membership', async () => {
  const host = await createAccount('menuHost', { diet: 'veg', budget: 5000 });
  const stranger = await createAccount('menuStranger', { diet: 'veg', budget: 5000 });
  // Cross-city participant (Mumbai instead of restaurant city) with peanut allergy
  const email = `cross-${randomUUID().slice(0, 8)}@example.test`;
  const signup = await fetch(listener.url + '/api/auth/signup', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      email,
      password: 'group-basket-password-123',
      profile: { city: 'Mumbai', diet: 'veg', allergens: ['peanut'], budget: 5000, address: 'Mumbai St' }
    })
  });
  assert.equal(signup.status, 201);
  const crossCookie = signup.headers.getSetCookie()[0].split(';', 1)[0];
  const crossHeaders = { ...jsonHeaders, Cookie: crossCookie };

  const { group, token } = await createGroupWithInvite(host, 5000);
  // Stranger rejected with 404
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/menu`, { headers: { Cookie: stranger.cookie } })).status, 404);

  // Cross-city participant joins and fetches group menu successfully
  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: crossHeaders, body: JSON.stringify({ token })
  })).status, 200);
  const menuRes = await fetch(listener.url + `/api/groups/${group.id}/menu`, { headers: { Cookie: crossCookie } });
  assert.equal(menuRes.status, 200);
  const menu = await menuRes.json() as { restaurant: { id: string; description?: string }; dishes: { id: string; veg_type: string; allergens: string[] }[] };
  assert.equal(menu.restaurant.id, restaurantId);
  assert.equal(menu.restaurant.description, undefined);
  assert(menu.dishes.some(d => d.id === vegCleanDish.id));
  assert(!menu.dishes.some(d => d.id === nonVegDish.id));
  assert(!menu.dishes.some(d => d.id === peanutDish.id));
});

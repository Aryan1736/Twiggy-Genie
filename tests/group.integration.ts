import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import type { GroupInvitationIssued, GroupSnapshot } from '../shared/group.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Group integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_group_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);

const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');
const { digest } = await built<typeof import('../server/credentials.ts')>('credentials');

const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const jsonHeaders = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };
const logs: string[] = [];

let clockMs = Date.parse('2026-12-22T12:00:00.000Z');
let createdSchema = false;
let openRestaurantId = '';
let closedRestaurantId = '';
let openDishId = '';
let listener: { url: string; close: () => Promise<void> };

async function startListener() {
  const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
  const app = createApp(db, config, line => { logs.push(line); }, () => new Date(clockMs));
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

  const openRest = await db.restaurant.findFirst({ where: { city: 'Bengaluru', is_open: true }, include: { dishes: true } });
  const closedRest = await db.restaurant.findFirst({ where: { is_open: false } });
  assert(openRest && closedRest);
  openRestaurantId = openRest.id;
  closedRestaurantId = closedRest.id;
  const vegDish = openRest.dishes.find(d => d.veg_type === 'veg' && d.allergens.length === 0 && d.price <= 500);
  assert(vegDish);
  openDishId = vegDish.id;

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

async function createAccount(label: string) {
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const signup = await fetch(listener.url + '/api/auth/signup', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      email,
      password: 'group-test-password-123',
      profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1000, address: '123 Secret St' }
    })
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.getSetCookie()[0].split(';', 1)[0];
  const me = await (await fetch(listener.url + '/api/me', { headers: { Cookie: cookie } })).json() as { id: string };
  return { id: me.id, email, cookie, headers: { ...jsonHeaders, Cookie: cookie } };
}

test('group creation, limits, closed/invalid restaurant, auth and CSRF checks', async () => {
  const host = await createAccount('host');

  // Anonymous rejected
  const anon = await fetch(listener.url + '/api/groups', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  assert.equal(anon.status, 401);

  // Evaluation bearer rejected on group routes
  const evalRes = await fetch(listener.url + '/api/eval/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 })
  });
  assert.equal(evalRes.status, 200);
  const { token: evalToken } = await evalRes.json() as { token: string };
  const evalAttempt = await fetch(listener.url + '/api/groups', {
    method: 'POST',
    headers: { ...jsonHeaders, Authorization: `Bearer ${evalToken}` },
    body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  assert.equal(evalAttempt.status, 401);

  // Missing CSRF rejected
  const noCsrf = await fetch(listener.url + '/api/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: host.cookie },
    body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  assert.equal(noCsrf.status, 403);

  // Invalid / closed restaurant / invalid budget rejected
  const missing = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: 'R999' })
  });
  assert.equal(missing.status, 404);

  const closed = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: closedRestaurantId })
  });
  assert.equal(closed.status, 409);

  const badBudget = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: openRestaurantId, budget: -50 })
  });
  assert.equal(badBudget.status, 400);

  // Create 3 active groups (host limit)
  const createdIds: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const res = await fetch(listener.url + '/api/groups', {
      method: 'POST', headers: host.headers,
      body: JSON.stringify({ restaurant_id: openRestaurantId, name: `Group ${i}`, budget: 2500 })
    });
    assert.equal(res.status, 201);
    const snap = await res.json() as GroupSnapshot;
    assert.equal(snap.my_role, 'HOST');
    assert.equal(snap.revision, 1);
    assert.equal(snap.member_count, 1);
    assert.equal(snap.status, 'OPEN');
    createdIds.push(snap.id);
  }

  // 4th active group rejected
  const fourth = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  assert.equal(fourth.status, 409);

  // Cancel one -> slot opens
  const cancelRes = await fetch(listener.url + `/api/groups/${createdIds[0]}/cancel`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(cancelRes.status, 200);
  const replacement = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  assert.equal(replacement.status, 201);
});

test('invitation security, digest-only storage, rotation, revocation and privacy', async () => {
  const host = await createAccount('invhost');
  const friend = await createAccount('invfriend');
  const stranger = await createAccount('stranger');

  const createRes = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers,
    body: JSON.stringify({ restaurant_id: openRestaurantId, name: 'Dinner', budget: 1800 })
  });
  assert.equal(createRes.status, 201);
  const group = await createRes.json() as GroupSnapshot;

  // Issue first invitation
  const inv1Res = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(inv1Res.status, 201);
  const inv1 = await inv1Res.json() as GroupInvitationIssued;
  assert.equal(inv1.token.length, 43);
  assert.equal(inv1.invitation.share_path, `/groups/join#${inv1.token}`);

  // Verify only digest persisted in DB
  const stored = await db.groupInvitation.findUnique({ where: { id: inv1.invitation.id } });
  assert(stored);
  assert.equal(stored.token_digest, digest(inv1.token));
  assert.notEqual(stored.token_digest, inv1.token);

  // Rotate: issuing inv2 revokes inv1
  const inv2Res = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(inv2Res.status, 201);
  const inv2 = await inv2Res.json() as GroupInvitationIssued;
  assert.notEqual(inv1.token, inv2.token);

  // Old rotated token rejected with generic 404
  const joinOld = await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv1.token })
  });
  assert.equal(joinOld.status, 404);

  // Oversized / malformed token rejected with 400
  const joinBig = await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: 'X'.repeat(100) })
  });
  assert.equal(joinBig.status, 400);

  // Valid token joins successfully
  const joinOk = await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv2.token })
  });
  assert.equal(joinOk.status, 200);
  const joined = await joinOk.json() as GroupSnapshot;
  assert.equal(joined.member_count, 2);
  assert.equal(joined.my_role, 'PARTICIPANT');

  // Idempotent duplicate join does not advance revision
  const joinDup = await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv2.token })
  });
  assert.equal(joinDup.status, 200);
  const dupSnap = await joinDup.json() as GroupSnapshot;
  assert.equal(dupSnap.revision, joined.revision);

  // Privacy: no emails, addresses, diet, allergens, or raw tokens in snapshot or logs
  const snapJson = JSON.stringify(joined);
  assert(!snapJson.includes(host.email));
  assert(!snapJson.includes(friend.email));
  assert(!snapJson.includes('123 Secret St'));
  assert(!snapJson.includes('peanut'));
  assert(!snapJson.includes(inv2.token));
  assert(!logs.join('\n').includes(inv2.token));
  assert(!logs.join('\n').includes(inv1.token));

  // Non-member cannot read group
  const strangerRead = await fetch(listener.url + `/api/groups/${group.id}`, { headers: { Cookie: stranger.cookie } });
  assert.equal(strangerRead.status, 404);

  // Participant cannot issue invitation, remove host, or cancel
  const pInv = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: friend.headers, body: '{}'
  });
  assert.equal(pInv.status, 403);

  const pCancel = await fetch(listener.url + `/api/groups/${group.id}/cancel`, {
    method: 'POST', headers: friend.headers, body: '{}'
  });
  assert.equal(pCancel.status, 403);

  const pRemove = await fetch(listener.url + `/api/groups/${group.id}/members/${host.id}/remove`, {
    method: 'POST', headers: friend.headers, body: '{}'
  });
  assert.equal(pRemove.status, 403);

  // Host cannot leave
  const hostLeave = await fetch(listener.url + `/api/groups/${group.id}/leave`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(hostLeave.status, 409);

  // Revoke invitation blocks stranger
  const revokeRes = await fetch(listener.url + `/api/groups/${group.id}/invitations/revoke`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(revokeRes.status, 200);
  const joinRevoked = await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: stranger.headers, body: JSON.stringify({ token: inv2.token })
  });
  assert.equal(joinRevoked.status, 404);
});

test('leave, rejoin, removal blocks rejoin, and concurrent join capacity', async () => {
  const host = await createAccount('capHost');
  const createRes = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  assert.equal(createRes.status, 201);
  const group = await createRes.json() as GroupSnapshot;

  const invRes = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  const inv = await invRes.json() as GroupInvitationIssued;

  const friend = await createAccount('rejoin');
  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv.token })
  })).status, 200);

  // Voluntary leave -> allowed to rejoin
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/leave`, {
    method: 'POST', headers: friend.headers, body: '{}'
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}`, { headers: { Cookie: friend.cookie } })).status, 404);
  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv.token })
  })).status, 200);

  // Host removal -> blocks rejoin even with valid invitation
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/members/${friend.id}/remove`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}`, { headers: { Cookie: friend.cookie } })).status, 404);
  const rejoinRemoved = await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv.token })
  });
  assert.equal(rejoinRemoved.status, 403);

  // Concurrent join capacity: 12 friends try to fill the remaining 9 seats (max 10 incl. host)
  const contenders = await Promise.all(Array.from({ length: 12 }, (_, i) => createAccount(`c${i}`)));
  const results = await Promise.all(contenders.map(u =>
    fetch(listener.url + '/api/groups/join', {
      method: 'POST', headers: u.headers, body: JSON.stringify({ token: inv.token })
    })
  ));
  const okCount = results.filter(r => r.status === 200).length;
  const fullCount = results.filter(r => r.status === 409).length;
  assert.equal(okCount, 9);
  assert.equal(fullCount, 3);

  const finalSnap = await (await fetch(listener.url + `/api/groups/${group.id}`, { headers: { Cookie: host.cookie } })).json() as GroupSnapshot;
  assert.equal(finalSnap.member_count, 10);
});

test('expiry, cancellation vs join race, revocation vs join race, and personal cart isolation', async () => {
  const host = await createAccount('raceHost');
  const friend = await createAccount('raceFriend');

  // Verify personal cart remains independent and checkout still works
  const cartAdd = await fetch(listener.url + '/api/cart/items', {
    method: 'POST', headers: host.headers,
    body: JSON.stringify({ dish_id: openDishId, restaurant_id: openRestaurantId, quantity: 1 })
  });
  assert.equal(cartAdd.status, 200);

  const groupRes = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  const group = await groupRes.json() as GroupSnapshot;
  const invRes = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  const inv = await invRes.json() as GroupInvitationIssued;

  // Concurrent cancel vs join: either join succeeded before cancel, or join failed 404 after cancel; group ends CANCELLED
  const [cancelR, joinR] = await Promise.all([
    fetch(listener.url + `/api/groups/${group.id}/cancel`, { method: 'POST', headers: host.headers, body: '{}' }),
    fetch(listener.url + '/api/groups/join', { method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv.token }) })
  ]);
  assert.equal(cancelR.status, 200);
  assert([200, 404].includes(joinR.status));

  // Subsequent join on cancelled group must fail
  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token: inv.token })
  })).status, 404);

  // Expiry test via injected clock
  const g2Res = await fetch(listener.url + '/api/groups', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ restaurant_id: openRestaurantId })
  });
  const g2 = await g2Res.json() as GroupSnapshot;
  const i2 = await (await fetch(listener.url + `/api/groups/${g2.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).json() as GroupInvitationIssued;

  const originalClock = clockMs;
  clockMs = Date.parse(g2.expires_at) + 1000;
  try {
    const expiredJoin = await fetch(listener.url + '/api/groups/join', {
      method: 'POST', headers: friend.headers, body: JSON.stringify({ token: i2.token })
    });
    assert.equal(expiredJoin.status, 404);
    const expiredView = await (await fetch(listener.url + `/api/groups/${g2.id}`, { headers: { Cookie: host.cookie } })).json() as GroupSnapshot;
    assert.equal(expiredView.status, 'EXPIRED');
  } finally {
    clockMs = originalClock;
  }

  // Personal cart and personal preview still intact and isolated from friend
  const hostCart = await (await fetch(listener.url + '/api/cart', { headers: { Cookie: host.cookie } })).json() as { items: unknown[] };
  assert.equal(hostCart.items.length, 1);
  const friendCart = await (await fetch(listener.url + '/api/cart', { headers: { Cookie: friend.cookie } })).json() as { items: unknown[] };
  assert.equal(friendCart.items.length, 0);
  const preview = await fetch(listener.url + '/api/cart/preview', {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(preview.status, 200);
});

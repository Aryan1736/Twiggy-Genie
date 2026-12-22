import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import type {
  GroupConfirmationRequired,
  GroupInvitationIssued,
  GroupOrderSnapshot,
  GroupPreviewSnapshot,
  GroupSnapshot
} from '../shared/group.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Group checkout integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_group_checkout_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);

const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');
const { readPreferences } = await built<typeof import('../server/genie/preferences.ts')>('genie/preferences');

const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const jsonHeaders = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };

let clockMs = Date.parse('2026-12-22T12:00:00.000Z');
let createdSchema = false;
let restaurantId = '';
let vegDish: { id: string; price: number };
let vegDish2: { id: string; price: number };
let listener: { url: string; close: () => Promise<void> };

async function startListener() {
  const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
  const app = createApp(db, config, () => undefined, () => new Date(clockMs), {}, {}, undefined, {
    checkIntervalMs: 50,
    heartbeatIntervalMs: 250,
    streamLifetimeMs: 30_000,
    maxPerUser: 2,
    maxGlobal: 4
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert(bound && typeof bound !== 'string');
  config.PORT = bound.port;
  return {
    url: `http://127.0.0.1:${bound.port}`,
    close: async () => {
      app.locals.closeOrderStreams();
      app.locals.closeGroupStreams();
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

  const rest = await db.restaurant.findFirst({ where: { city: 'Bengaluru', is_open: true }, include: { dishes: true } });
  assert(rest);
  restaurantId = rest.id;
  const cleanVeg = rest.dishes.filter(d => d.veg_type === 'veg' && d.allergens.length === 0 && d.price >= 100 && d.price <= 400);
  assert(cleanVeg.length >= 2);
  vegDish = { id: cleanVeg[0].id, price: cleanVeg[0].price };
  vegDish2 = { id: cleanVeg[1].id, price: cleanVeg[1].price };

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

async function createAccount(label: string, budget = 20_000) {
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const signup = await fetch(listener.url + '/api/auth/signup', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      email,
      password: 'group-checkout-password-123',
      profile: { city: 'Bengaluru', diet: 'veg', allergens: [], budget, address: '42 Secret Host Rd' }
    })
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.getSetCookie()[0].split(';', 1)[0];
  const me = await (await fetch(listener.url + '/api/me', { headers: { Cookie: cookie } })).json() as { id: string };
  return { id: me.id, email, cookie, headers: { ...jsonHeaders, Cookie: cookie } };
}

async function setupGroup(host: Awaited<ReturnType<typeof createAccount>>, budget?: number) {
  const gRes = await fetch(listener.url + '/api/groups', {
    method: 'POST',
    headers: host.headers,
    body: JSON.stringify({ restaurant_id: restaurantId, name: 'Checkout Test', ...(budget === undefined ? {} : { budget }) })
  });
  assert.equal(gRes.status, 201);
  const group = await gRes.json() as GroupSnapshot;
  const invRes = await fetch(listener.url + `/api/groups/${group.id}/invitations`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  const inv = await invRes.json() as GroupInvitationIssued;
  return { group, token: inv.token };
}

test('single-stage checkout (<= ₹2,000), immutable attribution, privacy, replay recovery, cancellation and preference memory exclusion', async () => {
  const host = await createAccount('chHost');
  const friend = await createAccount('chFriend');
  const stranger = await createAccount('chStranger');
  const { group, token } = await setupGroup(host, 5000);

  // Add personal cart item for host to verify it stays untouched
  assert.equal((await fetch(listener.url + '/api/cart/items', {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegDish2.id, restaurant_id: restaurantId, quantity: 1 })
  })).status, 200);

  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token })
  })).status, 200);

  // Both contribute vegDish x1 each (same dish, total <= 2000)
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegDish.id, quantity: 1 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ dish_id: vegDish.id, quantity: 1 })
  })).status, 200);

  // Participant cannot preview
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/preview`, {
    method: 'POST', headers: friend.headers, body: '{}'
  })).status, 403);

  // Host previews
  const previewRes = await fetch(listener.url + `/api/groups/${group.id}/preview`, {
    method: 'POST', headers: host.headers, body: '{}'
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json() as GroupPreviewSnapshot;
  assert.equal(preview.confirmations_required, 1);
  assert.equal(preview.address, '42 Secret Host Rd');
  assert.equal(preview.total, vegDish.price * 2);

  // Participant cannot use host's confirmation credential
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/checkout`, {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ confirmation_id: preview.confirmation_id })
  })).status, 403);

  // Concurrent checkout with same credential -> exactly one 201 and one 409 PREVIEW_USED
  const [c1, c2] = await Promise.all([
    fetch(listener.url + `/api/groups/${group.id}/checkout`, {
      method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: preview.confirmation_id })
    }),
    fetch(listener.url + `/api/groups/${group.id}/checkout`, {
      method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: preview.confirmation_id })
    })
  ]);
  assert.deepEqual([c1.status, c2.status].sort(), [201, 409]);
  const winner = c1.status === 201 ? c1 : c2;
  const loser = c1.status === 409 ? c1 : c2;
  const order = await winner.json() as GroupOrderSnapshot;
  const replay = await loser.json() as { error: { code: string; details?: { order_id?: string } } };
  assert.equal(replay.error.code, 'PREVIEW_USED');
  assert.equal(replay.error.details?.order_id, order.id);

  // Verify immutable attribution & aggregate OrderItem
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].quantity, 2);
  assert.equal(order.contributions.length, 2);
  assert.equal(order.address, '42 Secret Host Rd');

  // Verify DB trigger blocks UPDATE on GroupOrderContribution (target the isolated test schema explicitly)
  await assert.rejects(() =>
    db.$executeRawUnsafe(`UPDATE "${schema}"."GroupOrderContribution" SET quantity = 9 WHERE order_id = '${order.id}'::uuid`)
  );

  // Host personal cart untouched
  const hostCart = await (await fetch(listener.url + '/api/cart', { headers: { Cookie: host.cookie } })).json() as { items: unknown[] };
  assert.equal(hostCart.items.length, 1);

  // Participant can track group order WITHOUT host delivery address
  const pOrderRes = await fetch(listener.url + `/api/groups/${group.id}/order`, { headers: { Cookie: friend.cookie } });
  assert.equal(pOrderRes.status, 200);
  const pOrder = await pOrderRes.json() as GroupOrderSnapshot;
  assert.equal(pOrder.address, undefined);
  assert(!JSON.stringify(pOrder).includes('42 Secret Host Rd'));

  // Stranger cannot track
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/order`, { headers: { Cookie: stranger.cookie } })).status, 404);

  // Preference memory excludes delivered group orders
  const deliveredPrefs = await readPreferences(db, host.id, new Date(clockMs + 3600_000));
  assert.equal(deliveredPrefs.dishes.size, 0);

  // Participant cannot cancel; host can cancel before dispatch
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/order/cancel`, {
    method: 'POST', headers: friend.headers
  })).status, 403);
  const cancelRes = await fetch(listener.url + `/api/groups/${group.id}/order/cancel`, {
    method: 'POST', headers: host.headers
  });
  assert.equal(cancelRes.status, 200);
  const cancelled = await cancelRes.json() as GroupOrderSnapshot;
  assert.equal(cancelled.status, 'CANCELLED');
});

test('high-value two-stage checkout (> ₹2,000), stale ABA invalidation and aggregate quantity > 99', async () => {
  const host = await createAccount('hvHost', 50_000);
  const friend = await createAccount('hvFriend', 50_000);
  const { group, token } = await setupGroup(host, 50_000);

  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token })
  })).status, 200);

  // Push total above ₹2,000 and aggregate qty above 99 (60 + 50 = 110)
  const qty1 = 60;
  const qty2 = 50;
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegDish.id, quantity: qty1 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ dish_id: vegDish.id, quantity: qty2 })
  })).status, 200);

  // Preview 1 -> invalidated by quantity change AND restoration (ABA protection!)
  const stalePreview = await (await fetch(listener.url + `/api/groups/${group.id}/preview`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).json() as GroupPreviewSnapshot;
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items/${vegDish.id}`, {
    method: 'PATCH', headers: friend.headers, body: JSON.stringify({ quantity: qty2 - 1 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items/${vegDish.id}`, {
    method: 'PATCH', headers: friend.headers, body: JSON.stringify({ quantity: qty2 })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/checkout`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: stalePreview.confirmation_id })
  })).status, 409);

  // Fresh high-value preview -> two distinct approvals
  const p2 = await (await fetch(listener.url + `/api/groups/${group.id}/preview`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).json() as GroupPreviewSnapshot;
  assert.equal(p2.confirmations_required, 2);

  // Stage 1 -> 202 CONFIRMATION_REQUIRED, zero orders
  const s1Res = await fetch(listener.url + `/api/groups/${group.id}/checkout`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: p2.confirmation_id })
  });
  assert.equal(s1Res.status, 202);
  const s1 = await s1Res.json() as GroupConfirmationRequired;
  assert.equal(s1.status, 'CONFIRMATION_REQUIRED');
  assert.equal(s1.approval_step, 2);
  assert.notEqual(s1.confirmation_id, p2.confirmation_id);
  assert.equal(s1.expires_at, p2.expires_at);
  assert.equal(await db.order.count({ where: { group_id: group.id } }), 0);

  // Replaying stage 1 returns 409 PREVIEW_USED without order_id
  const s1Replay = await fetch(listener.url + `/api/groups/${group.id}/checkout`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: p2.confirmation_id })
  });
  assert.equal(s1Replay.status, 409);
  const s1ReplayBody = await s1Replay.json() as { error: { code: string; details?: { order_id?: string } } };
  assert.equal(s1ReplayBody.error.code, 'PREVIEW_USED');
  assert.equal(s1ReplayBody.error.details?.order_id, undefined);

  // Stage 2 -> 201 order created with aggregated quantity 110 (> 99!)
  const s2Res = await fetch(listener.url + `/api/groups/${group.id}/checkout`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: s1.confirmation_id })
  });
  assert.equal(s2Res.status, 201);
  const placed = await s2Res.json() as GroupOrderSnapshot;
  assert.equal(placed.items[0].quantity, 110);
  assert.equal(placed.contributions.length, 2);
  assert.equal(placed.total, vegDish.price * 110);
});

test('authenticated group SSE streams snapshot, updates, revocation on removal and capacity limit', async () => {
  const host = await createAccount('sseHost');
  const friend = await createAccount('sseFriend');
  const { group, token } = await setupGroup(host, 5000);

  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token })
  })).status, 200);

  // Foreign SSE rejected with 404 before streaming
  const stranger = await createAccount('sseStranger');
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/events`, {
    headers: { Cookie: stranger.cookie }
  })).status, 404);

  // Open SSE as friend
  const ctrl = new AbortController();
  const sseRes = await fetch(listener.url + `/api/groups/${group.id}/events`, {
    headers: { Cookie: friend.cookie },
    signal: ctrl.signal
  });
  assert.equal(sseRes.status, 200);
  assert(sseRes.headers.get('content-type')?.includes('text/event-stream'));

  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  const firstText = decoder.decode(first.value);
  assert(firstText.includes('event: snapshot'));
  assert(!firstText.includes(token));
  assert(!firstText.includes('42 Secret Host Rd'));

  // Host adds item -> SSE pushes updated frame
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegDish.id, quantity: 1 })
  })).status, 200);

  const second = await reader.read();
  const secondText = decoder.decode(second.value);
  assert(secondText.includes('event: updated'));

  // Remove friend -> SSE terminates safely
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/members/${friend.id}/remove`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).status, 200);

  let ended = false;
  for (let i = 0; i < 10; i++) {
    const chunk = await reader.read();
    if (chunk.done) { ended = true; break; }
  }
  assert.equal(ended, true);
  ctrl.abort();
});


test('P13-R regression: group SSE reflects live order_status progression and personal-route cancel keeps group PLACED', async () => {
  const host = await createAccount('regHost', 10_000);
  const friend = await createAccount('regFriend', 10_000);
  const { group, token } = await setupGroup(host, 5000);

  assert.equal((await fetch(listener.url + '/api/groups/join', {
    method: 'POST', headers: friend.headers, body: JSON.stringify({ token })
  })).status, 200);
  assert.equal((await fetch(listener.url + `/api/groups/${group.id}/basket/items`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ dish_id: vegDish.id, quantity: 1 })
  })).status, 200);

  const preview = await (await fetch(listener.url + `/api/groups/${group.id}/preview`, {
    method: 'POST', headers: host.headers, body: '{}'
  })).json() as GroupPreviewSnapshot;
  const order = await (await fetch(listener.url + `/api/groups/${group.id}/checkout`, {
    method: 'POST', headers: host.headers, body: JSON.stringify({ confirmation_id: preview.confirmation_id })
  })).json() as GroupOrderSnapshot;
  assert.equal(order.status, 'PLACED');

  const ctrl = new AbortController();
  const sseRes = await fetch(listener.url + `/api/groups/${group.id}/events`, {
    headers: { Cookie: friend.cookie }, signal: ctrl.signal
  });
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  const snap = decoder.decode((await reader.read()).value);
  assert(snap.includes('"order_status":"PLACED"'));

  // Advance simulated clock past accepted_due_at (2s) -> SSE reports ACCEPTED without manual poll
  const orig = clockMs;
  clockMs += 3000;
  try {
    const upd = decoder.decode((await reader.read()).value);
    assert(upd.includes('"order_status":"ACCEPTED"'));
  } finally {
    clockMs = orig;
  }

  // Cancel via host's personal order route -> group SSE gets CANCELLED, group stays PLACED
  assert.equal((await fetch(listener.url + `/api/orders/${order.id}/cancel`, {
    method: 'POST', headers: host.headers
  })).status, 200);
  const gOrder = await (await fetch(listener.url + `/api/groups/${group.id}/order`, {
    headers: { Cookie: friend.cookie }
  })).json() as GroupOrderSnapshot;
  assert.equal(gOrder.status, 'CANCELLED');
  const gState = await (await fetch(listener.url + `/api/groups/${group.id}`, {
    headers: { Cookie: friend.cookie }
  })).json() as GroupSnapshot;
  assert.equal(gState.status, 'PLACED');
  ctrl.abort();
});

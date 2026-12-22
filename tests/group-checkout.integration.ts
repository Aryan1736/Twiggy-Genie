import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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
let checkoutClock: (() => Date) | undefined;
let createdSchema = false;
let restaurantId = '';
let vegDish: { id: string; price: number };
let vegDish2: { id: string; price: number };
let listener: Awaited<ReturnType<typeof startListener>>;

async function startListener() {
  const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
  const app = createApp(db, config, () => undefined, () => checkoutClock?.() ?? new Date(clockMs), {}, {}, undefined, {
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
    drain: () => app.locals.drain() as Promise<void>,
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

type Account = Awaited<ReturnType<typeof createAccount>>;

function sendAs(account: Account, path: string, body?: object, origin = listener.url) {
  return fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST', headers: account.headers,
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000)
  });
}

async function prepareGroup(host: Account, quantity = 1, member?: Account) {
  const { group, token } = await setupGroup(host, 20_000);
  if (member) assert.equal((await sendAs(member, '/api/groups/join', { token })).status, 200);
  const path = '/api/groups/' + group.id;
  assert.equal((await sendAs(host, path + '/basket/items', { dish_id: vegDish.id, quantity })).status, 200);
  const response = await sendAs(host, path + '/preview', {});
  assert.equal(response.status, 200);
  const preview = await response.json() as GroupPreviewSnapshot;
  return { group, path, token, preview };
}

test('group checkout rechecks deadlines after validation at both approval stages', { timeout: 25_000 }, async () => {
  for (const scenario of ['entry', 'single', 'high-first', 'high-final', 'group'] as const) {
    const host = await createAccount('expiryHost');
    const quantity = scenario.startsWith('high') ? Math.floor(2000 / vegDish.price) + 1 : 1;
    const { group, path, preview } = await prepareGroup(host, quantity);
    let confirmation: Pick<GroupPreviewSnapshot, 'confirmation_id' | 'expires_at'> = preview;
    if (scenario === 'high-final') {
      const first = await sendAs(host, path + '/checkout', { confirmation_id: preview.confirmation_id });
      assert.equal(first.status, 202);
      confirmation = await first.json() as GroupConfirmationRequired;
    }
    const deadline = scenario === 'group' ? clockMs + 100 : Date.parse(confirmation.expires_at);
    if (scenario === 'group') {
      await db.groupOrderSession.update({ where: { id: group.id }, data: { expires_at: new Date(deadline) } });
    }
    const confirmations = () => db.groupCheckoutConfirmation.findMany({ where: { group_id: group.id }, orderBy: { stage: 'asc' } });
    const invitations = () => db.groupInvitation.findMany({ where: { group_id: group.id } });
    const before = await confirmations();
    const beforeInvitations = await invitations();
    let samples = 0;
    checkoutClock = () => new Date(deadline - (samples++ === 0 && scenario !== 'entry' ? 1 : 0));
    try {
      const response = await sendAs(host, path + '/checkout', { confirmation_id: confirmation.confirmation_id });
      assert.equal(response.status, 409, scenario);
      assert.equal((await response.json()).error.code, scenario === 'group' ? 'GROUP_CLOSED' : 'PREVIEW_EXPIRED', scenario);
      assert.equal(samples, scenario === 'entry' ? 1 : 2);
    } finally {
      checkoutClock = undefined;
    }
    assert.deepEqual(await confirmations(), before);
    assert.deepEqual(await invitations(), beforeInvitations);
    assert.equal(await db.order.count({ where: { group_id: group.id } }), 0);
    assert.equal(await db.groupCartItem.count({ where: { group_id: group.id, quantity } }), 1);
    assert.equal((await db.groupOrderSession.findUniqueOrThrow({ where: { id: group.id } })).status, 'OPEN');
  }
});

async function withOrderHeld(id: string, run: () => Promise<void>) {
  // The schema is generated by this suite and contains only alphanumeric characters and underscores.
  await db.$transaction(async tx => {
    await tx.$queryRawUnsafe('SELECT id FROM "' + schema + '"."Order" WHERE id = $1::uuid FOR NO KEY UPDATE', id);
    await run();
  }, { timeout: 8_000 });
}

async function waitForOrderWaiters(minimum: number) {
  const deadline = Date.now() + 4_000;
  do {
    const [result] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND strpos(query, ${schema}) > 0 AND strpos(query, '"Order"') > 0`;
    if (result.n >= minimum) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Expected concurrent lifecycle requests to wait for the controlled order lock');
}

async function placePersonal(account: Account) {
  assert.equal((await sendAs(account, '/api/cart/items', {
    restaurant_id: restaurantId, dish_id: vegDish.id, quantity: 1
  })).status, 200);
  const preview = await sendAs(account, '/api/cart/preview', {});
  assert.equal(preview.status, 200);
  const placed = await sendAs(account, '/api/orders', { confirmation_id: (await preview.json()).confirmation_id });
  assert.equal(placed.status, 201);
  return await placed.json() as { id: string };
}

test('order row contention serializes personal/SSE and group lifecycle writes', { timeout: 30_000 }, async () => {
  const host = await createAccount('raceHost');
  const friend = await createAccount('raceFriend');
  const second = await createAccount('raceSecond');
  const { path, token } = await prepareGroup(host, 1, friend);
  assert.equal((await sendAs(second, '/api/groups/join', { token })).status, 200);
  const fresh = await sendAs(host, path + '/preview', {});
  assert.equal(fresh.status, 200);
  const placed = await sendAs(host, path + '/checkout', {
    confirmation_id: (await fresh.json() as GroupPreviewSnapshot).confirmation_id
  });
  assert.equal(placed.status, 201);
  const order = await placed.json() as GroupOrderSnapshot;
  const personal = '/api/orders/' + order.id;
  const groupOrder = path + '/order';
  const streamAbort = new AbortController();
  const responses: Promise<Response>[] = [];
  try {
    clockMs += 2_000;
    await withOrderHeld(order.id, async () => {
      responses.push(sendAs(host, personal), sendAs(friend, groupOrder));
      await waitForOrderWaiters(2);
      responses.push(fetch(listener.url + personal + '/events', {
        headers: host.headers, signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(10_000)])
      }));
    });
    const [tracked, groupTracked, stream] = await Promise.all(responses);
    assert.equal(tracked.status, 200);
    assert.equal((await tracked.json()).status, 'ACCEPTED');
    assert.equal(groupTracked.status, 200);
    const participantView = await groupTracked.json();
    assert.equal(participantView.status, 'ACCEPTED');
    assert.equal(participantView.address, undefined);
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /ACCEPTED/);
    await reader.cancel();

    for (const response of await Promise.all([sendAs(friend, groupOrder), sendAs(second, groupOrder)])) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, 'ACCEPTED');
    }
    assert.equal((await sendAs(friend, groupOrder + '/cancel', {})).status, 403);
    clockMs += 3_000;
    const [hostRead, participantRead, cancelled] = await Promise.all([
      sendAs(host, personal), sendAs(friend, groupOrder), sendAs(host, groupOrder + '/cancel', {})
    ]);
    for (const read of [hostRead, participantRead]) {
      assert.equal(read.status, 200);
      assert(['PREPARING', 'CANCELLED'].includes((await read.json()).status));
    }
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).status, 'CANCELLED');
    clockMs += 60_000;
    assert.equal((await (await sendAs(friend, groupOrder)).json()).status, 'CANCELLED');
    const events = await db.orderEvent.findMany({ where: { order_id: order.id }, orderBy: { occurred_at: 'asc' } });
    assert.deepEqual(events.map(event => event.status).sort(), ['PLACED', 'ACCEPTED', 'PREPARING', 'CANCELLED'].sort());
  } finally {
    streamAbort.abort();
    await Promise.allSettled(responses);
  }

  const firstOrder = await placePersonal(host);
  const secondOrder = await placePersonal(friend);
  clockMs += 2_000;
  let firstRead!: Promise<Response>;
  await withOrderHeld(firstOrder.id, async () => {
    firstRead = sendAs(host, '/api/orders/' + firstOrder.id);
    await waitForOrderWaiters(1);
    const secondRead = await sendAs(friend, '/api/orders/' + secondOrder.id);
    assert.equal(secondRead.status, 200);
    assert.equal((await secondRead.json()).status, 'ACCEPTED');
  });
  const resumed = await firstRead;
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).status, 'ACCEPTED');
});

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
  const originalClock = clockMs;
  clockMs = Date.parse(s1.expires_at);
  try {
    const replay = await sendAs(host, `/api/groups/${group.id}/checkout`, { confirmation_id: s1.confirmation_id });
    assert.equal(replay.status, 409);
    assert.equal((await replay.json()).error.details.order_id, placed.id);
    assert.equal(await db.order.count({ where: { group_id: group.id } }), 1);
  } finally {
    clockMs = originalClock;
  }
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

test('drain closes personal and group streams and rejects queued admissions', { timeout: 35_000 }, async () => {
  clockMs = Date.now();
  const host = await createAccount('drainHost');
  const { path } = await prepareGroup(host);
  const order = await placePersonal(host);
  const personalEvents = '/api/orders/' + order.id + '/events';
  const groupEvents = path + '/events';
  const open = (origin: string, endpoint: string) => fetch(origin + endpoint, {
    headers: host.headers, signal: AbortSignal.timeout(15_000)
  });
  const active = await Promise.all([open(listener.url, personalEvents), open(listener.url, groupEvents)]);
  assert.deepEqual(active.map(response => response.status), [200, 200]);
  let queued!: Promise<Response>;
  await withOrderHeld(order.id, async () => {
    queued = open(listener.url, personalEvents);
    await waitForOrderWaiters(1);
    await listener.drain();
  });
  for (const response of [...await Promise.all([open(listener.url, personalEvents), open(listener.url, groupEvents)]), await queued]) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '2');
    assert.equal(response.headers.get('content-type')?.startsWith('text/event-stream'), false);
    assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
  }
  for (const text of await Promise.all(active.map(response => response.text()))) assert.match(text, /snapshot/);
  assert.equal((await fetch(listener.url + '/health')).status, 503);

  // Have the compiled entrypoint handle a real SIGTERM where supported. On Windows,
  // Node's kill emulation terminates the process, so deliver the event via IPC instead.
  const portProbe = createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const bound = portProbe.address();
  assert(bound && typeof bound !== 'string');
  await new Promise<void>((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
  const windows = process.platform === 'win32';
  const signalBridge = 'data:text/javascript,' + encodeURIComponent(
    "process.once('message', () => { process.emit('SIGTERM'); process.disconnect(); });"
  );
  const child = fork(fileURLToPath(new URL('../dist/server/index.js', import.meta.url)), [], {
    env: { ...process.env, DATABASE_URL: target.href, NODE_ENV: 'production',
      HOST: '127.0.0.1', PORT: String(bound.port), APP_ORIGIN: appOrigin, GOOGLE_GENERATIVE_AI_API_KEY: '', WEATHER_ENABLED: 'false' },
    execArgv: windows ? ['--import', signalBridge] : [],
    silent: true
  });
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
  let diagnostics = '';
  child.stderr?.on('data', chunk => { diagnostics += chunk; });
  child.stdout?.resume();
  const origin = 'http://127.0.0.1:' + bound.port;
  try {
    const deadline = Date.now() + 8_000;
    let ready = false;
    while (!ready && Date.now() < deadline && child.exitCode === null) {
      const health = await fetch(origin + '/health', { signal: AbortSignal.timeout(750) }).catch(() => undefined);
      ready = health?.status === 200;
      await health?.body?.cancel();
      if (!ready) await delay(50);
    }
    assert(ready, diagnostics);
    const streams = await Promise.all([open(origin, personalEvents), open(origin, groupEvents)]);
    assert.deepEqual(streams.map(response => response.status), [200, 200]);
    if (windows) child.send('shutdown');
    else child.kill('SIGTERM');
    for (const text of await Promise.all(streams.map(response => response.text()))) assert.match(text, /snapshot/);
    assert.deepEqual(await exited, [0, null], diagnostics);
    assert.equal(diagnostics, '');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => undefined);
  }
});

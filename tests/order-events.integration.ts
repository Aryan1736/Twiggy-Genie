import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import { orderStreamFrame, type OrderDto, type OrderStreamFrame } from '../shared/orders.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Order events integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_order_events_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);

const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');

const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const jsonHeaders = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };

let clockMs = Date.parse('2026-12-22T12:00:00.000Z');
let createdSchema = false;
let listener: { url: string; closeStreams: () => void; close: () => Promise<void> };

async function startListener(orderEventsOptions: Record<string, number> = {}) {
  const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
  const app = createApp(db, config, () => undefined, () => new Date(clockMs), {}, {
    minCheckIntervalMs: 30,
    maxCheckIntervalMs: 120,
    heartbeatIntervalMs: 200,
    streamLifetimeMs: 30_000,
    maxPerUser: 2,
    maxGlobal: 4,
    ...orderEventsOptions
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert(bound && typeof bound !== 'string');
  config.PORT = bound.port;
  return {
    url: `http://127.0.0.1:${bound.port}`,
    closeStreams: () => app.locals.closeOrderStreams(),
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

async function createAccount(baseUrl = listener.url) {
  const signup = await fetch(baseUrl + '/api/auth/signup', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      email: `${randomUUID()}@example.test`,
      password: 'synthetic-order-events-password',
      profile: { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 2000, address: 'Synthetic Test Address' }
    })
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);

  async function req(path: string, body?: unknown, method?: string, extraHeaders: Record<string, string> = {}) {
    return fetch(baseUrl + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: {
        Cookie: cookie!,
        ...(body ? jsonHeaders : {}),
        ...extraHeaders
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
  }

  async function placeSampleOrder(): Promise<OrderDto> {
    const add = await req('/api/cart/items', { restaurant_id: 'R085', dish_id: 'D2114', quantity: 1 });
    assert.equal(add.status, 200);
    const preview = await req('/api/cart/preview', {});
    assert.equal(preview.status, 200);
    const { confirmation_id } = await preview.json() as { confirmation_id: string };
    const place = await req('/api/orders', { confirmation_id });
    assert.equal(place.status, 201);
    return await place.json() as OrderDto;
  }

  return { cookie, req, placeSampleOrder };
}

function openSseReader(url: string, cookie?: string, signal?: AbortSignal) {
  return fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      ...(cookie ? { Cookie: cookie } : {})
    },
    signal
  });
}

async function readFramesUntil(
  response: Response,
  predicate: (frames: OrderStreamFrame[]) => boolean,
  timeoutMs = 5_000
): Promise<{ frames: OrderStreamFrame[]; sawHeartbeat: boolean; closed: boolean }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const frames: OrderStreamFrame[] = [];
  let sawHeartbeat = false;
  let closed = false;
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        delay(remaining).then(() => null)
      ]);
      if (chunk === null) break;
      if (chunk.done) {
        closed = true;
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (!part.trim()) continue;
        if (part.trim().startsWith(':')) {
          sawHeartbeat = true;
          continue;
        }
        const dataLine = part.split('\n').find(l => l.startsWith('data: '));
        if (!dataLine) continue;
        const parsed = orderStreamFrame.parse(JSON.parse(dataLine.slice(6)));
        frames.push(parsed);
      }
      if (predicate(frames)) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { frames, sawHeartbeat, closed };
}

test('rejects unauthenticated, foreign, and nonexistent order SSE subscriptions before streaming', async () => {
  const owner = await createAccount();
  const other = await createAccount();
  const order = await owner.placeSampleOrder();

  const unauth = await openSseReader(`${listener.url}/api/orders/${order.id}/events`);
  assert.equal(unauth.status, 401);

  const foreign = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, other.cookie);
  assert.equal(foreign.status, 404);

  const missing = await openSseReader(`${listener.url}/api/orders/${randomUUID()}/events`, owner.cookie);
  assert.equal(missing.status, 404);

  const badOrigin = await fetch(`${listener.url}/api/orders/${order.id}/events`, {
    headers: { Cookie: owner.cookie, Origin: 'https://evil.example' }
  });
  assert.equal(badOrigin.status, 403);
});

test('streams initial snapshot, lifecycle progression, heartbeat, and closes cleanly on delivery', async () => {
  const owner = await createAccount();
  const order = await owner.placeSampleOrder();

  const res = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);

  // Advance clock across stages while connected
  const timer = (async () => {
    await delay(100);
    clockMs += 2_500; // ACCEPTED
    await delay(250);
    clockMs += 3_500; // PREPARING (heartbeat also fires in this window)
    await delay(250);
    clockMs += 120_000; // OUT_FOR_DELIVERY -> DELIVERED
  })();

  const result = await readFramesUntil(res, (frames) => frames.some(f => f.event.order.status === 'DELIVERED'));
  await timer;

  assert.equal(result.frames[0].event.type, 'snapshot');
  assert.equal(result.frames[0].event.order.status, 'PLACED');
  assert.equal(result.frames[0].revision, 1);

  const statuses = result.frames.map(f => f.event.order.status);
  assert.ok(statuses.includes('ACCEPTED'), `Expected ACCEPTED in ${statuses}`);
  assert.ok(statuses.includes('PREPARING'), `Expected PREPARING in ${statuses}`);
  assert.equal(statuses.at(-1), 'DELIVERED');
  assert.equal(result.sawHeartbeat, true);

  // Re-subscribing to a delivered order sends terminal snapshot and closes immediately.
  const terminalRes = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(terminalRes.status, 200);
  const terminal = await readFramesUntil(terminalRes, () => false, 1_500);
  assert.equal(terminal.closed, true);
  assert.equal(terminal.frames.length, 1);
  assert.equal(terminal.frames[0].event.type, 'snapshot');
  assert.equal(terminal.frames[0].event.order.status, 'DELIVERED');
});

test('cancellation pushes terminal update immediately and concurrent streams create no duplicate events', async () => {
  const owner = await createAccount();
  const order = await owner.placeSampleOrder();

  const res1 = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  const res2 = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);

  // Advance clock slightly to ACCEPTED, then cancel while both streams are open
  const p1 = readFramesUntil(res1, frames => frames.some(f => f.event.order.status === 'CANCELLED'));
  const p2 = readFramesUntil(res2, frames => frames.some(f => f.event.order.status === 'CANCELLED'));

  await delay(80);
  clockMs += 2_500;
  await delay(100);
  const cancelRes = await owner.req(`/api/orders/${order.id}/cancel`, {}, 'POST');
  assert.equal(cancelRes.status, 200);

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.frames.at(-1)?.event.order.status, 'CANCELLED');
  assert.equal(r2.frames.at(-1)?.event.order.status, 'CANCELLED');

  // Verify no duplicate persisted OrderEvent rows exist in PostgreSQL.
  const persisted = await db.orderEvent.findMany({ where: { order_id: order.id } });
  const uniqueStatuses = new Set(persisted.map(e => e.status));
  assert.equal(persisted.length, uniqueStatuses.size);
  assert.ok(uniqueStatuses.has('CANCELLED'));
});

test('reconnect after missed transitions returns authoritative current snapshot', async () => {
  const owner = await createAccount();
  const order = await owner.placeSampleOrder();

  const ctrl = new AbortController();
  const first = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie, ctrl.signal);
  assert.equal(first.status, 200);
  const initial = await readFramesUntil(first, frames => frames.length >= 1);
  assert.equal(initial.frames[0].event.order.status, 'PLACED');
  ctrl.abort();

  // Miss multiple transitions while disconnected
  clockMs += 10_000;
  await delay(50);

  const second = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(second.status, 200);
  const resumed = await readFramesUntil(second, frames => frames.length >= 1);
  assert.equal(resumed.frames[0].event.type, 'snapshot');
  assert.ok(['PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(resumed.frames[0].event.order.status));
  assert.ok(resumed.frames[0].revision >= 3);
});

test('enforces per-account subscription limit and releases slot on disconnect', async () => {
  const owner = await createAccount();
  const order = await owner.placeSampleOrder();

  const c1 = new AbortController();
  const c2 = new AbortController();
  const s1 = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie, c1.signal);
  const s2 = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie, c2.signal);
  assert.equal(s1.status, 200);
  assert.equal(s2.status, 200);

  // maxPerUser is 2 in test listener -> 3rd must return 429 RATE_LIMITED
  const s3 = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(s3.status, 429);

  // Closing one releases the slot cleanly
  c1.abort();
  await delay(100);
  const s4 = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(s4.status, 200);
  await s4.body?.cancel();
  c2.abort();
  await s1.body?.cancel().catch(() => {});
  await s2.body?.cancel().catch(() => {});
});

test('closes open stream when account session is revoked via logout', async () => {
  const owner = await createAccount();
  const order = await owner.placeSampleOrder();

  const res = await openSseReader(`${listener.url}/api/orders/${order.id}/events`, owner.cookie);
  assert.equal(res.status, 200);

  const readPromise = readFramesUntil(res, () => false, 2_000);
  await delay(60);
  const logout = await owner.req('/api/auth/logout', undefined, 'POST', { 'X-Twiggy-CSRF': '1', Origin: appOrigin });
  assert.equal(logout.status, 204);

  // Advance clock after logout -> stream must close without emitting post-logout status updates
  clockMs += 5_000;
  const result = await readPromise;
  assert.equal(result.closed, true);
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].event.order.status, 'PLACED');
});

test('concurrent admission enforces per-account and global limits, supports eval bearer, and closes on shutdown', async () => {
  const owner = await createAccount();
  const second = await createAccount();
  const third = await createAccount();
  const order1 = await owner.placeSampleOrder();
  const order2 = await second.placeSampleOrder();
  const order3 = await third.placeSampleOrder();

  // Four simultaneous requests from the same account -> exactly 2 admitted (200) and 2 rejected (429).
  const ctrls = [new AbortController(), new AbortController(), new AbortController(), new AbortController()];
  const burst = await Promise.all(
    ctrls.map(ctrl => openSseReader(`${listener.url}/api/orders/${order1.id}/events`, owner.cookie, ctrl.signal))
  );
  const statuses = burst.map(r => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 429, 429]);

  // Fill remaining 2 global slots (maxGlobal is 4) using second account.
  const cSecond = [new AbortController(), new AbortController()];
  const sSecond = await Promise.all(
    cSecond.map(ctrl => openSseReader(`${listener.url}/api/orders/${order2.id}/events`, second.cookie, ctrl.signal))
  );
  assert.deepEqual(sSecond.map(r => r.status), [200, 200]);

  // Third account hits global limit -> 503 STREAM_BUSY with Retry-After: 2.
  const globalRejected = await openSseReader(`${listener.url}/api/orders/${order3.id}/events`, third.cookie);
  assert.equal(globalRejected.status, 503);
  assert.equal(globalRejected.headers.get('retry-after'), '2');

  // Shutdown hook closes all active streams promptly and releases capacity.
  listener.closeStreams();
  await delay(50);

  // Evaluation bearer can subscribe to its own order and receives 404 on a foreign order.
  const evalRes = await fetch(`${listener.url}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1500 })
  });
  assert.equal(evalRes.status, 200);
  const { token } = await evalRes.json() as { token: string };
  const evalHeaders = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' };

  const foreignEval = await fetch(`${listener.url}/api/orders/${order1.id}/events`, { headers: evalHeaders });
  assert.equal(foreignEval.status, 404);

  const add = await fetch(`${listener.url}/api/cart/items`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ restaurant_id: 'R085', dish_id: 'D2114', quantity: 1 })
  });
  assert.equal(add.status, 200);
  const preview = await fetch(`${listener.url}/api/cart/preview`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
  });
  const { confirmation_id } = await preview.json() as { confirmation_id: string };
  const placed = await fetch(`${listener.url}/api/orders`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmation_id })
  });
  const evalOrder = await placed.json() as OrderDto;
  const ownEval = await fetch(`${listener.url}/api/orders/${evalOrder.id}/events`, { headers: evalHeaders });
  assert.equal(ownEval.status, 200);
  const evalFrames = await readFramesUntil(ownEval, frames => frames.length >= 1, 2_000);
  assert.equal(evalFrames.frames[0]?.event.order.id, evalOrder.id);

  for (const ctrl of [...ctrls, ...cSecond]) ctrl.abort();
});

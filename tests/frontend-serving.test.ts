import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, resolveWebDistDir } from '../server/app.ts';
import { readConfig } from '../server/config.ts';
import { createDb } from '../server/db.ts';
import type { PrismaClient } from '../server/generated/prisma/client.ts';

function createFixtureDist() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twiggy-web-dist-'));
  mkdirSync(path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  writeFileSync(path.join(dir, 'assets', 'index-AbCd1234.js'), 'console.log("app");');
  writeFileSync(path.join(dir, 'assets', 'index-EfGh5678.css'), 'body{margin:0}');
  writeFileSync(path.join(dir, 'assets', 'genie-avatar.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(path.join(dir, 'assets', 'genie-mascot-wave.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return dir;
}

const fakeDb = {} as PrismaClient;
const baseConfig = readConfig({
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://placeholder:placeholder@127.0.0.1:5432/unused',
  APP_ORIGIN: 'https://twiggy.example.test',
  TRUST_PROXY_HOPS: '1'
});

test('serves production shell, hashed assets, non-hashed public assets, and safe SPA fallback', async () => {
  const distDir = createFixtureDist();
  const app = createApp(fakeDb, baseConfig, () => undefined, undefined, {}, {}, undefined, {}, { webDistDir: distDir });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // Root shell
    const rootRes = await fetch(`${baseUrl}/`, { headers: { Accept: 'text/html' } });
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(rootRes.headers.get('cache-control'), 'no-cache');
    assert.match(await rootRes.text(), /<div id="root"><\/div>/);

    // HEAD root
    const headRes = await fetch(`${baseUrl}/`, { method: 'HEAD', headers: { Accept: 'text/html' } });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('cache-control'), 'no-cache');

    // Hashed JS/CSS assets get immutable caching
    const jsRes = await fetch(`${baseUrl}/assets/index-AbCd1234.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);
    assert.equal(jsRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const cssRes = await fetch(`${baseUrl}/assets/index-EfGh5678.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') ?? '', /^text\/css/);
    assert.equal(cssRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    // Non-hashed public assets get conservative caching (never immutable)
    for (const imgPath of ['/assets/genie-avatar.jpg', '/assets/genie-mascot-wave.jpg']) {
      const imgRes = await fetch(`${baseUrl}${imgPath}`);
      assert.equal(imgRes.status, 200);
      assert.match(imgRes.headers.get('content-type') ?? '', /^image\/jpeg/);
      assert.equal(imgRes.headers.get('cache-control'), 'public, max-age=3600');
    }

    // Direct /groups/join navigation (with trailing slash variant)
    for (const joinPath of ['/groups/join', '/groups/join/']) {
      const joinRes = await fetch(`${baseUrl}${joinPath}`, { headers: { Accept: 'text/html' } });
      assert.equal(joinRes.status, 200);
      assert.match(joinRes.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(joinRes.headers.get('cache-control'), 'no-cache');
    }

    // Exclusions: unknown API routes, missing assets, unsupported methods, JSON Accept, unknown path
    for (const urlPath of ['/api/unknown', '/assets/missing-12345678.js', '/missing.css', '/favicon.ico', '/other/page']) {
      const res = await fetch(`${baseUrl}${urlPath}`, { headers: { Accept: 'text/html,*/*' } });
      assert.equal(res.status, 404, `Expected 404 for ${urlPath}`);
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal((await res.json()).error?.code, 'NOT_FOUND');
    }

    const postJoin = await fetch(`${baseUrl}/groups/join`, { method: 'POST', headers: { Accept: 'text/html' } });
    assert.equal(postJoin.status, 404);
    assert.equal((await postJoin.json()).error?.code, 'NOT_FOUND');

    const jsonRoot = await fetch(`${baseUrl}/`, { headers: { Accept: 'application/json' } });
    assert.equal(jsonRoot.status, 404);
    assert.equal((await jsonRoot.json()).error?.code, 'NOT_FOUND');

    // MCP is never intercepted by SPA fallback
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { Host: 'twiggy.example.test', Accept: 'text/html' }
    });
    assert.ok([401, 403, 405].includes(mcpRes.status), `Unexpected MCP status: ${mcpRes.status}`);
    assert.doesNotMatch(mcpRes.headers.get('content-type') ?? '', /^text\/html/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(distDir, { recursive: true, force: true });
  }
});

test('does not serve SPA fallback when webDistDir is disabled', async () => {
  const app = createApp(fakeDb, { ...baseConfig, NODE_ENV: 'development', APP_ORIGIN: 'http://localhost:3000' },
    () => undefined, undefined, {}, {}, undefined, {}, { webDistDir: null });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error?.code, 'NOT_FOUND');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('resolveWebDistDir finds built web/dist independent of process.cwd()', () => {
  const prevCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const resolved = resolveWebDistDir();
    assert.ok(resolved, 'Expected resolveWebDistDir() to locate web/dist/index.html');
    assert.equal(path.basename(resolved), 'dist');
  } finally {
    process.chdir(prevCwd);
  }
});

test('/live returns 200 without touching PostgreSQL and 503 while draining; /health keeps DB readiness contract', async () => {
  // 1. Strict Proxy verifies /live never even reads a property on the db client.
  let proxyAccesses = 0;
  const throwingDb = new Proxy({} as PrismaClient, {
    get() {
      proxyAccesses++;
      throw new Error('Database must not be accessed by /live.');
    }
  });
  const liveApp = createApp(throwingDb, baseConfig, () => undefined, undefined, {}, {}, undefined, {}, { webDistDir: null });
  const liveServer = liveApp.listen(0, '127.0.0.1');
  await once(liveServer, 'listening');
  const livePort = (liveServer.address() as AddressInfo).port;
  try {
    const res = await fetch(`http://127.0.0.1:${livePort}/live`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { status: 'ok' });
    assert.equal(proxyAccesses, 0, '/live must not access the database client');

    await liveApp.locals.drain();
    const drainedRes = await fetch(`http://127.0.0.1:${livePort}/live`);
    assert.equal(drainedRes.status, 503);
    assert.equal((await drainedRes.json()).error?.code, 'SERVICE_UNAVAILABLE');
    assert.equal(proxyAccesses, 0, '/live must not access the database client while draining');
  } finally {
    await new Promise<void>(resolve => liveServer.close(() => resolve()));
  }

  // 2. Real createDb() instance (lazy pool, no connection opened) with stubbed $queryRaw
  // proves /live triggers 0 queries while /health retains its exact DB readiness contract.
  let mode: 'ready' | 'not_ready' | 'throw' = 'ready';
  let healthQueries = 0;
  const stubDb = createDb('postgresql://unused:unused@127.0.0.1:1/unused');
  Object.defineProperty(stubDb, '$queryRaw', {
    value: async () => {
      healthQueries++;
      if (mode === 'throw') throw new Error('Simulated database outage');
      return [{ ready: mode === 'ready' }];
    }
  });
  const healthApp = createApp(stubDb, baseConfig, () => undefined, undefined, {}, {}, undefined, {}, { webDistDir: null });
  const healthServer = healthApp.listen(0, '127.0.0.1');
  await once(healthServer, 'listening');
  const healthPort = (healthServer.address() as AddressInfo).port;
  try {
    const liveRes = await fetch(`http://127.0.0.1:${healthPort}/live`);
    assert.equal(liveRes.status, 200);
    assert.equal(healthQueries, 0, '/live must issue zero database queries');

    const okRes = await fetch(`http://127.0.0.1:${healthPort}/health`);
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { status: 'ok' });
    assert.equal(healthQueries, 1);

    mode = 'not_ready';
    const notReadyRes = await fetch(`http://127.0.0.1:${healthPort}/health`);
    assert.equal(notReadyRes.status, 503);
    assert.equal((await notReadyRes.json()).error?.code, 'SERVICE_UNAVAILABLE');
    assert.equal(healthQueries, 2);

    mode = 'throw';
    const failRes = await fetch(`http://127.0.0.1:${healthPort}/health`);
    assert.equal(failRes.status, 503);
    assert.equal((await failRes.json()).error?.code, 'SERVICE_UNAVAILABLE');
    assert.equal(healthQueries, 3);

    mode = 'ready';
    await healthApp.locals.drain();
    const drainedHealth = await fetch(`http://127.0.0.1:${healthPort}/health`);
    assert.equal(drainedHealth.status, 503);
    assert.equal(healthQueries, 3, 'draining /health must not query DB');
    const drainedLive = await fetch(`http://127.0.0.1:${healthPort}/live`);
    assert.equal(drainedLive.status, 503);
    assert.equal(healthQueries, 3, 'draining /live must not query DB');
  } finally {
    await new Promise<void>(resolve => healthServer.close(() => resolve()));
    await stubDb.$disconnect().catch(() => undefined);
  }
});

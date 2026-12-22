import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue, verifyCatalogue } from '../scripts/catalogue.ts';
import { createApp } from '../server/app.ts';
import { readConfig } from '../server/config.ts';
import { createDb } from '../server/db.ts';
import { createGeminiProvider, defaultGeminiModel } from '../server/genie/gemini.ts';
import type { GenieProvider } from '../server/genie/provider.ts';
import { chatFrame, chatTurn, conversationCreated } from '../shared/chat.ts';
import type { GenieEvent, PreviewDisplay } from '../shared/genie.ts';
import type { ProfileInput } from '../shared/http.ts';
import { testDatabaseTarget } from '../tests/test-database.ts';
import { observeMcp, observeProvider, type Call, type ProviderRequest } from './observe.ts';
import type { evaluationPacer } from './pacing.ts';

export function localTarget(env: NodeJS.ProcessEnv) {
  const target = testDatabaseTarget(env);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname) || !target.port || target.port === '5432') {
    throw new Error('Evaluation requires TEST_DATABASE_URL on an explicit disposable loopback port other than 5432.');
  }
  return target;
}

export type Db = ReturnType<typeof createDb>;
export async function withDatabase<T>(source: Awaited<ReturnType<typeof loadCatalogue>>, work: (db: Db, url: string) => Promise<T>) {
  const url = localTarget(process.env);
  const schema = 'twiggy_eval_' + randomUUID().replaceAll('-', '');
  url.searchParams.set('schema', schema);
  const db = createDb(url.href);
  let created = false;
  try {
    await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    created = true;
    const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
    const env = { ...process.env, DATABASE_URL: url.href, DATABASE_URL_UNPOOLED: url.href };
    for (const args of [['deploy'], ['status'], ['diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code']]) {
      try {
        execFileSync(process.execPath, [cli, 'migrate', ...args], { env, stdio: 'ignore', timeout: 30_000 });
      } catch {
        throw new Error(`Disposable schema migrate ${args[0]} failed or timed out.`);
      }
    }
    await seedCatalogue(db, source);
    console.log('Disposable migrations, schema drift check and catalogue comparison passed.');
    const result = await work(db, url.href);
    await verifyCatalogue(db, source);
    return result;
  } finally {
    try {
      if (created) await db.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    } finally { await db.$disconnect(); }
  }
}

const origin = 'https://twiggy-eval.example.test';
const base = '/api/genie/conversations';
export type Message = { message_id: string; text: string; reply_to?: {
  preview_id: string; prompt_id: string; stage: 1 | 2;
} };
export function message(text: string, preview?: PreviewDisplay): Message {
  return { message_id: randomUUID(), text, ...(preview && { reply_to: {
    preview_id: preview.preview_id, prompt_id: preview.prompt_id, stage: preview.approval_step
  } }) };
}

export function parseStream(body: string, conversation: string, messageId: string): GenieEvent[] {
  const frames = body.trim().split(/\r?\n\r?\n/).filter(record => !record.startsWith(':')).map(record => {
    const [id, type, data] = record.split(/\r?\n/);
    assert(data?.startsWith('data: '), 'Invalid chat SSE framing.');
    const frame = chatFrame.parse(JSON.parse(data.slice(6)));
    assert(id === 'id: ' + frame.id && type === 'event: ' + frame.event.type && frame.conversation_id === conversation &&
      frame.message_id === messageId && frame.id === `${messageId}:${frame.index}:${frame.event.type}`, 'Chat SSE identity mismatch.');
    return frame;
  });
  assert(frames.every((frame, index) => frame.index === index) && frames[0]?.event.type === 'turn_started' &&
    frames.at(-1)?.event.type === 'done', 'Incomplete or unordered SSE receipt.');
  return frames.map(frame => frame.event);
}

export async function startApp(db: Db, dbUrl: string, key: string, timeout: number, scriptedProvider?: GenieProvider,
  pacer?: ReturnType<typeof evaluationPacer>) {
  const calls: Call[] = [];
  const requests: ProviderRequest[] = [];
  const config = readConfig({ DATABASE_URL: dbUrl, APP_ORIGIN: origin, NODE_ENV: 'production', HOST: '127.0.0.1' });
  const provider = scriptedProvider ?? createGeminiProvider(key, defaultGeminiModel,
    observeProvider(requests, fetch, pacer?.markAttempt), pacer?.gate);
  const app = createApp(db, config, () => undefined, undefined, { provider, transportFetch: observeMcp(calls),
    ...(pacer && { evaluationPacing: true }) });
  const listener = app.listen(0, '127.0.0.1');
  async function close() {
    await app.locals.drainChat();
    const closed = new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    listener.closeAllConnections();
    await closed;
  }
  try {
    await once(listener, 'listening', { signal: AbortSignal.timeout(5_000) });
    const address = listener.address();
    assert(address && typeof address !== 'string', 'No loopback listener.');
    config.PORT = address.port;
    async function send(path: string, body?: unknown, cookie?: string) {
      const headers = { Origin: origin, ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1' }) };
      return fetch(`http://127.0.0.1:${config.PORT}${path}`, { headers, redirect: 'error',
        method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout) });
    }
    const readiness = await send('/health');
    assert(readiness.status === 200 && (await readiness.json()).status === 'ok', 'HTTP readiness failed.');
    async function account(profile: ProfileInput) {
      const email = `${randomUUID()}@example.test`;
      const response = await send('/api/auth/signup', { email, password: randomUUID(), profile });
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert(response.status === 201 && cookie, `Synthetic signup returned HTTP ${response.status}.`);
      await response.body?.cancel();
      const me = await send('/api/me', undefined, cookie);
      assert.equal(me.status, 200);
      const user = await db.user.findUniqueOrThrow({ where: { email }, include: { profile: true } });
      assert.equal((await me.json()).id, user.id);
      return { id: user.id, profile: user.profile,
        async create() {
          const result = await send(base, {}, cookie);
          assert(result.status === 201, `Conversation create returned HTTP ${result.status}.`);
          return conversationCreated.parse(await result.json()).id;
        },
        send: (path: string, body?: unknown) => send(path, body, cookie),
        async submit(conversation: string, body: Message) {
          const response = await send(`${base}/${conversation}/messages`, body, cookie);
          assert(response.status === 200 && response.headers.get('content-type')?.startsWith('text/event-stream'),
            `Chat submission returned HTTP ${response.status}.`);
          return parseStream(await response.text(), conversation, body.message_id);
        },
        async receipt(conversation: string, messageId: string) {
          const response = await send(`${base}/${conversation}/messages/${messageId}`, undefined, cookie);
          assert(response.status === 200, `Receipt read returned HTTP ${response.status}.`);
          return chatTurn.parse(await response.json()).events.map(frame => frame.event);
        }
      };
    }
    return { account, calls, requests, close, drain: () => app.locals.drainChat() as Promise<void> };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function snapshot(db: Db, user_id: string, conversation_id: string) {
  const [cart, orders, turns, conversation] = await Promise.all([
    db.cart.findUnique({ where: { user_id }, include: { items: true } }),
    db.order.findMany({ where: { user_id }, include: { items: true, events: true, confirmation: { include: { parent: true } } } }),
    db.genieTurn.findMany({ where: { user_id, conversation_id }, orderBy: { sequence: 'asc' } }),
    db.genieConversation.findUniqueOrThrow({ where: { id_user_id: { id: conversation_id, user_id } } })
  ]);
  return { cart, orders, turns, conversation };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;

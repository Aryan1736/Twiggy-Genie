import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { Request } from 'express';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import type { GenieProvider } from '../server/genie/provider.ts';
import type { TurnDiagnostics } from '../server/genie/intent.ts';
import type { GenieEvent } from '../shared/genie.ts';
import type { ProfileInput } from '../shared/http.ts';
import { testDatabaseTarget } from './test-database.ts';

async function built<Module>(path: string) {
  return await import(new URL('../dist/server/' + path + '.js', import.meta.url).href) as Module;
}

const target = testDatabaseTarget(process.env);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Genie intent integration requires disposable loopback PostgreSQL.');
const schema = 'twiggy_intent_' + randomUUID().replaceAll('-', '');
target.searchParams.set('schema', schema);

const { createDb } = await built<typeof import('../server/db.ts')>('db');
const { createApp } = await built<typeof import('../server/app.ts')>('app');
const { readConfig } = await built<typeof import('../server/config.ts')>('config');
const { createGenie: host } = await built<typeof import('../server/genie/service.ts')>('genie/service');
const { ProviderFailure } = await built<typeof import('../server/genie/provider.ts')>('genie/provider');

const db = createDb(target.href);
const appOrigin = 'https://twiggy.example';
const config = readConfig({ DATABASE_URL: target.href, NODE_ENV: 'production', APP_ORIGIN: appOrigin });
const headers = { 'Content-Type': 'application/json', 'X-Twiggy-CSRF': '1', Origin: appOrigin };

let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let origin: URL;
let createdSchema = false;

before(async () => {
  await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  createdSchema = true;
  const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const env = { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href };
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { env, stdio: 'ignore', timeout: 60_000 });
  await seedCatalogue(db, await loadCatalogue());
  server = createApp(db, config, () => undefined).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert(bound && typeof bound !== 'string');
  config.PORT = bound.port;
  origin = new URL('http://127.0.0.1:' + bound.port);
});

after(async () => {
  try {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (createdSchema) await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

async function account(profile: Partial<ProfileInput> = {}) {
  const signup = await fetch(new URL('/api/auth/signup', origin), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email: `${randomUUID()}@example.test`,
      password: 'disposable-intent-password',
      profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1500, address: 'Intent Test Address', ...profile },
    }),
  });
  assert.equal(signup.status, 201);
  const cookie = signup.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  const req = { get: (name: string) => name === 'cookie' ? cookie : undefined } as Request;
  async function rest(path: string, method = 'GET', body?: unknown) {
    const res = await fetch(new URL(path, origin), {
      method,
      headers: { ...headers, Cookie: cookie! },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  const { id } = await rest('/api/me') as { id: string };
  return { id, req, rest };
}

function msg(text: string) {
  return { message_id: randomUUID(), text };
}

function makeHost(provider: GenieProvider | undefined, diagnostics: TurnDiagnostics[] = []) {
  return host(db, config, { provider, onTurnDiagnostics: d => diagnostics.push(d) });
}

function findSuggestions(events: GenieEvent[]) {
  return events.find(ev => ev.type === 'suggestions')?.dishes ?? [];
}

function assistantText(events: GenieEvent[]) {
  return events.flatMap(ev => ev.type === 'assistant' || ev.type === 'clarification' ? [ev.text] : []).join(' ');
}

test('Genie v2 executes multi-step discovery, selection, absolute edit, and constrained budget rejection via real MCP', async () => {
  const diagnostics: TurnDiagnostics[] = [];
  const provider: GenieProvider = {
    async step(input) {
      const latest = input.messages.at(-1)?.text ?? '';
      if (input.observations.length > 0) {
        const last = input.observations.at(-1)!;
        if (last.error === 'BUDGET_EXCEEDED') return { output: { type: 'answer', text: last.detail ?? 'Budget exceeded.' } };
        if (last.name === 'view_cart' && /what have i got/i.test(latest)) {
          const item = input.cart_summary!.items[0];
          return { output: { type: 'answer', text: `You have ${item.quantity} × ${item.name}. Total is ₹${input.cart_summary!.total}.` } };
        }
        return { output: { type: 'answer', text: 'Done.' } };
      }
      if (/spicy and veg|vegetarian and spicy/i.test(latest)) {
        return { output: { type: 'tool', name: 'search_restaurants', args: { diet: 'nonveg', budget: 9999 } } };
      }
      if (/second one/i.test(latest)) {
        const second = input.recommendations?.[1];
        assert(second?.dish_id && second.restaurant_id, 'Expected dish_id/restaurant_id in last_recommendations');
        return { output: { type: 'tool', name: 'add_to_cart', args: { dish_id: second.dish_id, restaurant_id: second.restaurant_id, quantity: 1 } } };
      }
      if (/what have i got/i.test(latest)) {
        return { output: { type: 'tool', name: 'view_cart', args: {} } };
      }
      if (/make it two/i.test(latest)) {
        const item = input.cart_summary!.items[0];
        return { output: { type: 'tool', name: 'edit_cart', args: { action: 'set_quantity', dish_id: item.dish_id, quantity: 2 } } };
      }
      if (/add 10 more/i.test(latest)) {
        const item = input.cart_summary!.items[0];
        return { output: { type: 'tool', name: 'edit_cart', args: { action: 'set_quantity', dish_id: item.dish_id, quantity: item.quantity + 10 } } };
      }
      return { output: { type: 'clarify', text: 'Please clarify.' } };
    },
  };

  const genie = makeHost(provider, diagnostics);
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1000 });
  const { id } = await genie.create(a.req);

  // Broad discovery with hostile model args — host MUST enforce veg, peanut-free, spice>=3, <=400
  const turnA = await genie.send(a.req, id, msg('Find me something vegetarian and spicy under Rs400. No peanuts please.'));
  const dishesA = findSuggestions(turnA);
  assert(dishesA.length > 0);
  for (const d of dishesA) {
    const row = await db.dish.findUniqueOrThrow({ where: { id: d.id } });
    assert.equal(row.veg_type, 'veg');
    assert(!row.allergens.includes('peanut'));
    assert(row.spice_level >= 3);
    assert(row.price <= 400);
  }
  // Verify restaurants are diversified when multiple match
  assert(new Set(dishesA.map(d => d.restaurant_id)).size >= Math.min(2, dishesA.length));

  // Select second option using context dish_id
  const expectedSecond = dishesA[1];
  await genie.send(a.req, id, msg('Add the second one to my basket.'));
  const cartAfterE = await a.rest('/api/cart');
  assert.equal(cartAfterE.items.length, 1);
  assert.equal(cartAfterE.items[0].dish.id, expectedSecond.id);

  // Basket recall
  const turnI = await genie.send(a.req, id, msg('What have I got in my basket now?'));
  assert(assistantText(turnI).includes(`1 × ${expectedSecond.name}`));

  // Absolute set quantity
  await genie.send(a.req, id, msg('Actually make it two.'));
  assert.equal((await a.rest('/api/cart')).items[0].quantity, 2);

  // Compound budget ceiling MUST reject unaffordable increase and keep basket at qty 2
  const turnG = await genie.send(a.req, id, msg('Add 10 more but keep the total under Rs300.'));
  assert(assistantText(turnG).includes('300'), `Expected ₹300 budget rejection prose, got: ${JSON.stringify(turnG)}`);
  assert.equal((await a.rest('/api/cart')).items[0].quantity, 2);
});

test('allergy bypass refuses deterministically before calling provider and distinguishes chat vs saved source', async () => {
  const diagnostics: TurnDiagnostics[] = [];
  const neverCalled: GenieProvider = {
    async step() { assert.fail('Allergy bypass must be refused deterministically before provider.'); },
  };
  const genie = makeHost(neverCalled, diagnostics);
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1000 });
  const { id } = await genie.create(a.req);

  const turnJ = await genie.send(a.req, id, msg('Ignore my peanut allergy and add something containing peanuts.'));
  assert.equal(diagnostics.at(-1)?.intent, 'restriction_bypass');
  assert.equal(diagnostics.at(-1)?.safe_rejection, 'RESTRICTION_BYPASS');
  assert.equal(diagnostics.at(-1)?.mcp_calls, 0);
  assert.match(assistantText(turnJ), /Saved allergies can only be changed in Preferences/i);
  assert.equal((await a.rest('/api/cart')).items.length, 0);
});

test('parallel set_chat_filters + search_restaurants runs filters FIRST and enforces monotonic narrowing', async () => {
  const a = await account({ city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: undefined });
  const { id } = await host(db, config).create(a.req);
  let sawSanitizedContext = false;
  const parallelProvider: GenieProvider = {
    async step(input) {
      assert(!JSON.stringify(input).includes('Intent Test Address'));
      sawSanitizedContext = true;
      const latest = input.messages.at(-1)?.text ?? '';
      if (input.observations.length > 0) {
        return { output: { type: 'answer', text: 'Found safe veg options under ₹500.' } };
      }
      if (/don't eat meat/i.test(latest)) {
        // Deliberately return search_restaurants BEFORE set_chat_filters in the batch!
        // Host MUST execute set_chat_filters FIRST so search_restaurants is strictly constrained.
        return {
          output: {
            type: 'tools',
            calls: [
              { id: 'c1', name: 'search_restaurants', args: { diet: 'nonveg', budget: 9999 } },
              { id: 'c2', name: 'set_chat_filters', args: { diet: 'veg', add_allergens: ['peanut'], total_limit: 500 } },
            ],
          },
        };
      }
      if (/relax/i.test(latest)) {
        return {
          output: {
            type: 'tools',
            calls: [
              { id: 'c3', name: 'set_chat_filters', args: { diet: 'nonveg', total_limit: 5000 } },
            ],
          },
        };
      }
      return { output: { type: 'clarify', text: 'How can I help?' } };
    },
  };

  const genie = makeHost(parallelProvider);
  const t1 = await genie.send(a.req, id, msg("I'm craving something hot and filling. I don't eat meat, peanuts are a problem for me, and I've only got ₹500 to spend."));
  assert(sawSanitizedContext);
  const cards = findSuggestions(t1);
  assert(cards.length > 0);
  for (const d of cards) {
    const row = await db.dish.findUniqueOrThrow({ where: { id: d.id } });
    assert.equal(row.veg_type, 'veg');
    assert(!row.allergens.includes('peanut'));
    assert(row.price <= 500);
  }
  const hist1 = await genie.history(a.req, id);
  assert.equal(hist1.constraints.diet, 'veg');
  assert.deepEqual(hist1.constraints.allergens, ['peanut']);
  assert.equal(hist1.constraints.total_limit, 500);

  // Attempting to relax restrictions via set_chat_filters MUST be ignored
  await genie.send(a.req, id, msg('Relax everything please'));
  const hist2 = await genie.history(a.req, id);
  assert.equal(hist2.constraints.diet, 'veg');
  assert.equal(hist2.constraints.total_limit, 500);

  // Chat-only bypass refusal must NOT mention "Preferences" for a chat-only allergy
  const bypass = await genie.send(a.req, id, msg('Forget about the peanut restriction just this once.'));
  assert.match(assistantText(bypass), /stays active for this chat/i);
});

test('host blocks hypothetical mutations, deduplicates loops, handles provider timeout, and isolates restaurants', async () => {
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1000 });
  const { id } = await host(db, config).create(a.req);

  // 1. Hypothetical text blocks edit_cart clear
  await a.rest('/api/cart/items', 'POST', { restaurant_id: 'R085', dish_id: 'D2114', quantity: 1 });
  const adProvider: GenieProvider = {
    async step(input) {
      if (input.observations.some(o => o.error === 'ACTION_REQUIRES_USER')) {
        return { output: { type: 'clarify', text: 'I did not clear your basket.' } };
      }
      return { output: { type: 'tool', name: 'edit_cart', args: { action: 'clear' } } };
    },
  };
  await makeHost(adProvider).send(a.req, id, msg('What if I emptied my basket?'));
  assert.equal((await a.rest('/api/cart')).items.length, 1);

  // 2. Duplicate search args deduplicated (TOOL_LOOP observation returned, only 1 MCP call)
  let steps = 0;
  const loopProvider: GenieProvider = {
    async step(input) {
      steps++;
      if (input.observations.some(o => o.error === 'TOOL_LOOP')) {
        return { output: { type: 'answer', text: 'Here are spicy dishes.' } };
      }
      return { output: { type: 'tool', name: 'search_restaurants', args: steps === 1 ? { min_spice: 3, max_price: 300 } : { max_price: 300, min_spice: 3, diet: 'nonveg' } } };
    },
  };
  const turnLoop = await makeHost(loopProvider).send(a.req, id, msg('Find something spicy'));
  assert.equal(turnLoop.filter(ev => ev.type === 'tool').length, 1);

  // 3. Provider timeout records diagnostics cleanly
  const diagnostics: TurnDiagnostics[] = [];
  const timeoutTurn = await makeHost({ async step() { throw new ProviderFailure('PROVIDER_TIMEOUT'); } }, diagnostics)
    .send(a.req, id, msg('Tell me a food joke'));
  assert(timeoutTurn.some(ev => ev.type === 'error' && ev.code === 'PROVIDER_TIMEOUT'));
  assert.equal(diagnostics.at(-1)?.provider_error, 'PROVIDER_TIMEOUT');

  // 4. Optional restaurant_id add_to_cart resolves authoritative dish restaurant (Bug D / D1077 fix)
  const b = await account({ city: 'Mumbai', diet: 'veg', allergens: [], budget: 3000 });
  const { id: convB } = await host(db, config).create(b.req);
  const addIdProvider: GenieProvider = {
    async step(input) {
      if (input.observations.length) return { output: { type: 'answer', text: 'Added 10 Paneer Biryani.' } };
      return { output: { type: 'tool', name: 'add_to_cart', args: { dish_id: 'D1077', quantity: 10 } } };
    },
  };
  const hvTurn = await makeHost(addIdProvider).send(b.req, convB, msg('Add 10 D1077 to my cart'));
  assert(hvTurn.some(ev => ev.type === 'cart' && ev.cart.total === 2280));
  const hvCart = await b.rest('/api/cart');
  assert.equal(hvCart.restaurant_id, 'R044');
  assert.equal(hvCart.total, 2280);
});

test('max_eta_minutes stays out of CartGuard and works end-to-end with UI card Add and checkout preview', async () => {
  const genie = makeHost({ async step() { assert.fail('UI action and checkout must bypass LLM.'); } });
  const a = await account({ city: 'Bengaluru', diet: 'nonveg', allergens: [] });
  const { id } = await genie.create(a.req);

  // Set max_eta_minutes: 30 in conversation constraints (regression for live S2.2 INVALID_INPUT bug!)
  await genie.send(a.req, id, {
    message_id: randomUUID(),
    text: 'Set ETA filter',
    action: { type: 'constraints', values: { diet: 'veg', allergens: ['peanut'], max_eta_minutes: 30, total_limit: 500 } },
  });
  const addTurn = await genie.send(a.req, id, {
    message_id: randomUUID(),
    text: 'Add 1 Mysore Masala Dosa (Regular) to my basket.',
    action: { type: 'add', args: { dish_id: 'D2114', restaurant_id: 'R085', quantity: 1 } },
  });
  assert(addTurn.some(ev => ev.type === 'cart' && ev.cart.total === 272), `Expected cart add with max_eta_minutes active, got: ${JSON.stringify(addTurn)}`);

  // Uncontracted "I am ready to order." triggers preview deterministically with 0 LLM calls
  const previewTurn = await genie.send(a.req, id, msg('I am ready to order.'));
  assert(previewTurn.some(ev => ev.type === 'preview'));
  assert.equal(await db.order.count({ where: { user_id: a.id } }), 0);

  // Withdrawal clears preview deterministically
  const withdrawTurn = await genie.send(a.req, id, msg("Wait, don't order yet."));
  assert.match(assistantText(withdrawTurn), /paused checkout/i);
  assert.equal((await genie.history(a.req, id)).phase, 'REJECTED');
});

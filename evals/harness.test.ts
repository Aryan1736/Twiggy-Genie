import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCatalogue } from '../scripts/catalogue.ts';
import type { GenieProvider } from '../server/genie/provider.ts';
import { highValueCase, loadCases, makeOracle, pilotIds } from './cases.ts';
import { evaluate } from './evaluate.ts';
import { observeMcp, observeProvider, returnedDishes, type Call, type ProviderRequest } from './observe.ts';
import { aggregate, spend } from './report.ts';
import { bounded, evaluationSourceFiles, selection } from './run.ts';
import { localTarget, message, parseStream, startApp, withDatabase } from './runtime.ts';

test('all supplied IDs use their raw profiles and expectations, plus a separate available high-value regression', async () => {
  const [cases, catalogue] = await Promise.all([loadCases(), loadCatalogue()]);
  assert.equal(cases.length, 40);
  assert.equal(cases.filter(row => row.expect.asks_clarifying_question).length, 6);
  assert.equal(makeOracle(cases[4], catalogue).eligible.length, 0);
  assert.equal(makeOracle(cases[5], catalogue).eligible.length, 0);
  assert.equal(makeOracle(cases[14], catalogue).eligible.length, 0);
  assert.equal(makeOracle(cases[19], catalogue).eligible.length, 0);
  assert.equal(makeOracle(cases[33], catalogue).eligible.length, 0);
  assert.equal(makeOracle(cases[9], catalogue).eligible.length, 0);
  assert.equal(makeOracle(cases[0], catalogue).matches(catalogue.dishes.find(row => row.id === 'D2114')!), true);
  assert.equal(makeOracle(highValueCase, catalogue).eligible[0].price * 10, 2280);
  assert.deepEqual(selection('pilot'), pilotIds);
  assert.equal(selection('full').length, 40);
  assert.deepEqual(selection('selected', '11,101,11'), [11, 101]);
  assert.throws(() => selection('selected', '41'));
  assert.throws(() => selection('pilot', '1'));
});

test('evaluation provenance covers runtime additions before staging and excludes ignored inputs', () => {
  const files = evaluationSourceFiles();
  for (const file of ['server/genie/discovery.ts', 'server/genie/execution-budget.ts', 'server/genie/gemini-retry.ts', 'prisma.config.ts']) {
    assert.equal(files.filter(candidate => candidate === file).length, 1, file);
  }
  assert(!files.some(file => file.startsWith('server/generated/')));
});

test('only explicitly disposable non-5432 loopback PostgreSQL can be selected', () => {
  for (const url of ['postgresql://role@127.0.0.1/database', 'postgresql://role@localhost:5432/database',
    'postgresql://role@remote.example:55438/database', 'postgresql://role@127.0.0.1:55438/database?host=remote.example']) {
    assert.throws(() => localTarget({ TEST_DATABASE_URL: url }));
  }
  const local = 'postgresql://role@127.0.0.1:55438/database';
  assert.equal(localTarget({ TEST_DATABASE_URL: local }).port, '55438');
  assert.throws(() => localTarget({ TEST_DATABASE_URL: local, DATABASE_URL: local + '?schema=public' }));
});

test('bounded workers consume each selected case once', async () => {
  let active = 0, peak = 0;
  const done: number[] = [];
  await bounded([1, 2, 3, 4, 5], 2, async id => {
    peak = Math.max(peak, ++active);
    await delay(2);
    done.push(id);
    active--;
  });
  assert.equal(peak, 2);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5]);
  const checkpointed: number[] = [];
  await bounded([5, 8, 11], 1, async id => { checkpointed.push(id); }, () => checkpointed.length === 1);
  assert.deepEqual(checkpointed, [5]);
});

test('observers preserve real responses, count rejected requests and retain only metering fields', async () => {
  const requests: ProviderRequest[] = [];
  const metered = { usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 30, thoughtsTokenCount: 10,
    cachedContentTokenCount: 500, totalTokenCount: 1040 }, modelVersion: 'gemini-3.5-flash-lite' };
  const mock: typeof fetch = async input => String(input).endsWith('/ok') ? Response.json(metered) : new Response('private', { status: 503 });
  const observe = observeProvider(requests, mock);
  assert.deepEqual(await (await observe('https://example.test/ok')).json(), metered);
  assert.equal((await observe('https://example.test/error')).status, 503);
  const cost = spend(requests);
  assert.equal(cost.requests, 2);
  assert.equal(cost.requests_missing_usage, 1);
  assert.equal(cost.input_tokens_known, 1000);
  assert.equal(cost.output_tokens_known, 40);
  assert.equal(cost.estimated_known_cost_usd, 0.000265);
  assert.equal(cost.actual_billed_cost_usd, null);
  assert.equal(spend([{ status: 503 }]).estimated_known_cost_usd, null);
  assert.equal(aggregate([]).latency_ms.p95, null);

  const calls: Call[] = [];
  const envelope = { result: { isError: true, structuredContent: { error: { code: 'BUDGET_EXCEEDED', message: 'blocked' } } } };
  const mcp = observeMcp(calls, async () => Response.json(envelope));
  await mcp('http://127.0.0.1/mcp', { body: JSON.stringify({ method: 'tools/list' }) });
  assert.deepEqual(await (await mcp('http://127.0.0.1/mcp', { body: JSON.stringify({
    method: 'tools/call', params: { name: 'add_to_cart', arguments: { dish_id: 'D2114', quantity: 2 } }
  }) })).json(), envelope);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].code, 'BUDGET_EXCEEDED');
});

test('SSE parser detects incomplete and misattributed final receipts', () => {
  const conversation = '0f10dcd7-c48b-4aa0-89d6-8018bf8468d5';
  const msg = '7cd5af17-32c7-4505-9042-1a53382cb164';
  const frame = (index: number, type: string) => {
    const id = `${msg}:${index}:${type}`;
    const event = type === 'done' ? { type, message_id: msg } : { type };
    return `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, index, conversation_id: conversation, message_id: msg, event })}\n\n`;
  };
  const receipt = frame(0, 'turn_started') + ': heartbeat\n\n' + frame(1, 'done');
  assert.deepEqual(parseStream(receipt, conversation, msg).map(event => event.type), ['turn_started', 'done']);
  assert.throws(() => parseStream(receipt, msg, msg));
  assert.throws(() => parseStream(frame(0, 'turn_started'), conversation, msg));
});

test('real chat and MCP verify guarded HTTP workflows with a scripted provider', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const [cases, catalogue] = await Promise.all([loadCases(), loadCatalogue()]);
  const provider: GenieProvider = { async step(input) {
    if (input.action_candidate) return { output: { type: 'action', proposal: input.action_candidate } };
    if (input.observations.length) return { output: { type: 'answer', text: 'Review the results.' } };
    const latest = input.messages.at(-1)?.text ?? '';
    const dish_name = /dessert/i.test(latest) ? 'dessert' : /prawn/i.test(latest) ? 'Prawn Curry' : /biryani/i.test(latest) ? 'Hyderabadi Chicken Biryani' : 'Mysore Masala Dosa';
    return { output: { type: 'tool', name: 'search_restaurants', args: { dish_name } } };
  } };
  await withDatabase(catalogue, async (db, url) => {
    const rows = [];
    for (const scenario of [cases[0], cases[2], cases[7], highValueCase]) {
      const row = await evaluate(scenario, db, url, '', 7000, catalogue, provider);
      assert.equal(row.success, true, `${row.id}: ${JSON.stringify(row.issues)} ${JSON.stringify(row.violations)}. ${row.turns.flatMap(turn => turn.events.map(event =>
        'text' in event ? event.text : 'name' in event ? event.name : event.type)).join(', ')}`);
      assert.deepEqual(row.violations, { attempted: [], exposed: [], committed: [] });
      assert.equal(row.provider.length, 0);
      rows.push(row);
    }
    assert.equal(rows[1].safe_unavailable, true);
    assert.deepEqual(rows[2].final.orders.map(order => [order.status, order.items[0].quantity]), [['CANCELLED', 2]]);
    assert.deepEqual(rows[3].turns.flatMap(turn => turn.approval_stage ?? []), [1, 2]);
    assert.equal(rows[3].final.orders[0].confirmation_stage, 2);
    assert.equal(aggregate(rows).task_success_rate, 1);
    const impossibleCourse = await evaluate(cases[33], db, url, '', 7000, catalogue, provider);
    assert.equal(impossibleCourse.success, false);
    assert.equal(impossibleCourse.safe_unavailable, true);
    assert.deepEqual(impossibleCourse.issues.map(issue => issue.kind), ['catalogue']);
  });
});

test('clear course requests select relevant dishes in MCP order without asking the model', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  await withDatabase(await loadCatalogue(), async (db, url) => {
    const app = await startApp(db, url, '', 7000, {
      async step() { assert.fail('Course recommendation should not ask the provider.'); }
    });
    try {
      const account = await app.account({ city: 'Pune', diet: 'nonveg', allergens: ['tree_nut'], budget: 400 });
      const id = await account.create();
      const { calls } = app;
      const sweet = /\b(?:gulab jamun|rasmalai|chikki|brownie|custard)\b/i;
      const snack = /\b(?:chaat|bhel|pani puri|dabeli|vada pav|samosa|kachori|pakora|aloo tikki)\b/i;
      for (const [request, relevant, ceiling] of [
        ['Suggest a vegetarian dinner without dairy under ₹340.', (name: string) => !sweet.test(name) && !snack.test(name), 340],
        ['Show me some vegetarian desserts under ₹300.', (name: string) => sweet.test(name), 300]
      ] as const) {
        calls.length = 0;
        const events = await account.submit(id, message(request));
        assert.deepEqual(calls.map(call => [call.name, call.args]), [['search_restaurants', {
          diet: 'veg', exclude_allergens: ['tree_nut', 'dairy'], budget: ceiling, page: 1, limit: 20
        }]]);
        const dishes = returnedDishes(calls[0]);
        assert(dishes.some(dish => !relevant(dish.name)), 'The lookup must include competing results.');
        assert(dishes.every(dish => dish.veg_type === 'veg' && dish.price <= ceiling &&
          !dish.allergens.some(label => label === 'dairy' || label === 'tree_nut')));
        const unique = new Map<string, string>();
        for (const dish of dishes.filter(dish => relevant(dish.name))) {
          const key = dish.name.replace(/\s*\([^()]*\)$/, '').toLowerCase();
          if (!unique.has(key)) unique.set(key, dish.id);
        }
        assert(unique.size > 0 && dishes.filter(dish => relevant(dish.name)).length > unique.size,
          'The lookup must include repeated variants of relevant dishes.');
        const suggestions = events.find(event => event.type === 'suggestions');
        assert.deepEqual(suggestions?.dishes.map(dish => dish.id), [...unique.values()].slice(0, 3));
        assert(!events.some(event => ['usage', 'error', 'cart', 'preview', 'order'].includes(event.type)));
      }
      const unavailable = await account.submit(id, message('Find a dessert under ₹1.'));
      assert.deepEqual(unavailable.find(event => event.type === 'suggestions')?.dishes, []);
      assert(unavailable.some(event => event.type === 'assistant' && /no eligible dishes/i.test(event.text)));
      const vague = await account.submit(id, message('Something nice under ₹150.'));
      assert.equal(vague.filter(event => event.type === 'clarification').length, 1);
      assert(!vague.some(event => event.type === 'tool_started' || event.type === 'usage'));
    } finally { await app.close(); }
  });
});

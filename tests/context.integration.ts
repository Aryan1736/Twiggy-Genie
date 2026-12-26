import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, seedCatalogue } from '../scripts/catalogue.ts';
import { createApp } from '../server/app.ts';
import { readConfig } from '../server/config.ts';
import { createWeatherProvider } from '../server/context/weather.ts';
import { createDb } from '../server/db.ts';
import type { GenieProvider } from '../server/genie/provider.ts';
import { genieContextResponse } from '../shared/context.ts';
import { chatFrame, type ChatFrame } from '../shared/chat.ts';
import { testDatabaseTarget } from './test-database.ts';

const dbUrl = process.env.TEST_DATABASE_URL;
const run = dbUrl ? test : test.skip;

function parseSseFrames(text: string): ChatFrame[] {
  const frames: ChatFrame[] = [];
  for (const block of text.split('\n\n')) {
    const dataLine = block.split('\n').find(line => line.startsWith('data: '));
    if (!dataLine) continue;
    frames.push(chatFrame.parse(JSON.parse(dataLine.slice(6))));
  }
  return frames;
}

import assert from 'node:assert/strict';
run('contextual recommendations use authenticated MCP, enforce policy, and degrade gracefully', async () => {
  const target = testDatabaseTarget(process.env);
  const schema = 'twiggy_ctx_' + randomUUID().replaceAll('-', '');
  target.searchParams.set('schema', schema);
  const db = createDb(target.href);
  await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  const cli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
  const migrateEnv = { ...process.env, DATABASE_URL: target.href, DATABASE_URL_UNPOOLED: target.href };
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { env: migrateEnv, stdio: 'ignore', timeout: 60_000 });
  await seedCatalogue(db, await loadCatalogue());
  // Fixed IST time: 19:30 IST (14:00 UTC) -> dinner
  let now = new Date('2026-12-22T14:00:00.000Z');
  const weatherFetchCalls: string[] = [];
  let failWeather = false;

  const weatherProvider = createWeatherProvider({
    enabled: true,
    clock: () => now,
    fetchImpl: async (url) => {
      weatherFetchCalls.push(String(url));
      if (failWeather) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({
        current_units: { temperature_2m: '°C', precipitation: 'mm' },
        current: {
          time: Math.floor(now.getTime() / 1000),
          temperature_2m: 23.5,
          apparent_temperature: 24.0,
          precipitation: 2.1,
          weather_code: 63,
          is_day: 0,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const provider: GenieProvider = {
    async step(input) {
      const latest = input.messages.at(-1)?.text ?? '';
      if (!input.observations.length) {
        if (/make it two/i.test(latest)) {
          const item = input.cart_summary?.items[0];
          return item?.dish_id
            ? { output: { type: 'tool', name: 'edit_cart', args: { action: 'set_quantity', dish_id: item.dish_id, quantity: 2 } } }
            : { output: { type: 'clarify', text: 'Which item should I update?' } };
        }
        return { output: { type: 'tool', name: 'search_restaurants', args: {} } };
      }
      if (/mausam/i.test(latest)) {
        assert.equal(input.time_context?.weather, undefined);
        return { output: { type: 'answer', text: 'Weather data abhi available nahi hai, par ye eligible Mumbai options hain.' } };
      }
      if (/weather/i.test(latest)) {
        assert.equal(input.time_context?.weather, 'RAINY');
        assert.equal(input.time_context?.meal_period, 'dinner');
        return { output: { type: 'answer', text: 'It is rainy in Mumbai — here are warm eligible dinner options.' } };
      }
      const last = input.observations.at(-1);
      if (last && 'error' in last && last.error) return { output: { type: 'answer', text: last.detail ?? last.error } };
      return { output: { type: 'answer', text: 'Updated.' } };
    }
  };

  const config = readConfig({
    NODE_ENV: 'test',
    DATABASE_URL: target.href,
    APP_ORIGIN: 'http://127.0.0.1:0',
    WEATHER_ENABLED: 'true',
  });
  const app = createApp(db, config, () => undefined, () => now, { weatherProvider, provider });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  config.PORT = port;
  config.APP_ORIGIN = origin;

  let cookie = '';
  const headers = (csrf = false): Record<string, string> => ({
    'content-type': 'application/json',
    ...(cookie ? { cookie } : {}),
    ...(csrf ? { 'x-twiggy-csrf': '1', origin } : {}),
  });

  try {
    // 1. Unauthenticated context request fails with 401
    const unauthCtx = await fetch(`${origin}/api/genie/context`);
    assert.equal(unauthCtx.status, 401);

    // 2. Sign up veg, peanut-allergic user in Mumbai with ₹350 budget
    const email = `ctx-${randomUUID().slice(0, 8)}@example.test`;
    const signup = await fetch(`${origin}/api/auth/signup`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({
        email,
        password: 'CorrectHorseBatteryStaple1!',
        profile: { city: 'Mumbai', diet: 'veg', allergens: ['peanut'], budget: 350, address: '12 Marine Drive' },
      }),
    });
    assert.equal(signup.status, 201);
    cookie = signup.headers.getSetCookie()[0].split(';')[0];

    // 3. Authenticated GET /api/genie/context returns validated city, meal period, rainy weather & attribution
    const ctxRes = await fetch(`${origin}/api/genie/context`, { headers: { cookie } });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.headers.get('cache-control'), 'no-store');
    const ctx = genieContextResponse.parse(await ctxRes.json());
    assert.equal(ctx.city, 'Mumbai');
    assert.equal(ctx.meal_period, 'dinner');
    assert.equal(ctx.weather_status, 'available');
    assert.equal(ctx.weather?.condition, 'RAINY');
    assert.equal(ctx.attribution?.name, 'Open-Meteo');
    assert.equal(weatherFetchCalls.length, 1);
    // Ensure zero private user data leaked in outbound weather URL
    assert.ok(!weatherFetchCalls[0].includes(email));
    assert.ok(!weatherFetchCalls[0].includes('Marine'));
    assert.ok(!weatherFetchCalls[0].includes('peanut'));

    // 4. Create conversation and ask contextual weather request
    const convRes = await fetch(`${origin}/api/genie/conversations`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({}),
    });
    assert.equal(convRes.status, 201);
    const { id: convId } = await convRes.json() as { id: string };

    const msgRes = await fetch(`${origin}/api/genie/conversations/${convId}/messages`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({ message_id: randomUUID(), text: "Suggest something based on today's weather." }),
    });
    assert.equal(msgRes.status, 200);
    const frames = parseSseFrames(await msgRes.text());
    assert.ok(frames.some(f => f.event.type === 'tool' && f.event.name === 'search_restaurants' && f.event.outcome === 'success'));
    const suggestions = frames.find(f => f.event.type === 'suggestions')?.event;
    assert.ok(suggestions && suggestions.type === 'suggestions' && suggestions.dishes.length > 0);
    const assistant = frames.find(f => f.event.type === 'assistant')?.event;
    assert.ok(assistant && assistant.type === 'assistant' && /rainy in Mumbai/i.test(assistant.text));

    // Verify all returned dishes exist in DB, belong to Mumbai open restaurants, respect veg/peanut/budget
    for (const d of suggestions.dishes) {
      const row = await db.dish.findUnique({ where: { id: d.id }, include: { restaurant: true } });
      assert.ok(row, `dish ${d.id} must exist`);
      assert.equal(row.restaurant.city, 'Mumbai');
      assert.equal(row.restaurant.is_open, true);
      assert.equal(row.veg_type, 'veg');
      assert.ok(!row.allergens.includes('peanut'));
      assert.ok(row.price <= 350);
    }

    // 5. Verify zero automatic cart mutation or order creation
    const cartRes = await fetch(`${origin}/api/cart`, { headers: { cookie } });
    const cart = await cartRes.json() as { items: unknown[] };
    assert.equal(cart.items.length, 0);

    // 6. Weather failure leaves context usable and hides weather
    failWeather = true;
    // Advance clock past cache TTL
    now = new Date(now.getTime() + 16 * 60 * 1000);
    const failCtxRes = await fetch(`${origin}/api/genie/context`, { headers: { cookie } });
    assert.equal(failCtxRes.status, 200);
    const failCtx = genieContextResponse.parse(await failCtxRes.json());
    assert.equal(failCtx.weather_status, 'unavailable');
    assert.equal(failCtx.weather, null);
    assert.equal(failCtx.attribution, null);
    assert.ok(failCtx.prompts.length >= 1);

    // 7. Follow-up contextual chat during weather outage gives truthful fallback with real MCP dishes
    const fallbackRes = await fetch(`${origin}/api/genie/conversations/${convId}/messages`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({ message_id: randomUUID(), text: 'Aaj mausam ke hisaab se kuch suggest karo.' }),
    });
    assert.equal(fallbackRes.status, 200);
    const fallbackFrames = parseSseFrames(await fallbackRes.text());
    const fallbackText = fallbackFrames.find(f => f.event.type === 'assistant')?.event;
    assert.ok(fallbackText && fallbackText.type === 'assistant' && /available nahi hai/i.test(fallbackText.text));

    // 8. Evaluation bearer token is rejected on account-only GET /api/genie/context
    const evalTokenRes = await fetch(`${origin}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ city: 'Mumbai', diet: 'veg', allergens: ['peanut'], budget: 350 }),
    });
    assert.equal(evalTokenRes.status, 200);
    const { token: evalToken } = await evalTokenRes.json() as { token: string };
    const evalCtxRes = await fetch(`${origin}/api/genie/context`, {
      headers: { authorization: `Bearer ${evalToken}` },
    });
    assert.equal(evalCtxRes.status, 401);

    // 9. Conversation continuity: pick a contextual dish -> quantity edit -> preview (zero auto-order)
    const picked = suggestions.dishes[0];
    const cartAddRes = await fetch(`${origin}/api/genie/conversations/${convId}/messages`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({
        message_id: randomUUID(),
        text: `Add 1 ${picked.name}.`,
        action: { type: 'add', args: { dish_id: picked.id, restaurant_id: picked.restaurant_id, quantity: 1 } },
      }),
    });
    assert.equal(cartAddRes.status, 200);
    const addFrames = parseSseFrames(await cartAddRes.text());
    assert.ok(addFrames.some(f => f.event.type === 'cart' && f.event.cart.items.length === 1));

    // Quantity mutation through agent loop enforces policy and budget
    const qtyRes = await fetch(`${origin}/api/genie/conversations/${convId}/messages`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({ message_id: randomUUID(), text: 'Make it two.' }),
    });
    assert.equal(qtyRes.status, 200);
    const qtyFrames = parseSseFrames(await qtyRes.text());
    const qtyCart = qtyFrames.find(f => f.event.type === 'cart')?.event;
    const qtyError = qtyFrames.find(f => f.event.type === 'error')?.event;
    const qtyMsg = qtyFrames.find(f => f.event.type === 'assistant')?.event;
    if (picked.price * 2 <= 350) {
      assert.ok(qtyCart && qtyCart.type === 'cart' && qtyCart.cart.items[0].quantity === 2);
    } else {
      // Budget policy must reject bringing the cart over ₹350 (friendly assistant reply or typed error).
      assert.ok(
        (qtyError && qtyError.type === 'error' && qtyError.code === 'BUDGET_EXCEEDED') ||
        (qtyMsg && qtyMsg.type === 'assistant' && /budget|exceed|350/i.test(qtyMsg.text))
      );
      const unchangedCart = await (await fetch(`${origin}/api/cart`, { headers: { cookie } })).json() as { items: Array<{ quantity: number }> };
      assert.equal(unchangedCart.items[0].quantity, 1);
    }

    // Checkout produces authoritative preview only — zero automatic order placement
    const previewRes = await fetch(`${origin}/api/genie/conversations/${convId}/messages`, {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify({ message_id: randomUUID(), text: 'Checkout.' }),
    });
    assert.equal(previewRes.status, 200);
    const previewFrames = parseSseFrames(await previewRes.text());
    assert.ok(previewFrames.some(f => f.event.type === 'preview'));
    assert.equal(await db.order.count({ where: { restaurant_id: picked.restaurant_id } }), 0);

    // 10. Jain + unsupported onion/garlic allergy fails closed even alongside weather phrasing
    const jainSignup = await fetch(`${origin}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-twiggy-csrf': '1', origin },
      body: JSON.stringify({
        email: `ctx-jain-${randomUUID().slice(0, 8)}@example.test`,
        password: 'CorrectHorseBatteryStaple1!',
        profile: { city: 'Mumbai', diet: 'jain', allergens: [], budget: 400, address: '5 Colaba' },
      }),
    });
    assert.equal(jainSignup.status, 201);
    const jainCookie = jainSignup.headers.getSetCookie()[0].split(';')[0];
    const jainConvRes = await fetch(`${origin}/api/genie/conversations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: jainCookie, 'x-twiggy-csrf': '1', origin },
      body: JSON.stringify({}),
    });
    const { id: jainConvId } = await jainConvRes.json() as { id: string };
    const onionRes = await fetch(`${origin}/api/genie/conversations/${jainConvId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: jainCookie, 'x-twiggy-csrf': '1', origin },
      body: JSON.stringify({ message_id: randomUUID(), text: 'Rainy evening snack without onion and garlic.' }),
    });
    assert.equal(onionRes.status, 200);
    const onionFrames = parseSseFrames(await onionRes.text());
    assert.ok(onionFrames.some(f => f.event.type === 'clarification' && /cannot verify/i.test(f.event.text)));
    assert.ok(!onionFrames.some(f => f.event.type === 'suggestions'));
  } finally {
    await (app.locals.closeOrderStreams?.() ?? Promise.resolve());
    await (app.locals.closeGroupStreams?.() ?? Promise.resolve());
    await (app.locals.drainChat?.() ?? Promise.resolve());
    await new Promise<void>(resolve => server.close(() => resolve()));
    await db.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`).catch(() => undefined);
    await db.$disconnect();
  }
});

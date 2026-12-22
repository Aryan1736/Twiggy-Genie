import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContextualPrompts,
  contextualIntroText,
  matchesMealPeriod,
  matchesWeatherCondition,
  rankByContext,
} from '../server/context/recommendations.ts';
import { mealPeriodForHour, resolveTimeContext } from '../server/context/time.ts';
import {
  buildOpenMeteoUrl,
  classifyWeather,
  createWeatherProvider,
  OPEN_METEO_ENDPOINT,
  parseOpenMeteoResponse,
  WEATHER_CACHE_TTL_MS,
  WEATHER_FAILURE_COOLDOWN_MS,
} from '../server/context/weather.ts';
import { contextualRequest, mutationIntent, orderRequest } from '../server/genie/language.ts';
import { cityPoints } from '../shared/http.ts';

function jsonResponse(body: unknown, status = 200, contentType = 'application/json; charset=utf-8'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

function validOpenMeteoPayload(overrides: Partial<{
  time: number;
  temperature_2m: number;
  apparent_temperature: number;
  precipitation: number;
  weather_code: number;
  is_day: 0 | 1;
}> = {}) {
  return {
    current_units: { temperature_2m: '°C', precipitation: 'mm' },
    current: {
      time: Math.floor(Date.UTC(2026, 11, 22, 12, 0, 0) / 1000),
      temperature_2m: 26.4,
      apparent_temperature: 27.1,
      precipitation: 0,
      weather_code: 0,
      is_day: 1 as const,
      ...overrides,
    },
  };
}

test('time context resolves all Asia/Kolkata meal period boundaries and midnight UTC->IST', () => {
  // Exact hour boundaries
  assert.equal(mealPeriodForHour(5), 'breakfast');
  assert.equal(mealPeriodForHour(10), 'breakfast');
  assert.equal(mealPeriodForHour(11), 'lunch');
  assert.equal(mealPeriodForHour(14), 'lunch');
  assert.equal(mealPeriodForHour(15), 'afternoon_snack');
  assert.equal(mealPeriodForHour(17), 'afternoon_snack');
  assert.equal(mealPeriodForHour(18), 'dinner');
  assert.equal(mealPeriodForHour(22), 'dinner');
  assert.equal(mealPeriodForHour(23), 'late_night');
  assert.equal(mealPeriodForHour(0), 'late_night');
  assert.equal(mealPeriodForHour(4), 'late_night');

  // UTC 18:30 -> IST 00:00 (midnight)
  const istMidnight = resolveTimeContext(new Date('2026-12-22T18:30:00.000Z'));
  assert.equal(istMidnight.timezone, 'Asia/Kolkata');
  assert.equal(istMidnight.hour, 0);
  assert.equal(istMidnight.minute, 0);
  assert.equal(istMidnight.mealPeriod, 'late_night');

  // UTC 02:00 -> IST 07:30 (breakfast)
  const istMorning = resolveTimeContext(new Date('2026-12-22T02:00:00.000Z'));
  assert.equal(istMorning.hour, 7);
  assert.equal(istMorning.minute, 30);
  assert.equal(istMorning.mealPeriod, 'breakfast');
  assert.equal(istMorning.greeting, 'Good morning');

  // UTC 05:29 -> IST 10:59 (breakfast) vs UTC 05:30 -> IST 11:00 (lunch)
  assert.equal(resolveTimeContext(new Date('2026-12-22T05:29:00.000Z')).mealPeriod, 'breakfast');
  assert.equal(resolveTimeContext(new Date('2026-12-22T05:30:00.000Z')).mealPeriod, 'lunch');
  // UTC 12:29 -> IST 17:59 (afternoon_snack) vs UTC 12:30 -> IST 18:00 (dinner)
  assert.equal(resolveTimeContext(new Date('2026-12-22T12:29:00.000Z')).mealPeriod, 'afternoon_snack');
  assert.equal(resolveTimeContext(new Date('2026-12-22T12:30:00.000Z')).mealPeriod, 'dinner');
  // UTC 17:29 -> IST 22:59 (dinner) vs UTC 17:30 -> IST 23:00 (late_night)
  assert.equal(resolveTimeContext(new Date('2026-12-22T17:29:00.000Z')).mealPeriod, 'dinner');
  assert.equal(resolveTimeContext(new Date('2026-12-22T17:30:00.000Z')).mealPeriod, 'late_night');
});

test('weather classification handles RAINY precedence, HOT/COOL thresholds, and ignores cloud cover', () => {
  // Cloud cover alone (code 3) is NOT rain.
  assert.equal(classifyWeather({ temperature_c: 25, weather_code: 3, precipitation_mm: 0 }), 'NEUTRAL');
  // Precipitation code or >0 mm overrides temperature.
  assert.equal(classifyWeather({ temperature_c: 35, weather_code: 61, precipitation_mm: 0 }), 'RAINY');
  assert.equal(classifyWeather({ temperature_c: 15, weather_code: 3, precipitation_mm: 0.4 }), 'RAINY');
  // Exact thresholds
  assert.equal(classifyWeather({ temperature_c: 32, weather_code: 0, precipitation_mm: 0 }), 'HOT');
  assert.equal(classifyWeather({ temperature_c: 31.9, weather_code: 0, precipitation_mm: 0 }), 'NEUTRAL');
  assert.equal(classifyWeather({ temperature_c: 18, weather_code: 0, precipitation_mm: 0 }), 'COOL');
  assert.equal(classifyWeather({ temperature_c: 18.1, weather_code: 0, precipitation_mm: 0 }), 'NEUTRAL');
});

test('Open-Meteo parser validates bounds, WMO codes, freshness, and URL privacy', () => {
  const now = new Date('2026-12-22T12:05:00.000Z');
  const ok = parseOpenMeteoResponse(validOpenMeteoPayload(), now);
  assert.ok(ok);
  assert.equal(ok.condition, 'NEUTRAL');
  assert.equal(ok.temperature_c, 26.4);
  assert.equal(ok.source, 'open_meteo');

  // Unknown WMO code
  assert.equal(parseOpenMeteoResponse(validOpenMeteoPayload({ weather_code: 42 }), now), null);
  // Out-of-bounds temperature
  assert.equal(parseOpenMeteoResponse(validOpenMeteoPayload({ temperature_2m: 99 }), now), null);
  // NaN / non-finite
  assert.equal(parseOpenMeteoResponse(validOpenMeteoPayload({ temperature_2m: Number.NaN }), now), null);
  // Stale observation (> 2 hours old)
  const staleTime = Math.floor(now.getTime() / 1000) - 3 * 3600;
  assert.equal(parseOpenMeteoResponse(validOpenMeteoPayload({ time: staleTime }), now), null);

  // URL contains only fixed endpoint, city-level coords, and weather query params.
  const url = new URL(buildOpenMeteoUrl(cityPoints.Mumbai.lat, cityPoints.Mumbai.lng));
  assert.equal(`${url.origin}${url.pathname}`, OPEN_METEO_ENDPOINT);
  assert.deepEqual([...url.searchParams.keys()].sort(), [
    'current', 'latitude', 'longitude', 'precipitation_unit', 'temperature_unit', 'timeformat', 'timezone',
  ]);
  assert.equal(url.searchParams.get('latitude'), String(cityPoints.Mumbai.lat));
  assert.equal(url.searchParams.get('longitude'), String(cityPoints.Mumbai.lng));
});

test('weather provider enforces cache TTL, expiry, deduplication, cooldown, disabled mode, and unsupported city', async () => {
  let nowMs = Date.UTC(2026, 11, 22, 12, 5, 0);
  const clock = () => new Date(nowMs);
  let calls = 0;

  // Disabled provider never calls fetch
  const disabled = createWeatherProvider({
    enabled: false,
    clock,
    fetchImpl: async () => { calls++; throw new Error('Should not call'); },
  });
  assert.equal((await disabled.getCurrent('Bengaluru')).status, 'disabled');
  assert.equal(calls, 0);

  // Concurrent deduplication + cache hit + cache expiry
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider = createWeatherProvider({
    enabled: true,
    clock,
    fetchImpl: async () => {
      calls++;
      await gate;
      return jsonResponse(validOpenMeteoPayload({ time: Math.floor(nowMs / 1000), temperature_2m: 33 }));
    },
  });
  const pending = Promise.all([provider.getCurrent('Bengaluru'), provider.getCurrent('bengaluru')]);
  release();
  const [r1, r2] = await pending;
  assert.equal(calls, 1);
  assert.equal(r1.status, 'available');
  assert.equal(r2.status, 'available');
  assert.equal(r1.weather?.condition, 'HOT');

  // Cache hit within TTL
  const r3 = await provider.getCurrent('Bengaluru');
  assert.equal(r3.status, 'available');
  assert.equal(r3.cached, true);
  assert.equal(calls, 1);

  // Unsupported city never calls fetch
  assert.equal((await provider.getCurrent('Atlantis')).status, 'unavailable');
  assert.equal(calls, 1);

  // Cache expiry triggers refresh
  nowMs += WEATHER_CACHE_TTL_MS + 1_000;
  const r4 = await provider.getCurrent('Bengaluru');
  assert.equal(r4.status, 'available');
  assert.equal(r4.cached, false);
  assert.equal(calls, 2);

  // Failure cooldown on HTTP 429 / 503 / invalid JSON / timeout
  for (const scenario of ['429', '503', 'invalid_json', 'timeout'] as const) {
    let failCalls = 0;
    let failNow = Date.UTC(2026, 11, 22, 12, 5, 0);
    const failProvider = createWeatherProvider({
      enabled: true,
      clock: () => new Date(failNow),
      timeoutMs: 30,
      fetchImpl: async (_url, init) => {
        failCalls++;
        if (scenario === '429') return jsonResponse({ error: true }, 429);
        if (scenario === '503') return jsonResponse({ error: true }, 503);
        if (scenario === 'invalid_json') return new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      },
    });
    const first = await failProvider.getCurrent('Delhi');
    assert.equal(first.status, 'unavailable', scenario);
    assert.equal(failCalls, 1, scenario);
    // Cooldown suppresses immediate retry
    const second = await failProvider.getCurrent('Delhi');
    assert.equal(second.status, 'unavailable', scenario);
    assert.equal(failCalls, 1, scenario);
    // After cooldown expires, provider retries once
    failNow += WEATHER_FAILURE_COOLDOWN_MS + 1_000;
    await failProvider.getCurrent('Delhi');
    assert.equal(failCalls, 2, scenario);
  }
});

test('contextual intent parser handles English, Hinglish, Hindi and preserves explicit dish/safety boundaries', () => {
  assert.deepEqual(contextualRequest('What should I eat right now?'), { kind: 'both' });
  assert.deepEqual(contextualRequest('Suggest breakfast.'), { kind: 'time', explicitMeal: 'breakfast' });
  assert.deepEqual(contextualRequest('What should I have for lunch?'), { kind: 'time', explicitMeal: 'lunch' });
  assert.deepEqual(contextualRequest('Recommend an evening snack.'), { kind: 'time', explicitMeal: 'afternoon_snack' });
  assert.deepEqual(contextualRequest('Something for dinner.'), { kind: 'time', explicitMeal: 'dinner' });
  assert.deepEqual(contextualRequest("Suggest something based on today's weather."), { kind: 'weather', userWeather: undefined });
  assert.deepEqual(contextualRequest('What should I eat on a rainy day?'), { kind: 'weather', userWeather: 'RAINY' });
  assert.deepEqual(contextualRequest('Something refreshing in this heat.'), { kind: 'weather', userWeather: 'HOT' });
  assert.deepEqual(contextualRequest('Something warm for cold weather.'), { kind: 'weather', userWeather: 'COOL' });

  // Hinglish & Hindi
  assert.deepEqual(contextualRequest('Abhi kya khaun?'), { kind: 'both' });
  assert.deepEqual(contextualRequest('Subah ke liye kuch batao.'), { kind: 'time', explicitMeal: 'breakfast' });
  assert.deepEqual(contextualRequest('Aaj mausam ke hisaab se kuch suggest karo.'), { kind: 'weather', userWeather: undefined });
  assert.deepEqual(contextualRequest('Baarish mein kuch garam chahiye.'), { kind: 'weather', userWeather: 'RAINY' });
  assert.deepEqual(contextualRequest('Garmi mein kuch thanda batao.'), { kind: 'weather', userWeather: 'HOT' });
  assert.deepEqual(contextualRequest('आज मौसम के हिसाब से कुछ बताओ।'), { kind: 'weather', userWeather: undefined });

  // Non-hijack boundaries
  assert.equal(contextualRequest('I want pizza for dinner.'), undefined);
  assert.equal(contextualRequest('Add masala dosa to my cart'), undefined);
  assert.equal(contextualRequest('Find Chinese dinner'), undefined);
  assert.equal(contextualRequest('Suggest dinner based on my past orders'), undefined);
  assert.equal(contextualRequest('yes'), undefined);
  assert.equal(mutationIntent('Suggest something based on today\'s weather.'), undefined);
  assert.equal(orderRequest('Baarish mein kuch garam chahiye.'), undefined);
});

test('contextual ranking respects meal, weather, preference tie-break, and grounded messaging', () => {
  assert.equal(matchesMealPeriod('breakfast', 'Masala Dosa'), true);
  assert.equal(matchesMealPeriod('breakfast', 'Chocolate Brownie'), false);
  assert.equal(matchesWeatherCondition('RAINY', 'Pav Bhaji'), true);
  assert.equal(matchesWeatherCondition('HOT', 'Fruit Custard'), true);

  const dishes = [
    { id: 'D0001', name: 'Chocolate Brownie', cuisine: 'Desserts' },
    { id: 'D0002', name: 'Masala Dosa', cuisine: 'South Indian' },
    { id: 'D0003', name: 'Idli Sambar', cuisine: 'South Indian' },
    { id: 'D0004', name: 'Pav Bhaji', cuisine: 'Street Food' },
  ];
  const rainyEvening = rankByContext(dishes, { mealPeriod: 'dinner', weatherCondition: 'RAINY' });
  assert.equal(rainyEvening[0].dish.id, 'D0002'); // dinner + rainy
  assert.ok(rainyEvening.slice(0, 3).some(r => r.dish.id === 'D0004'));
  assert.equal(rainyEvening[3].dish.id, 'D0001'); // brownie matches neither

  // Preference memory breaks ties inside same contextual score
  const withPref = rankByContext(dishes, { mealPeriod: 'breakfast' }, (a, b) =>
    (b.id === 'D0003' ? 1 : 0) - (a.id === 'D0003' ? 1 : 0)
  );
  assert.equal(withPref[0].dish.id, 'D0003');

  // Provider weather vs user-stated weather wording
  const providerRain = contextualIntroText({
    lang: 'en', city: 'Mumbai', mealPeriod: 'dinner', weatherCondition: 'RAINY',
    weatherSource: 'provider', weatherUnavailable: false, temperatureC: 24, isFallback: false,
  });
  assert.match(providerRain, /It's rainy in Mumbai \(24°C\)/);

  const userRain = contextualIntroText({
    lang: 'en', city: 'Mumbai', mealPeriod: 'dinner', weatherCondition: 'RAINY',
    weatherSource: 'user_stated', weatherUnavailable: false, isFallback: false,
  });
  assert.match(userRain, /For rainy-day cravings/);
  assert.doesNotMatch(userRain, /It's rainy in/);

  const unavailable = contextualIntroText({
    lang: 'en', city: 'Mumbai', mealPeriod: 'lunch', weatherSource: 'none',
    weatherUnavailable: true, isFallback: false,
  });
  assert.match(unavailable, /Live weather isn't available/);

  const prompts = buildContextualPrompts(resolveTimeContext(new Date('2026-12-22T02:00:00.000Z')), null);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].id, 'meal-breakfast');
});

test('P14-R regressions: snow vs rain WMO codes, streaming body limit, body timeout, freshness expiry during TTL, and Section 7 routing', async () => {
  // Snow WMO codes without liquid rain must NOT be labelled RAINY.
  assert.equal(classifyWeather({ temperature_c: -1, weather_code: 71, precipitation_mm: 0 }), 'COOL');
  assert.equal(classifyWeather({ temperature_c: 20, weather_code: 85, precipitation_mm: 0 }), 'NEUTRAL');
  assert.equal(classifyWeather({ temperature_c: 25, weather_code: 95, precipitation_mm: 0 }), 'RAINY');
  // Inconsistent clear code with positive precipitation still classifies RAINY.
  assert.equal(classifyWeather({ temperature_c: 26, weather_code: 0, precipitation_mm: 0.5 }), 'RAINY');

  // Oversized chunked response without Content-Length is rejected while streaming.
  let nowMs = Date.UTC(2026, 11, 22, 12, 5, 0);
  const clock = () => new Date(nowMs);
  const oversizedProvider = createWeatherProvider({
    enabled: true,
    clock,
    fetchImpl: async () => {
      const chunk = new Uint8Array(8 * 1024).fill(0x20);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 3) { controller.close(); return; }
          sent++;
          controller.enqueue(chunk);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal((await oversizedProvider.getCurrent('Pune')).status, 'unavailable');

  // Timeout during response body consumption aborts cleanly and triggers cooldown.
  let bodyTimeoutCalls = 0;
  const bodyTimeoutProvider = createWeatherProvider({
    enabled: true,
    clock,
    timeoutMs: 30,
    fetchImpl: async () => {
      bodyTimeoutCalls++;
      const body = new ReadableStream<Uint8Array>({
        start() {
          // Never enqueues or closes.
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal((await bodyTimeoutProvider.getCurrent('Chennai')).status, 'unavailable');
  assert.equal((await bodyTimeoutProvider.getCurrent('Chennai')).status, 'unavailable');
  assert.equal(bodyTimeoutCalls, 1);

  // Cached observation crossing 2-hour freshness limit before 15-min TTL expires is evicted.
  let freshCalls = 0;
  const almostStaleMs = nowMs - (115 * 60 * 1000); // 1h55m old -> fresh initially, stale after 10 min (< 15 min TTL)
  const freshnessProvider = createWeatherProvider({
    enabled: true,
    clock,
    fetchImpl: async () => {
      freshCalls++;
      return jsonResponse(validOpenMeteoPayload({ time: Math.floor((freshCalls === 1 ? almostStaleMs : nowMs) / 1000) }));
    },
  });
  const firstFresh = await freshnessProvider.getCurrent('Hyderabad');
  assert.equal(firstFresh.status, 'available');
  assert.equal(freshCalls, 1);
  // Advance 10 minutes: cache TTL (15 min) has NOT expired, but observation is now 2h05m old.
  nowMs += 10 * 60 * 1000;
  const secondFresh = await freshnessProvider.getCurrent('Hyderabad');
  assert.equal(secondFresh.status, 'available');
  assert.equal(secondFresh.cached, false);
  assert.equal(freshCalls, 2);

  // Section 7 non-hijack boundaries.
  for (const blocked of [
    'I want pizza right now.',
    'Recommend Chinese food for dinner.',
    'Suggest a rainy-day dessert.',
    'Add two samosas.',
    'Add the second one.',
    'Make it two.',
    'Checkout now.',
    'Yes, place the order.',
    'Cancel my order now.',
    "Don't cancel my order.",
    'Recommend something based on my past orders.',
    'Abhi order kar do.',
    'Add nahi karna.',
    'अभी मेरा ऑर्डर रद्द मत करो।',
  ]) {
    assert.equal(contextualRequest(blocked), undefined, `must not hijack: ${blocked}`);
  }
});

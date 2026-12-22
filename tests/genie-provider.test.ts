import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGeminiProvider } from '../server/genie/gemini.ts';
import { executionBudget, pauseForPacing } from '../server/genie/execution-budget.ts';
import { retryAfterMs, retryGemini } from '../server/genie/gemini-retry.ts';
import type { ProviderInput } from '../server/genie/provider.ts';
import { observeProvider, type ProviderRequest } from '../evals/observe.ts';
import { evaluationPacer } from '../evals/pacing.ts';
import { spend } from '../evals/report.ts';

function input(controller = new AbortController()): ProviderInput {
  return { messages: [{ role: 'user', text: 'Show a menu.' }], tools: [], observations: [],
    saved: { city: 'Mumbai', diet: 'veg', allergens: [] }, shopping: {}, checkout_pending: false,
    clarification: null, signal: controller.signal };
}

test('Gemini retries the same HTTP generation after 503 and 429 and records every attempt', async () => {
  const requests: ProviderRequest[] = [];
  const times: number[] = [];
  const payloads: string[] = [];
  const pacer = evaluationPacer(450);
  const transport: typeof fetch = async (_url, init) => {
    times.push(performance.now());
    payloads.push(String(init?.body));
    if (times.length === 1) return Response.json({ error: { message: 'Unavailable' } }, { status: 503 });
    if (times.length === 2) return Response.json({ error: { message: 'Per minute limit reached' } },
      { status: 429, headers: { 'Retry-After': '1' } });
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'Ready.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 78 } });
  };
  const provider = createGeminiProvider('synthetic-key', undefined, observeProvider(requests, transport, pacer.markAttempt), pacer.gate);
  let receiptCount = 0;
  const result = await provider.step({ ...input(), onRequest: () => receiptCount++ });
  assert.deepEqual(result.output, { type: 'answer', text: 'Ready.' });
  assert.deepEqual(requests.map(request => request.status), [503, 429, 200]);
  assert.equal(receiptCount, 3);
  assert.equal(new Set(payloads).size, 1);
  assert(times[1] - times[0] >= 449);
  assert(times[2] - times[1] >= 999);
  const metering = spend(requests);
  assert.equal(metering.requests_missing_usage, 2);
  assert.equal(metering.failures, 2);
  assert.equal(metering.output_tokens_known, 8);
});

test('Gemini stops on daily quota, a cooldown beyond its deadline, and nontransient client errors', async () => {
  const daily = { error: { message: 'Quota exceeded', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
    violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }] }] } };
  for (const [status, body, headers, code] of [
    [429, daily, {}, 'PROVIDER_QUOTA_EXHAUSTED'],
    [429, {}, { 'Retry-After': '60' }, 'PROVIDER_RATE_LIMIT'],
    [429, { error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '60.2s' }] } }, {}, 'PROVIDER_RATE_LIMIT'],
    [403, {}, {}, 'PROVIDER_AUTH']
  ] as const) {
    let attempts = 0;
    const provider = createGeminiProvider('synthetic-key', undefined, async () => {
      attempts++;
      return Response.json(body, { status, headers: new Headers(headers as Record<string, string>) });
    });
    await assert.rejects(provider.step(input()), { code });
    assert.equal(attempts, 1);
  }
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:08 GMT', 1000), 7000);
  assert.equal(retryAfterMs('bad header'), 0);
});

test('retry cap and abort prevent unbounded or late attempts', async () => {
  let calls = 0;
  const fail: typeof fetch = async () => { calls++; return new Response('', { status: 503 }); };
  const response = await retryGemini(fail, new AbortController().signal, performance.now() + 5000)('https://example.test');
  assert.equal(response.status, 503);
  assert.equal(calls, 3);
  const controller = new AbortController();
  const aborted = retryGemini(async () => {
    const first = await fail('https://example.test');
    controller.abort();
    return first;
  }, controller.signal, performance.now() + 5000);
  await assert.rejects(aborted('https://example.test'), { name: 'AbortError' });
  assert.equal(calls, 4);
});

test('Gemini passes a single host deadline through to the paced retry gate', async () => {
  let sends = 0;
  const deadlines: number[] = [];
  const deadline = performance.now() + 5000;
  const provider = createGeminiProvider('synthetic-key', undefined, async () => {
    sends++;
    return Response.json({ error: { message: 'Temporarily unavailable' } }, { status: 503 });
  }, async (_signal, expires) => {
    deadlines.push(expires);
    return deadlines.length === 1;
  });
  await assert.rejects(provider.step({ ...input(), deadline }), { code: 'PROVIDER_UNAVAILABLE' });
  assert.deepEqual(deadlines, [deadline, deadline]);
  assert.equal(sends, 1);
});

test('8 RPM pacing can outlast seven remaining execution seconds without consuming them', async () => {
  const pacer = evaluationPacer();
  const turn = executionBudget(7000);
  const step = executionBudget(7000);
  const wall = AbortSignal.timeout(12_000);
  const signal = AbortSignal.any([wall, turn.signal, step.signal]);
  const deadline = () => Math.min(turn.deadline(), step.deadline());
  let sends = 0;
  const provider = createGeminiProvider('synthetic-key', undefined, async () => {
    sends++;
    assert(deadline() - performance.now() > 6000);
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'Ready.' }] }, finishReason: 'STOP' }] });
  }, pacer.gate);
  try {
    pacer.markAttempt();
    assert.equal(await pacer.gate(signal, deadline()), false);
    const output = await provider.step({ ...input(), signal, deadline: deadline(), currentDeadline: deadline,
      pauseForPacing: wait => pauseForPacing(turn, step, wait) });
    assert.deepEqual(output.output, { type: 'answer', text: 'Ready.' });
    assert(pacer.waited() >= 7400);
    assert.equal(sends, 1);
    const cancelled = AbortSignal.timeout(25);
    pacer.markAttempt();
    await assert.rejects(provider.step({ ...input(), signal: AbortSignal.any([signal, cancelled]), deadline: deadline(),
      currentDeadline: deadline, pauseForPacing: wait => pauseForPacing(turn, step, wait) }));
    assert.equal(sends, 1);
  } finally { step.close(); turn.close(); }
});

test('metering distinguishes network failure from incomplete token usage on an HTTP response', async () => {
  const requests: ProviderRequest[] = [];
  const observe = observeProvider(requests, async url => {
    if (String(url).endsWith('/network')) throw new TypeError('network disconnected');
    return Response.json({ usageMetadata: { promptTokenCount: 41 } }, { status: 503 });
  });
  await assert.rejects(observe('https://example.test/network'));
  assert.equal((await observe('https://example.test/partial')).status, 503);
  assert.deepEqual(requests.map(request => request.failure), ['network', 'http']);
  assert.equal(spend(requests).requests_missing_usage, 2);
  assert.equal(spend(requests).input_tokens_known, 41);
  assert.equal(spend(requests).estimated_known_cost_usd?.toFixed(7), '0.0000123');
});

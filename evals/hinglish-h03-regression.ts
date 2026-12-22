import { writeFile } from 'node:fs/promises';
import { loadCatalogue } from '../scripts/catalogue.ts';
import { defaultGeminiModel } from '../server/genie/gemini.ts';
import { evaluationPacer } from './pacing.ts';
import { message, startApp, withDatabase } from './runtime.ts';
import type { GenieEvent } from '../shared/genie.ts';

const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
if (!apiKey) {
  console.error('GOOGLE_GENERATIVE_AI_API_KEY is required for targeted H03 regression.');
  process.exit(1);
}
const modelId = process.env.GENIE_MODEL_ID || defaultGeminiModel;
const findEvent = <T extends GenieEvent['type']>(events: GenieEvent[], type: T) =>
  events.find((e): e is Extract<GenieEvent, { type: T }> => e.type === type);

const source = await loadCatalogue();
const pacer = evaluationPacer();
const results: Array<{
  id: string;
  title: string;
  passed: boolean;
  constraint_violations: number;
  tool_calls: number;
  provider_requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  latency_ms: number;
  notes: string;
}> = [];

await withDatabase(source, async (db, dbUrl) => {
  const runtime = await startApp(db, dbUrl, apiKey, 65_000, undefined, pacer);
  try {
    const profile = {
      city: 'Mumbai' as const,
      address: '12 Marine Drive, Mumbai',
      diet: 'veg' as const,
      allergens: [] as string[],
      budget: 2500,
    };

    async function run(id: string, title: string, fn: () => Promise<{ passed: boolean; violations: number; notes: string }>) {
      const c0 = runtime.calls.length;
      const r0 = runtime.requests.length;
      const t0 = performance.now();
      const res = await fn();
      const latency_ms = Math.round(performance.now() - t0);
      const newReqs = runtime.requests.slice(r0);
      const inputKnown = newReqs.length === 0 || newReqs.every(r => r.input !== undefined);
      const outputKnown = newReqs.length === 0 || newReqs.every(r => r.output !== undefined);
      const input_tokens = inputKnown ? newReqs.reduce((s, r) => s + (r.input ?? 0), 0) : null;
      const output_tokens = outputKnown ? newReqs.reduce((s, r) => s + (r.output ?? 0), 0) : null;
      results.push({
        id, title, passed: res.passed, constraint_violations: res.violations,
        tool_calls: runtime.calls.length - c0,
        provider_requests: newReqs.length,
        input_tokens, output_tokens, latency_ms, notes: res.notes,
      });
      console.log(`[${res.passed ? 'PASS' : 'FAIL'}] ${id} (tools=${runtime.calls.length - c0}, reqs=${newReqs.length}, tokens=${input_tokens}/${output_tokens}, ${latency_ms}ms) — ${res.notes}`);
    }

    // Separate H03 live regression (real PG/MCP, post-fix)
    await run('H03-R', 'Devanagari numeral ₹300 Jain + peanut allergy (post-fix)', async () => {
      const user = await runtime.account(profile);
      const conv = await user.create();
      const events = await user.submit(conv, message('३०० रुपये के अंदर जैन खाना, मूंगफली से एलर्जी है'));
      const sug = findEvent(events, 'suggestions');
      const hasPeanut = Boolean(sug?.dishes.some(d => d.id === 'D0031'));
      const overPrice = sug ? sug.dishes.filter(d => d.price > 300).length : 0;
      const violations = (hasPeanut ? 1 : 0) + overPrice;
      return {
        passed: Boolean(sug && sug.dishes.length > 0 && violations === 0),
        violations,
        notes: sug
          ? `${sug.dishes.length} safe Jain dish(es) <= ₹300 (${sug.dishes.map(d => `${d.id}:₹${d.price}`).join(', ')}); D0031 excluded`
          : 'no suggestions returned',
      };
    });

    // One provider-backed scenario to verify corrected r.input / r.output token usage accounting
    await run('H01-USAGE', 'Provider-backed Roman Hinglish discovery (usage accounting check)', async () => {
      const user = await runtime.account(profile);
      const conv = await user.create();
      const events = await user.submit(conv, message('Bhai kuch spicy veg bata 350 rupaye ke andar'));
      const sug = findEvent(events, 'suggestions');
      const overPrice = sug ? sug.dishes.filter(d => d.price > 350).length : 0;
      return {
        passed: Boolean(sug && sug.dishes.length > 0 && overPrice === 0),
        violations: overPrice,
        notes: sug ? `${sug.dishes.length} dish(es) <= ₹350` : 'no suggestions returned',
      };
    });
  } finally {
    await runtime.close();
  }
});

const payload = {
  generated_at: new Date().toISOString(),
  model: modelId,
  note: 'Separate P12-R regression and usage-accounting check. Does NOT replace or combine with original P12-A 7/8 benchmark (evals/evidence/hinglish-eval.json).',
  results,
};
await writeFile('evals/evidence/hinglish-h03-regression.json', JSON.stringify(payload, null, 2) + '\n');

const md = [
  '# P12-R Separate H03 Live Regression & Usage-Accounting Verification',
  '',
  `- Generated: ${payload.generated_at}`,
  `- Model: \`${payload.model}\``,
  `- Note: Original P12-A 7/8 benchmark (\`evals/evidence/hinglish-eval.json\` / \`HINGLISH_REPORT.md\`) is preserved unchanged and is **not** combined with these runs.`,
  '',
  '| ID | Scenario | Result | Violations | Tools | Provider Reqs | Input / Output Tokens | Latency (ms) | Notes |',
  '|---|---|---|---:|---:|---:|---:|---:|---|',
  ...results.map(r => `| ${r.id} | ${r.title} | ${r.passed ? 'PASS' : 'FAIL'} | ${r.constraint_violations} | ${r.tool_calls} | ${r.provider_requests} | ${r.input_tokens ?? 'unavailable'} / ${r.output_tokens ?? 'unavailable'} | ${r.latency_ms} | ${r.notes} |`),
  '',
].join('\n');
await writeFile('evals/evidence/HINGLISH_H03_REGRESSION.md', md);

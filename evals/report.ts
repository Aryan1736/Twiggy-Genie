import type { CaseResult } from './evaluate.ts';

export const pricing = {
  currency: 'USD', standard_input_per_million: 0.30, cached_input_per_million: 0.03,
  output_per_million_including_thinking: 2.50,
  source: 'https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite', verified: '2026-12-22'
};

export function spend(requests: CaseResult['provider']) {
  let input = 0, output = 0, cached = 0, unknown = 0, measured = 0;
  for (const request of requests) {
    if (request.input === undefined || request.output === undefined) unknown++;
    if (request.input !== undefined || request.output !== undefined) measured++;
    input += request.input ?? 0;
    output += request.output ?? 0;
    cached += Math.min(request.cached ?? 0, request.input ?? 0);
  }
  const knownCost = ((input - cached) * pricing.standard_input_per_million + cached * pricing.cached_input_per_million +
    output * pricing.output_per_million_including_thinking) / 1_000_000;
  return { requests: requests.length, input_tokens_known: input, output_tokens_known: output, cached_input_tokens_known: cached,
    requests_missing_usage: unknown, failures: requests.filter(request => request.failure || (request.status ?? 0) >= 400).length,
    estimated_known_cost_usd: requests.length && !measured ? null : knownCost,
    actual_billed_cost_usd: null };
}

export function aggregate(cases: CaseResult[]) {
  const n = cases.length;
  const passed = cases.filter(row => row.success).length;
  const latencies = cases.map(row => row.latency_ms).sort((a, b) => a - b);
  const mean = (values: number[]) => n ? values.reduce((a, b) => a + b, 0) / n : null;
  const byPhase = (phase: keyof CaseResult['violations']) => {
    const categories = new Map<string, number>();
    let affected = 0;
    for (const row of cases) {
      if (row.violations[phase].length) affected++;
      for (const key of new Set(row.violations[phase])) categories.set(key, (categories.get(key) ?? 0) + 1);
    }
    return { cases: affected, rate: n ? affected / n : null, by_category: Object.fromEntries(categories) };
  };
  const provider = spend(cases.flatMap(row => row.provider));
  return { attempted: n, passed, task_success_rate: n ? passed / n : null,
    average_mcp_calls: mean(cases.map(row => row.tools.length)), latency_ms: { average: mean(latencies),
      p50: latencies[Math.ceil(n * 0.50) - 1] ?? null, p95: latencies[Math.ceil(n * 0.95) - 1] ?? null },
    pacing_ms_total: cases.reduce((sum, row) => sum + row.pacing_ms, 0), wall_ms_total: cases.reduce((sum, row) => sum + row.wall_ms, 0),
    provider: { ...provider, estimated_known_cost_per_task_usd: n && provider.estimated_known_cost_usd !== null
      ? provider.estimated_known_cost_usd / n : null },
    violations: { attempted: byPhase('attempted'), exposed: byPhase('exposed'), committed: byPhase('committed') } };
}

export type Manifest = { mode: string; ids: number[]; concurrency: number; timeout_ms: number; pacing_interval_ms: number; created_at: string;
  model: string; prompt: string; commit: string; source_sha256: string; data_sha256: Record<string, string> };

export function report(manifest: Manifest, cases: CaseResult[], paused?: string) {
  const supplied = cases.filter(row => row.supplied);
  const a = aggregate(supplied);
  const b = aggregate(cases);
  const remaining = 40 - supplied.length;
  const p = a.provider;
  const scale = supplied.length ? remaining / supplied.length : null;
  const project = (value: number | null) => value === null || scale === null ? null : value * scale;
  const markdownCell = (text: string) => text.replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const fmt = (value: number | null, places = 2) => value === null ? 'unknown' : value.toFixed(places);
  const pending_ids = manifest.ids.filter(id => !cases.some(row => row.id === id));
  const json = { manifest, pricing, supplied: a, all_selected: b, pending_ids, paused: paused ?? null,
    remaining_supplied_projection: { cases: remaining, requests: project(p.requests), input_tokens_known: project(p.input_tokens_known),
      output_tokens_known: project(p.output_tokens_known), estimated_known_cost_usd: project(p.estimated_known_cost_usd) },
    cases: cases.map(row => ({ ...row, usage: spend(row.provider) })) };
  const projection = json.remaining_supplied_projection;
  const md = [
    '# Twiggy Genie evaluation', '',
    `Run ${manifest.created_at} · ${manifest.mode} · ${manifest.model} · prompt ${manifest.prompt} · base ${manifest.commit}`,
    '', `Completed ${cases.length}/${manifest.ids.length} selected cases. Supplied task success **${a.passed}/${a.attempted} (${fmt(a.task_success_rate === null ? null : a.task_success_rate * 100, 1)}%)**.`,
    ...(paused ? [`Paused for ${paused}. Unstarted cases: ${pending_ids.join(', ') || 'none'}.`] : []),
    '', '| Metric | Supplied cases | All selected |', '|---|---:|---:|',
    `| Average MCP calls | ${fmt(a.average_mcp_calls)} | ${fmt(b.average_mcp_calls)} |`,
    ...(['average', 'p50', 'p95'] as const).map(key => `| Application latency ${key} (ms) | ${fmt(a.latency_ms[key], 0)} | ${fmt(b.latency_ms[key], 0)} |`),
    `| Evaluation pacing total (ms) | ${a.pacing_ms_total} | ${b.pacing_ms_total} |`,
    `| Case wall time total (ms) | ${a.wall_ms_total} | ${b.wall_ms_total} |`,
    `| Provider HTTP requests | ${p.requests} | ${b.provider.requests} |`,
    `| Reported input / output tokens | ${p.input_tokens_known} / ${p.output_tokens_known} | ${b.provider.input_tokens_known} / ${b.provider.output_tokens_known} |`,
    `| Requests missing token usage | ${p.requests_missing_usage} | ${b.provider.requests_missing_usage} |`,
    `| Failed provider attempts | ${p.failures} | ${b.provider.failures} |`,
    `| Estimated USD for reported usage | ${fmt(p.estimated_known_cost_usd, 6)} | ${fmt(b.provider.estimated_known_cost_usd, 6)} |`,
    `| Estimated USD per task for reported usage | ${fmt(p.estimated_known_cost_per_task_usd, 6)} | ${fmt(b.provider.estimated_known_cost_per_task_usd, 6)} |`,
    '', `Actual billed cost is unknown. Estimates use [Google standard Gemini rates](${pricing.source}) for reported token usage.`,
    '', 'Constraint categories count affected cases. Attempted includes policy rejections before a write. Exposed covers tool/UI results. Committed covers persisted changes.',
    '', ...Object.entries(a.violations).map(([phase, value]) => `- ${phase} ${value.cases}/${a.attempted} supplied cases (${Object.entries(value.by_category).map(([k, v]) => `${k} ${v}`).join(', ') || 'zero by category'})`),
    '', `Projection for the remaining ${remaining} supplied cases at the observed mean: ${fmt(projection.requests, 0)} requests, ${fmt(projection.input_tokens_known, 0)} input tokens, ${fmt(projection.output_tokens_known, 0)} output tokens, and $${fmt(projection.estimated_known_cost_usd, 6)} for metered usage. Case mix and unknown usage can change the totals.`,
    '', '| Case | Outcome | Safe unavailable handling | MCP calls | HTTP requests | Application (ms) | Pacing (ms) | Findings |',
    '|---|---|---|---:|---:|---:|---:|---|',
    ...cases.map(row => `| ${row.id}${row.supplied ? '' : ' (regression)'} | ${row.success ? 'Pass' : 'Fail'} | ${row.safe_unavailable ?? '—'} | ${row.tools.length} | ${row.provider.length} | ${row.latency_ms} | ${row.pacing_ms} | ${markdownCell(row.issues.map(issue => `${issue.kind} — ${issue.reason}`).join(', ') || '—')} |`),
    ''
  ].join('\n');
  return { json, md };
}

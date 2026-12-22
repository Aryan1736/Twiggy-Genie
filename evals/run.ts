import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { loadCatalogue } from '../scripts/catalogue.ts';
import { defaultGeminiModel } from '../server/genie/gemini.ts';
import { geniePromptVersion } from '../server/genie/prompt.ts';
import { highValueCase, loadCases, pilotIds } from './cases.ts';
import { evaluate, type CaseResult } from './evaluate.ts';
import { report, type Manifest } from './report.ts';
import { withDatabase } from './runtime.ts';
import { evaluationPacer, providerSpacingMs } from './pacing.ts';

async function maybeRead<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function atomicWrite(file: string, contents: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, contents, { flag: 'wx' });
  await rename(tmp, file);
}

export async function bounded<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>, stopped = () => false) {
  const iterator = items.values();
  const workers = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
    for (const item of iterator) {
      if (stopped()) break;
      await run(item);
    }
  }));
  const failure = workers.find(worker => worker.status === 'rejected');
  if (failure) throw failure.reason;
}

function git(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', timeout: 5_000 }).trim();
}

export function evaluationSourceFiles() {
  const paths = git('ls-files', '--cached', '--others', '--exclude-standard', '--',
    'server', 'shared', 'scripts/catalogue.ts', 'tests/test-database.ts', 'prisma', 'prisma.config.ts', 'package-lock.json', 'package.json');
  return [...new Set(paths.split('\n'))].sort();
}

function integer(value: string, min: number, max: number) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Expected an integer from ${min} to ${max}.`);
  }
  return parsed;
}

export function selection(mode: string, cases?: string) {
  if (!['pilot', 'full', 'selected'].includes(mode) || (mode === 'selected') !== !!cases) {
    throw new Error('Use --mode pilot, --mode full, or --mode selected --cases 1,8,101.');
  }
  if (!cases) return mode === 'pilot' ? pilotIds : Array.from({ length: 40 }, (_, index) => index + 1);
  const ids = [...new Set(cases.split(',').map(value => integer(value, 1, 101)))];
  if (ids.some(id => id > 40 && id !== 101)) throw new Error('Only supplied IDs 1–40 and regression 101 are available.');
  return ids;
}

async function main() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string', default: 'pilot' }, cases: { type: 'string' }, run: { type: 'string' },
    concurrency: { type: 'string', default: '1' }, 'timeout-ms': { type: 'string', default: '60000' }, resume: { type: 'boolean' }
  } });
  const ids = selection(values.mode, values.cases);
  const run = values.run;
  if (!run || !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(run) || /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(run)) {
    throw new Error('Supply a simple name such as --run p6a-pilot.');
  }
  const concurrency = integer(values.concurrency, 1, 1);
  const timeout = integer(values['timeout-ms'], 1_000, 75_000);
  const available = [...await loadCases(), highValueCase];
  const dir = join('.local', 'evals', run);
  await mkdir(dir, { recursive: true });
  const lockFile = join(dir, 'running.lock');
  const lock = await open(lockFile, 'wx').catch(() => { throw new Error('Run is locked. Check whether its recorded PID is active.'); });
  try {
    await lock.writeFile(String(process.pid));
    const dataDir = join('data', 'twiggy_genie_v1');
    async function dataHashes() {
      const names = (await readdir(dataDir)).sort();
      return Object.fromEntries(await Promise.all(names.map(async name => [name,
        createHash('sha256').update(await readFile(join(dataDir, name))).digest('hex')])));
    }
    const source = createHash('sha256');
    const backend = evaluationSourceFiles();
    const own = (await readdir('evals')).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).sort();
    for (const file of [...backend, ...own.map(name => join('evals', name))]) {
      source.update(file.replaceAll('\\', '/') + '\0').update(await readFile(file)).update('\0');
    }
    const file = join(dir, 'manifest.json');
    const prior = await maybeRead<Manifest>(file);
    if (!!prior !== !!values.resume) throw new Error(prior ? 'Run already exists. Use --resume with the original options.' : 'No saved run to resume.');
    const manifest: Manifest = { mode: values.mode, ids, concurrency, timeout_ms: timeout, pacing_interval_ms: providerSpacingMs,
      created_at: prior?.created_at ?? new Date().toISOString(), model: defaultGeminiModel, prompt: geniePromptVersion,
      commit: git('rev-parse', 'HEAD'), source_sha256: source.digest('hex'), data_sha256: await dataHashes() };
    if (prior && !isDeepStrictEqual(prior, manifest)) throw new Error('Run settings, seed, or runtime source changed. Choose a new run name.');
    if (!prior) await atomicWrite(file, JSON.stringify(manifest, null, 2) + '\n');
    const results = new Map<number, CaseResult>();
    for (const id of ids) {
      const stored = await maybeRead<CaseResult>(join(dir, `case-${id}.json`));
      if (stored) {
        if (stored.id !== id || typeof stored.success !== 'boolean') throw new Error(`Invalid checkpoint for case ${id}.`);
        results.set(id, stored);
      }
    }
    const pending = ids.filter(id => !results.has(id));
    let paused: string | undefined;
    try {
      if (pending.length) {
        const key = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY)?.trim();
        if (!key) throw new Error('Configure GOOGLE_GENERATIVE_AI_API_KEY in ignored .env.local.');
        const catalogue = await loadCatalogue();
        const lastAttempt = [...results.values()].flatMap(row => row.provider.flatMap(request => request.started_at ?? [])).sort().at(-1);
        const pacer = evaluationPacer(providerSpacingMs, lastAttempt);
        await withDatabase(catalogue, async (db, url) => {
          await bounded(pending, concurrency, async id => {
            const row = await evaluate(available.find(test => test.id === id)!, db, url, key, timeout, catalogue, undefined, pacer);
            await atomicWrite(join(dir, `case-${id}.json`), JSON.stringify(row, null, 2) + '\n');
            results.set(id, row);
            console.log(`Case ${id}: ${row.success ? 'pass' : 'fail'} (${row.tools.length} MCP calls, ${row.provider.length} provider requests)`);
            paused = row.issues.find(issue => ['PROVIDER_RATE_LIMIT', 'PROVIDER_QUOTA_EXHAUSTED'].includes(issue.reason))?.reason;
            if (!paused && !row.success && row.provider.at(-1)?.status === 429) paused = 'Gemini HTTP 429 at case settlement';
          }, () => !!paused);
        });
      }
      if (!isDeepStrictEqual(manifest.data_sha256, await dataHashes())) throw new Error('Original dataset changed during the run.');
    } finally {
      const { json, md } = report(manifest, ids.flatMap(id => results.get(id) ?? []), paused);
      await atomicWrite(join(dir, 'results.json'), JSON.stringify(json, null, 2) + '\n');
      await atomicWrite(join(dir, 'report.md'), md);
      console.log(`Results: ${dir}`);
      if ([...results.values()].some(row => !row.success)) process.exitCode = 2;
    }
  } finally {
    await lock.close();
    await unlink(lockFile);
  }
}

if (import.meta.main) main().catch(error => {
  // Only explicit CLI/setup messages are useful here. Provider errors are recorded as safe codes.
  console.error(error instanceof Error && error.constructor === Error ? error.message : 'Evaluation setup or report generation failed.');
  process.exitCode = 1;
});

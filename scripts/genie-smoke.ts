import { spawnSync } from 'node:child_process';

if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) {
  console.error('Set GOOGLE_GENERATIVE_AI_API_KEY in ignored .env.local before running the live smoke.');
  process.exitCode = 1;
} else {
  const suite = process.argv[2] === 'chat' ? 'tests/chat.integration.ts' : 'tests/genie.integration.ts';
  const run = spawnSync(process.execPath, ['--test', '--test-name-pattern=^LIVE', suite], {
    env: { ...process.env, GENIE_LIVE_SMOKE: '1' }, stdio: 'inherit'
  });
  process.exitCode = run.status ?? 1;
}

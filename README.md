# Twiggy Genie · local starter

Start with the competition's real data. This snapshot contains a catalogue audit, a TypeScript policy module, a deterministic filter demo, tests and two work briefs. It has no login, database, hosted API, MCP transport, LLM, web app or end-to-end scores yet.

## Run from the extracted project folder

Use Node.js 24. No dependency installation, API keys or database are needed for this snapshot.

```sh
node --version
npm run audit:data
npm test
npm run demo
```

If PowerShell blocks npm scripts, run `npm.cmd` in place of `npm`. The scripts use Node's built-in TypeScript stripping. Add type checking when installing the app dependencies.

The demo loads sample 1. It uses fixed filters derived from the sentence, a sample Bengaluru address at 12.9716, 77.5946, and a 20 km/h travel simulation. It finds four matches. The top dish by rating then ETA is D2114 at ₹272 and 20 minutes. Changing the address may change the results. No order is made.

## Files to read

1. [Dataset findings and evaluation cases](docs/CASES.md)
2. [Proposed architecture](ARCHITECTURE.md)
3. [Codex and Antigravity work briefs](docs/BUILD.md)
4. [Policy module](server/domain/policy.ts) and [tests](tests/policy.test.ts)

The original v1 files are bundled under `data/twiggy_genie_v1/` for local use and ignored by Git. For a fresh clone, extract the competition ZIP into `data/` so that folder exists. Seed the hosted database from a trusted local copy before testing deployment. Do not depend on ignored local data files at runtime. Keep the evaluation inputs separate from the live agent.

Create a new public repo after unlock. Review staged files and keep secrets out of Git. Make real commits as each step works. Before submission, replace these progress notes with setup and deployment instructions, a test login, the test-token and Inspector steps, feature status, measured eval results, known limitations and an accurate AI usage log.

## AI usage log

- 21 Dec 2026 · ChatGPT / Codex examined the v1 archive, drafted the initial policy module, test cases, audit, demo and development notes. Node ran the local checks. Human review and integration are pending.

## Contributor workflow
Start with [AGENTS.md](AGENTS.md), then [current status](docs/STATUS.md), [requirements](docs/REQUIREMENTS.md), [decisions](docs/DECISIONS.md), [contracts](docs/CONTRACTS.md), [workflow](docs/WORKFLOW.md), [testing](docs/TESTING.md), [AI log](docs/AI_LOG.md) and [submission checklist](docs/SUBMISSION.md). These are planning documents, not evidence of completed features. Human approval is required for proposed decisions and contract changes.

# Verification and eval plan
Use a disposable test database for integration tests. Run the starter audit, demo and tests with the original ignored data. Record commands, environment, commit and results.

## P1-B local verification — 21 Dec 2026

Base commit `b39981b`, with uncommitted P1-B changes on `feat/backend-foundation`. Starter checks on Node 22.19.0 passed before the change. Final verification used Node 24.24.0 and a dedicated loopback PostgreSQL 18.3 cluster. The existing PostgreSQL service was outside the test setup.

| Command | Actual result |
|---|---|
| `npm ci` | Clean install and Prisma Client generation succeeded |
| `npm run typecheck`, `npm run build` | Strict typecheck and compiled API build passed |
| `node --env-file-if-exists=.env dist/server/index.js` | Compiled start entry point launched with production settings. PostgreSQL readiness returned HTTP 200 and `{"status":"ok"}`. A separate run exercised the shutdown handler with a simulated SIGTERM and exited successfully |
| `npm test` | 15 passed, including all 10 starter tests |
| `npm run audit:data` | 120 restaurants, 3,000 dishes, 40 intents, 9 closed, 430 zero-spice dishes and 882 duplicate-name rows beyond the first |
| `npm run demo` | Four matching dishes. Top result D2114 at ₹272 and an estimated 20 minutes |
| `npm run db:migrate` | Initial migration applied to a fresh local schema |
| `npm run db:seed` twice, then `npm run db:verify-seed` | Each run reported 120 restaurants and 3,000 dishes. All source rows matched, including IDs and field values |
| `npm run test:integration` | Six passed against PostgreSQL. Covers real signup/login/logout, expiry, CSRF and throttling, profile isolation, case-normalized allergens, R001 menu, seed invariants and health 200/503 |
| `npm audit`, `npm audit --omit=dev` | Zero reported vulnerabilities at verification time |

The initial integration run returned HTTP 500 for profile edits in an isolated schema. The unqualified row-lock query resolved through PostgreSQL's default search path, while Prisma targeted the configured schema. The profile write now takes the lock through a Prisma update within the same transaction. The serial rerun passed in a fresh test schema.

The P1-B run used an explicit disposable PostgreSQL URL. The test runner created a unique schema, applied the migration and dropped only that schema on teardown.

## P1-R backend review — 21 Dec 2026

Use `TEST_DATABASE_URL` in the ignored `.env.local` or the environment. The suite refuses a target matching a configured application database, even when the URL uses another schema, account, or Neon's direct hostname. Its Prisma subprocess explicitly receives the disposable URL for both connection settings.

| Fresh command | Result |
|---|---|
| `npm ci`, `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed on Node 24.24.0 with Prisma 7.10.1 |
| `npm test` | 16 passed |
| `npm run test:integration` | 8 passed on the disposable local PostgreSQL 18.3 cluster |
| `npm run audit:data`, `npm run demo` | Passed. All six original source file hashes matched P1-B. Demo returned four matches with D2114 first |
| `npm audit`, `npm audit --omit=dev` | Zero vulnerabilities reported |

All 40 original profile bodies succeeded on one client IP, even at the minimum evaluation quota of 40. Each issued a distinct token, authenticated as a distinct evaluation user, and preserved expected diet, city, canonical allergens and the optional budget. They cover all six catalogue cities and three diets. A separate test covers all four diets, including eggetarian. These requests exercise profile compatibility. The food-ordering intents and M6 remain pending.

The hardened readiness check covers a migrated database, an unavailable database and a reachable database without the configured schema. The configuration tests cover malformed database and origin strings without exposing values. The first hardening test run surfaced a native URL exception where a field-only error was expected. Switching to non-throwing URL parsing passed the rerun.

Auth review retained Argon2id (19 MiB, two iterations, parallelism one), 32-byte opaque credentials stored as SHA-256 digests, fixed expiry, logout invalidation and bearer precedence. Cookie authentication, origin checks, payload limits, generic login failures, profile ownership and sanitized logging are exercised by integration tests. Login and signup throttling use per-process IP counters. Signup's existing duplicate-registration status can disclose registration state. Changing it would require a coordinated signup contract decision because successful signup also creates a session.

### Neon migration and catalogue

Neon CLI 9.22.2 linked `muddy-forest-38710078` on `production` (`br-aged-scene-bnvi17x5`). The plan and apply both reported that the Postgres-only policy already matched. Direct and pooled preflight connections verified TLS and reached PostgreSQL 18.7. The application schema had no relations, enums or migration table. Initial `npm run db:status` reported the expected pending migration. `npm run db:migrate` applied `20261221123000_backend_foundation` and subsequent status reported the schema up to date.

The first hosted seed and a follow-up read timed out opening the pool connection. A diagnostic with a longer limit connected in 4,002 ms, verified TLS, and confirmed both catalogue tables were still empty. Raising the pool connection timeout and seed transaction acquisition limit to 15 seconds resolved the failure. Two consecutive `npm run db:seed` runs and `npm run db:verify-seed` each passed with 120 restaurants and 3,000 dishes and verified the original IDs, names, prices, spice, diets, allergens, coordinates and availability.

### Neon HTTP smoke

Ran the compiled start entry point on loopback with production settings and dependencies installed with `npm ci --omit=dev`. The package resolved Prisma CLI as a peer of Prisma Client even with dev dependencies omitted. Application startup used the compiled client.

| Check | Observed |
|---|---|
| `GET /health` | 200 with `{"status":"ok"}` |
| Two `POST /api/eval/token` requests | 200 each, each response contained only a token |
| `GET /api/me` with each token | 200 with distinct evaluation user IDs and the expected Bengaluru, veg, peanut restriction and ₹500 synthetic profile |
| Authenticated `GET /api/restaurants/R001/menu` | 200, 18 eligible dishes including D0001, description omitted |
| Invalid bearer on `GET /api/me`, missing credentials on the menu | 401 for both |
| Catalogue read through the compiled database layer | 120 restaurants and 3,000 dishes |
| Shutdown | Simulated SIGTERM on Windows exercised the shutdown handler. Exit code 0 after Prisma disconnect |

The Neon smoke created two synthetic evaluation users. Account signup, login, profile editing and logout were verified on the disposable local database. The full integration suite did not run against Neon. Public web deployment, load-balanced proxy operation, live MCP and full intent E2E tests remain pending.

## P1-M final verification — 21 Dec 2026

On Node 24.24.0, `npm run typecheck` and `npm run build` passed, and `npm test` passed all 16 unit and starter tests. `git diff --check` passed. All 23 compiled files matched the build used in the P1-R Neon smoke. P1-M changed release documentation. The eight disposable PostgreSQL integration tests, 40 profile checks, hosted migration and repeated seeding, and Neon HTTP smoke results above were reviewed from P1-R.

| Gate | Required checks |
|---|---|
| P1 | Seed twice 120/3000; duplicate names retained; spice 0; invalid signup/token inputs; fresh eval users; invalid/expired tokens; isolation; no secret logs |
| P2 | Filters intersect; ETA boundaries; all four diets; allergen aliases/unknowns; closed/outside city; authoritative prices; quantity edits; budget across turns; stale preview; profile/address changes; expired/replayed ID; concurrent checkout at most one order; >2000 two steps; simulator restart and cancellation |
| P3 | Real Inspector against remote /mcp; tools/list schemas; call all eight; invalid args; cross-user/session access; injected descriptions omitted; no bypass via direct API |
| P4 | Actual LLM → MCP; ambiguous request one question; make it two; swap; no yes/no order; yes after edit requires fresh preview; malicious user/data cannot bypass policy; stream reconnect and UI errors |
| P5 | All 40 unchanged with fresh users, plus CASES regressions; no hardcoded answers; record actual failures |
| P6 | Incognito signup/login, remote token/MCP, deployment restart, mobile/keyboard, secrets/history review, documented test login, quota and uptime |

## Evals
Run supplied intents through actual agent and MCP with deterministic harness user follow-ups where expected; record transcript and expected outcome, do not fabricate approval. Keep original expectations unchanged even when dataset inconsistent; separately report unreachable branches. Per case: ID, profile, model/version/settings, tool calls, elapsed ms, token usage, cost (unknown if unavailable), task success, attempted and committed constraint violations, failure reason. Count timeouts/errors as failures. Aggregate success = passed/attempted; violation rate = cases with violation/attempted (report attempted and committed separately); mean tool calls/latency across all attempted; cost total and mean with missing count. Record date, commit, seed version, prompt version, pricing basis. No scores until measured. Save sanitized reports and reproduce command in README.

## Failure log template
Case / commit / observed result / expected result / root cause / change / rerun evidence / remaining limitation. At least one genuine failure for walkthrough; do not invent one.

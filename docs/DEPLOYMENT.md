# Deployment guide (portable single-origin Node.js)

Twiggy Genie is designed as a **single-instance, single-origin Node.js + Express 5 service** behind a single HTTPS reverse proxy. Express serves the compiled React/Vite frontend (`web/dist`), static assets, REST API (`/api/*`), authentication, Genie chat/SSE, personal order SSE, group order SSE, the remote Streamable HTTP MCP endpoint (`/mcp`), and the readiness probe (`/health`).

> Status: **Prepared locally on `chore/release-preparation`. Not yet publicly deployed.** Railway and Render are provisional hosting candidates; verify provider-specific pricing, quotas, proxy behavior, idle timeouts, and shutdown windows before launch.

## 1. Runtime & build contract

- **Node version**: Node 24 (`"engines": { "node": ">=24" }`).
  - Note: On the local P16-A machine, `node -v` reported `v22.19.0`; CI/hosting must use Node 24 LTS (`node:24-slim` in the Dockerfile).
- **Install dependencies** (lockfile-based):
  ```bash
  npm ci
  npm --prefix web ci
  ```
- **Production build**:
  ```bash
  npm run build:prod
  ```
  Orchestrates: `prisma generate && tsc -p tsconfig.build.json && npm --prefix web run build`.
  Outputs compiled backend to `dist/` and compiled frontend to `web/dist/`.
- **Production start**:
  ```bash
  npm start
  ```
  Runs `node --env-file-if-exists=.env.local dist/server/index.js` (compiled JS only, no Vite dev/preview server required).
  In container deployments without `.env.local`, use `node dist/server/index.js`.
- **Docker packaging**: A minimal multi-stage [`Dockerfile`](../Dockerfile) (`node:24-slim`) and [`.dockerignore`](../.dockerignore) are provided. The runtime image runs as non-root `node`, copies only `package.json`, production `node_modules`, `dist/`, and `web/dist/`, and excludes secrets, `.env.local`, `data/`, `evals/`, `tests/`, and Git metadata. It does **not** auto-migrate or auto-seed on startup.
  - Note: Local Docker Desktop Linux daemon was not running during P16-A, so the container build has **not** been executed locally yet.

## 2. Environment variables

Configure these in the hosting provider's secret/environment store (or ignored `.env.local` locally). Never commit credentials or expose secrets via `VITE_*` frontend variables.

| Variable | Required in prod | Default / example | Notes |
|---|---|---|---|
| `NODE_ENV` | Yes | `production` | Enables `__Host-` `Secure` cookies, production static serving, and strict HTTPS `APP_ORIGIN` validation. |
| `PORT` | Yes (provider-assigned) | `3000` | Express listener port and internal loopback MCP port. |
| `HOST` | Optional | Unset (all interfaces in prod) / `127.0.0.1` in dev | Set `0.0.0.0` in containers if needed. Must remain loopback-capable so Genie's internal MCP client can reach `http://127.0.0.1:$PORT/mcp`. |
| `APP_ORIGIN` | Yes | `https://your-app.example.com` | Exact browser origin (HTTPS required in prod, no trailing slash). Also sets the public MCP `Host` allowlist (`new URL(APP_ORIGIN).hostname`) and CSRF/Origin validation. |
| `TRUST_PROXY_HOPS` | Yes behind proxy | `1` (behind 1 trusted proxy) / `0` direct | Never set `true`. Set to `1` only when a single reverse proxy replaces `X-Forwarded-*` headers so rate-limiting client IPs and forwarded protocol handling are trustworthy. |
| `DATABASE_URL` | Yes | Neon pooled URL (`?sslmode=verify-full`) | Runtime PostgreSQL connection. `server/db.ts` upgrades `sslmode=require` to `verify-full`. |
| `DATABASE_URL_UNPOOLED` | Migrations only | Neon direct URL | Direct PostgreSQL connection used exclusively for `prisma migrate deploy` / `status` / `diff`. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | For live Genie | Secret | Required for live Gemini responses; never exposed to client bundles. |
| `GENIE_MODEL_ID` | Optional | `gemini-3.5-flash-lite` | Exact Gemini model ID passed to the AI SDK. |
| `SESSION_TTL_SECONDS` | Optional | `604800` (7 days) | Account session cookie lifetime. |
| `EVAL_TOKEN_TTL_SECONDS` | Optional | `86400` (1 day) | Competition evaluation bearer token lifetime. |
| `EVAL_RATE_LIMIT` | Optional | `120` | Requests per IP per 15-min window on `POST /api/eval/token`. |
| `WEATHER_ENABLED` | Optional | `false` | Keep `false` until Open-Meteo hosted free-API eligibility for a prize-bearing public hackathon is confirmed. |

## 3. Single-origin routing, SPA fallback & caching

In `NODE_ENV=production`, `server/app.ts` resolves `web/dist` relative to `import.meta.dirname` (independent of `process.cwd()`).

- **Static assets** (`express.static` with `index: false`, `dotfiles: 'ignore'`):
  - Content-hashed Vite JS/CSS bundles (`/assets/<name>-<8charHash>.{js,mjs,css}`): `Cache-Control: public, max-age=31536000, immutable`.
  - Non-hashed public assets (e.g., `/assets/genie-avatar.jpg`, `/assets/genie-mascot-wave.jpg`): `Cache-Control: public, max-age=3600`.
  - `index.html`: `Cache-Control: no-cache` (prevents stale shells across releases).
- **Safe SPA fallback** (Express 5-compatible):
  - Only handles `GET`/`HEAD` requests matching `/` , `/groups/join`, or `/groups/join/` with `Accept` allowing `html`.
  - Fragment tokens (`/groups/join#<token>`) stay strictly client-side and are stripped by the React app via `history.replaceState(null, '', '/')`.
  - Never intercepts `/api/*`, `/mcp`, `/health`, `/assets/*`, missing asset filenames, unsupported HTTP methods, or non-HTML `Accept` requests. Those return JSON `404`/`405` with `Cache-Control: no-store`.
- **Authenticated API & MCP**: retain `Cache-Control: no-store`.
- **SSE streams** (`/api/genie/...`, `/api/orders/:id/events`, `/api/groups/:id/events`): retain `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store, no-transform`, and `X-Accel-Buffering: no`.

## 4. Hosting requirements for SSE & graceful shutdown

- **No response buffering**: Reverse proxy must respect `X-Accel-Buffering: no` and stream SSE chunks immediately.
- **Idle timeouts & duration**: Personal and group SSE send `: heartbeat\n\n` every 10 s and rotate cleanly at 120 s. Chat SSE turns run up to ~45–65 s. Configure proxy read/idle timeouts ≥ 120 s.
- **Graceful shutdown window**: On `SIGINT`/`SIGTERM`, `server/index.ts` stops new SSE admissions, closes active order/group streams, drains accepted chat turns (up to 65 s deadline), closes the HTTP listener, and disconnects Prisma. Configure hosting termination grace period ≥ 65 s.
- **Single-instance constraint**: Rate limiting, in-memory SSE fan-out (`onOrderChanged`/`onGroupChanged`), and active chat admission counters assume **one instance**. Do not scale horizontally without adding shared infrastructure.

## 5. Health & readiness vs. release gates

- **`GET /health`** (readiness probe): verifies database reachability, non-draining state, presence of every Prisma model table, and at least one open restaurant with dishes. Returns generic `200 { "status": "ok" }` or `503 { "error": { "code": "SERVICE_UNAVAILABLE", "message": "Service unavailable." } }`. It never mutates the DB or leaks internal errors.
- Separate release gates (not performed by `/health`):
  1. Migration ledger check (`npm run db:status`).
  2. Schema drift check (`npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`).
  3. Exact catalogue check (`npm run db:verify-seed`: 120 restaurants, 3,000 dishes).
  4. Public HTTPS smoke test (P18).

## 6. Safe hosted Neon migration sequence (P18)

Hosted Neon currently has **4 migrations applied**. Three P13 group migrations remain pending:

1. `20261222130000_group_ordering_foundation`
2. `20261222140000_group_ordering_basket`
3. `20261222150000_group_ordering_checkout`

This exact 4 → 7 upgrade was rehearsed locally on disposable PostgreSQL 18.3 during P16-A with zero drift and full preservation of existing personal data and the 120/3,000 catalogue.

When ready for P18 (with owner approval):
1. Back up or branch Neon `production` as a recovery point.
2. Verify `DATABASE_URL_UNPOOLED` points to the intended Neon direct endpoint (never run destructive commands against Neon).
3. Run `npm run db:status` to confirm the exact 3 pending migrations.
4. Run `npm run db:migrate` (executes `prisma migrate deploy` — additive only, **never** reset or reseed).
5. Run `npm run db:status` (expect all 7 current) and `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`.
6. Run `npm run db:verify-seed` (confirm 120 restaurants, 3,000 dishes).
7. Deploy the release image/build and verify `GET /health`, `/`, `/groups/join`, auth cookie flags, `POST /api/eval/token`, remote `/mcp`, and SSE.

## 7. Local manual testing commands (for P17)

### Option A — Compiled single-origin production-like run
Uses a **disposable** PostgreSQL URL so hosted Neon is never touched:
```powershell
npm run build:prod
$env:NODE_ENV="production"
$env:HOST="127.0.0.1"
$env:PORT="3000"
$env:APP_ORIGIN="http://localhost:3000" # Note: production config enforces https:// for APP_ORIGIN
```
Because `NODE_ENV=production` strictly requires `APP_ORIGIN=https://...` and issues `Secure` `__Host-` cookies, use Option B for plain HTTP local UI testing, or place a local HTTPS reverse proxy (e.g., Caddy/mkcert/self-signed Node proxy) in front of `dist/server/index.js` with `TRUST_PROXY_HOPS=1`.

### Option B — Standard local development run
1. Terminal 1 (API): `npm run dev` (listens on `http://127.0.0.1:3000`, reads ignored `.env.local` pointing to disposable/dev DB).
2. Terminal 2 (UI): `npm --prefix web run dev` (opens `http://localhost:5173`, proxies `/api` and `/health` to `:3000`).
3. Use synthetic accounts (`you@example.test` with fake addresses). Stop with `Ctrl+C` in each terminal.

## 8. Rollback & open owner decisions

- **Rollback**: Re-deploy the previous application image/commit. The 3 P13 migrations are additive (new tables + nullable `Order.group_id`), so the previous app remains safe to run against the upgraded schema if needed; restore the Neon branch only if data corruption occurs.
- **Open owner decisions**:
  - **P15-09 (signup enumeration)**: Duplicate `POST /api/auth/signup` returns `409 REGISTRATION_FAILED` while new signup returns `201`. Mitigated by generic message, Argon2id hashing, CSRF/Origin checks, and shared 20/15-min IP rate limit. Proposed decision: accept as a documented low-risk limitation for the synthetic-data hackathon demo (no email verification needed).
  - **Open-Meteo eligibility**: Keep `WEATHER_ENABLED=false` unless hosted free-API terms are confirmed for a prize-bearing hackathon.
  - **P15-08 (idle welcome freshness)**: Deferred out of P16-A scope.
  - **Hosting provider selection**: Railway vs. Render (verify Node 24 support, SSE buffering/idle timeout, termination grace window, and proxy hop count).

# Deployment guide (portable single-origin Node.js)

Twiggy Genie is designed as a **single-instance, single-origin Node.js + Express 5 service** behind a single HTTPS reverse proxy. Express serves the compiled React/Vite frontend (`web/dist`), static assets, REST API (`/api/*`), authentication, Genie chat/SSE, personal order SSE, group order SSE, the remote Streamable HTTP MCP endpoint (`/mcp`), and the readiness probe (`/health`).

> Status: **Live in production on AWS Lightsail (`ap-southeast-2`, Sydney) + Neon PostgreSQL (`ap-southeast-2`, Sydney).**
> - Public HTTPS URL: https://twiggy-genie.0w7datzr76g66.ap-southeast-2.cs.amazonlightsail.com/
> - Active deployment: `version: 3`, immutable image `:twiggy-genie.app-4589b71ec0a9.3` (from clean `main` @ `4589b71`, PR #22)
> - Rollback deployment preserved: `version: 2`, `:twiggy-genie.app-bde18b27f35a.2`
> - Capacity: Lightsail `micro` (1 GB RAM, 1 node), container health check `/live`, DB readiness probe `/health`.
> - Merges to `main` do **not** auto-redeploy Lightsail; redeployments use the manual immutable-SHA process below (README/docs-only updates require no redeployment).

## Manual Lightsail redeployment workflow

Use short-lived AWS CLI credentials (`--profile twiggy-genie`, region `ap-southeast-2`). Do **not** build from a dirty working tree.

```powershell
git switch main
git pull --ff-only origin main
git status --short  # must be empty

$sha = (git rev-parse --short=12 HEAD).Trim()
docker build --platform linux/amd64 -t "twiggy-genie:app-$sha" .
docker run --rm --entrypoint sh "twiggy-genie:app-$sha" -c "id && node -v && test ! -e /app/.env.local && test ! -e /app/data"
aws lightsail push-container-image --service-name twiggy-genie --label "app-$sha" --image "twiggy-genie:app-$sha" --region ap-southeast-2 --profile twiggy-genie
# Create deployment preserving existing environment variables (write JSON as UTF-8 WITHOUT BOM in PowerShell 5.1)
# and keeping publicEndpoint.healthCheck.path = "/live", containerPort = 3000.
```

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
  - Note: Production image builds run on `node:24-slim` (`linux/amd64`, verified `v24.24.0`, non-root `node` `uid=1000`).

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

- **`GET /live`** (liveness probe): checks non-draining state only (no database query). Returns `200 { "status": "ok" }` or `503` while shutting down. Used as the Lightsail container health check path.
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

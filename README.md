# Twiggy Genie

Twiggy Genie is a food-ordering agent project for India AI Open Round 2. The TypeScript Express API supports catalogue import, account sessions, evaluation tokens and a protected menu. P1-R verified the compiled API from localhost against persistent PostgreSQL on Neon. Public application deployment remains pending. [Project status](docs/STATUS.md)

## Local setup

Use Node.js 24. The persistent PostgreSQL database is the existing `twiggy-genie` Neon project (`muddy-forest-38710078`), organization `org-little-frog-78728441`, database branch `production`. This database branch is independent of Git. The linked CLI writes the pooled `DATABASE_URL` and direct `DATABASE_URL_UNPOOLED` to the ignored `.env.local`. Use the pooled connection for the API and seed. Prisma CLI prefers the direct connection for migrations and status. [Neon connection pooling](https://neon.com/docs/connect/connection-pooling)

For a local-only PostgreSQL database, copy `.env.example` to `.env.local`, set `DATABASE_URL` to the local database, and leave `DATABASE_URL_UNPOOLED` unset. The same file is loaded by the development server, built server, Prisma CLI, seed and integration scripts. Exported variables take precedence, including variables supplied by a hosting platform. Use `.env.local` as the only local secret file. If you refresh the Neon connection settings on a linked checkout, target it explicitly with `neon env pull --file .env.local`. No LLM key is needed.

Extract the original competition ZIP so `data/twiggy_genie_v1/` contains `restaurants.json`, `dishes.json` and `intents.json`. The seed uses the first two files. The starter checks also read the intents. The dataset and actual environment files are ignored by Git.

```sh
npm ci
npm run db:generate
npm run db:migrate
npm run db:status
npm run db:seed
npm run db:seed
npm run db:verify-seed
npm run dev
```

The API defaults to port 3000. Run `npm run build` and `npm start` to use the compiled server. Build with development dependencies available. A runtime-only install uses the built `dist/` and `npm ci --omit=dev`. Keep migrations in a separate step that includes the Prisma CLI. Set `NODE_ENV=production` and the exact HTTPS `APP_ORIGIN` when serving through HTTPS. Set `HOST=127.0.0.1` for a local smoke test. See `.env.example` for session expiry, evaluation token expiry, evaluation request quotas and reverse-proxy configuration.

The import checks all source records before writing and verifies all stored fields in the same transaction. Repeating it on the same database preserves 120 restaurants and 3,000 dishes. Existing discrepancies cause the import to fail and roll back. The API reads the catalogue from PostgreSQL after seeding.

## API examples

`GET /health` returns `{"status":"ok"}` when the API can query the catalogue table in the configured schema. The following bodies can be sent as JSON.

| Request | Example JSON |
|---|---|
| `POST /api/eval/token` | `{"city":"Bengaluru","diet":"veg","allergens":["peanuts"],"budget":500}` |
| `POST /api/auth/signup` | `{"email":"you@example.test","password":"<choose a password>","profile":{"city":"Bengaluru","diet":"veg","allergens":[]}}` |
| `POST /api/auth/login` | `{"email":"you@example.test","password":"<your password>"}` |
| `PATCH /api/me/profile` | `{"address":"Sample address","coordinates":{"lat":12.97,"lng":77.59}}` |

Send `Content-Type: application/json` on JSON requests. Send `X-Twiggy-CSRF: 1` with signup, login, logout and cookie-authenticated profile edits. Signup and login set the session cookie. `POST /api/auth/logout` expires that cookie's server-side session.

The evaluation response contains only `{"token":"<opaque token>"}`. Pass it as `Authorization: Bearer <token>` to `GET /api/me`, `PATCH /api/me/profile` or `GET /api/restaurants/R001/menu`. Each issue request creates a fresh account profile for evaluation. The menu filters by city, opening snapshot, diet, listed allergens and per-dish budget. Catalogue allergen labels cannot guarantee ingredient safety or absence of cross-contact. [HTTP contracts](docs/CONTRACTS.md)

## Checks

```sh
npm run typecheck
npm run build
npm test
npm run audit:data
npm run demo
npm run test:integration
```

Set `TEST_DATABASE_URL` in the ignored `.env.local` or your environment to a separate disposable PostgreSQL database. Keep the persistent Neon branch out of this setting. The suite refuses a target matching either configured application URL, then creates, migrates, seeds and removes a unique schema in the disposable database. The test role needs permission to create a schema. On PowerShell with script execution disabled, use `npm.cmd`.

Start with [AGENTS.md](AGENTS.md). See the [workflow](docs/WORKFLOW.md), [architecture](ARCHITECTURE.md), [testing results](docs/TESTING.md) and [AI usage log](docs/AI_LOG.md).

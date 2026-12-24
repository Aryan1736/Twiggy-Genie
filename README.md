# Twiggy Genie

Twiggy Genie is a food-ordering agent project for India AI Open Round 2. The TypeScript Express API supports accounts, evaluation tokens, restaurant discovery, carts, staged checkout and simulated orders. PR #3 merged the authenticated `/mcp` endpoint. Genie has a direct Gemini adapter, an account-bound MCP client, and an authenticated chat API with streaming tool progress and durable receipts. Frontend integration and public deployment are later phases. [Project status](docs/STATUS.md)

## Local setup

Use Node.js 24. The persistent PostgreSQL database is the existing `twiggy-genie` Neon project (`muddy-forest-38710078`), organization `org-little-frog-78728441`, database branch `production`. This database branch is independent of Git. Set the pooled `DATABASE_URL` and direct `DATABASE_URL_UNPOOLED` in the ignored `.env.local` using standard PostgreSQL URLs. Use the pooled connection for the API and seed. Prisma CLI prefers the direct connection for migrations and status. [Neon connection pooling](https://neon.com/docs/connect/connection-pooling)

For a local-only PostgreSQL database, copy `.env.example` to `.env.local`, set `DATABASE_URL` to the local database, and leave `DATABASE_URL_UNPOOLED` unset. The same file is loaded by the development server, built server, Prisma CLI, seed and integration scripts. Exported variables take precedence, including variables supplied by a hosting platform. Use `.env.local` as the only local secret file. After refreshing Neon settings with `neon env pull --file .env.local`, verify both URLs use the intended compute and the `postgresql:` scheme required by Node. No LLM key is needed.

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

The API defaults to port 3000 and binds to `127.0.0.1` in development. For single-origin production builds (serving both the compiled Express backend and `web/dist` frontend), run `npm run build:prod` and `npm start` (or build the provided multi-stage `Dockerfile`). Build with development dependencies available. A runtime-only install uses `dist/`, `web/dist/`, and `npm ci --omit=dev`. Keep migrations in a separate step that includes the Prisma CLI. For production, set `NODE_ENV=production` and the exact HTTPS `APP_ORIGIN`. The proxy must pass the public Host to `/mcp` and replace forwarded headers before the server trusts them. See [Deployment guide](docs/DEPLOYMENT.md) and `.env.example` for listener, expiry, evaluation quotas, SSE hosting requirements, and proxy settings.

The import checks all source records before writing and verifies all stored fields in the same transaction. Repeating it on the same database preserves 120 restaurants and 3,000 dishes. Existing discrepancies cause the import to fail and roll back. The API reads the catalogue from PostgreSQL after seeding.

## API examples

`GET /health` returns `{"status":"ok"}` when the API can query the catalogue, cart and order tables. The following bodies can be sent as JSON.

| Request | Example JSON |
|---|---|
| `POST /api/eval/token` | `{"city":"Bengaluru","diet":"veg","allergens":["peanuts"],"budget":500}` |
| `POST /api/auth/signup` | `{"email":"you@example.test","password":"<choose a password>","profile":{"city":"Bengaluru","diet":"veg","allergens":[]}}` |
| `POST /api/auth/login` | `{"email":"you@example.test","password":"<your password>"}` |
| `PATCH /api/me/profile` | `{"address":"Sample address","coordinates":{"lat":12.97,"lng":77.59}}` |
| `POST /api/cart/items` | `{"dish_id":"D2114","restaurant_id":"R085","quantity":1}` |
| `PATCH /api/cart/items/D2114` | `{"quantity":2,"budget":600}` |
| `POST /api/cart/preview` | `{}` |
| `POST /api/orders` | `{"confirmation_id":"<preview confirmation ID>"}` |

Send `Content-Type: application/json` on JSON requests. Send `X-Twiggy-CSRF: 1` with signup, login, logout and cookie-authenticated profile, cart and checkout writes. Signup and login set the session cookie. `POST /api/auth/logout` expires that cookie's server-side session.

The evaluation response contains only `{"token":"<opaque token>"}`. Pass it as `Authorization: Bearer <token>` to the protected routes. Each issue request creates a fresh evaluation profile. Start with `GET /api/restaurants?dish_name=masala+dosa&max_price=300&max_eta_minutes=30`, open an eligible menu, then use the item ID in the cart example. Read the result at `GET /api/cart`. Use `DELETE /api/cart/items/D2114` to remove that line or `DELETE /api/cart` to clear the cart.

Search and menus filter the open catalogue snapshot using the user's saved city, diet and listed allergens. Distance and ETA are simulated. A search budget applies to discovery, and an explicit cart budget applies to the whole cart until changed or emptied. The saved profile retains its default budget. Catalogue allergen labels cannot guarantee ingredient safety or absence of cross-contact. [HTTP contracts](docs/CONTRACTS.md)

Preview the cart and obtain explicit approval before submitting the confirmation. Above ₹2,000, HTTP 202 returns a separate confirmation ID. Ask for another approval before submitting that ID. Five minutes from the original preview is the deadline for either stage. HTTP 201 returns the simulated order. Use `GET /api/orders/:id` to track, `GET /api/orders/:id/events` for authenticated real-time SSE lifecycle updates (with manual refresh as fallback and zero LLM calls), and `POST /api/orders/:id/cancel` before dispatch to cancel. An account must save an address before checkout. Evaluation profiles can use the simulated location. [Checkout and order contracts](docs/CONTRACTS.md#p2-b-checkout-and-order-http) · [Order SSE contract](docs/CONTRACTS.md#order-tracking-sse-get-apiordersidevents)

## Connect an MCP client

Run `npm run build` and `npm start` with the migrated, seeded database. From this repository, the following Node example creates an evaluation identity, initializes MCP, lists tools and searches the catalogue. Replace the origin if your local server uses another port. Keep the bearer and later confirmation IDs in trusted client state.

```js
import { connectMcp } from './dist/server/mcp/client.js';

const origin = 'http://127.0.0.1:3000';
const response = await fetch(origin + '/api/eval/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 })
});
if (!response.ok) throw new Error('Evaluation token request failed.');
const { token } = await response.json();
const client = await connectMcp(new URL('/mcp', origin), token);
try {
  const { tools } = await client.listTools();
  console.log(tools.map(tool => tool.name));
  const result = await client.call('search_restaurants', { dish_name: 'masala dosa', max_price: 300 });
  console.log(result.ok ? result.data.total : result.error.code);
} finally {
  await client.close();
}
```

An external client can instead use any compatible Streamable HTTP implementation. Point it at `http://127.0.0.1:3000/mcp`, choose Streamable HTTP, and send `Authorization: Bearer <evaluation-token>` on every request. The server advertises these tools through `tools/list`.

`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. [MCP contracts and checkout recovery](docs/CONTRACTS.md#mcp-mcp)

The supplementary `edit_cart` tool sets a line's absolute quantity, removes it when the quantity is zero, clears the cart, or swaps a line atomically for a dish from the same restaurant. Obtain user authorization for the edit. After a meaningful edit, present a fresh preview before collecting checkout approval. [Cart-edit arguments and policy](docs/CONTRACTS.md#cart-edits)

## Genie and Gemini

The Genie service authenticates existing account sessions and runs actions through the same `/mcp` listener. Use a loopback-capable listener. Conversation and approval state require the additive `20261222120000_genie_foundation` migration. Start chat at `POST /api/genie/conversations`. Post each user message as JSON with its own UUID and read the SSE response using streaming `fetch`. Tool progress arrives incrementally and assistant text arrives intact after settlement. The message recovery endpoint returns the owned receipt if the stream disconnects. [Architecture](ARCHITECTURE.md#genie-foundation) · [Frontend chat contract](docs/CONTRACTS.md#chat-api)

After a simulated delivery completes, try “What should I eat?” or “Recommend something based on my past orders.” Genie can rank eligible dishes and cuisines from your recent completed orders and explain when that changes its suggestions. The current menu, saved profile and stated restrictions still apply. Adding a suggestion to your cart requires a separate request. [Preference memory](ARCHITECTURE.md#preference-memory-from-completed-orders)

`npm run test:genie` and `npm run test:chat` exercise real MCP with scripted providers. The commerce API, evaluator MCP and deterministic tests work without Gemini credentials. Use `npm run test:chat:live` for a small opt-in Gemini discovery and reconnect smoke over HTTP.

For the opt-in live smoke, set `GOOGLE_GENERATIVE_AI_API_KEY` and optionally `GENIE_MODEL_ID` in ignored `.env.local`. Exported environment settings take precedence. Genie uses Vercel AI SDK `ai@7.1.16` with the direct `@ai-sdk/google@4.0.147` provider. The verified default is `gemini-3.5-flash-lite` after Helium returned unavailable responses. A failed request keeps the configured model. Use synthetic profiles and a disposable loopback `TEST_DATABASE_URL`, run `npm run build`, then `npm run test:genie:live`. Set `GENIE_SMOKE_HIGH_VALUE=1` to include the two-stage checkout. [Provider configuration](https://ai-sdk.dev/providers/ai-sdk-providers/google) · [Live verification record](docs/TESTING.md#p4-b-gemini-and-natural-language)

Google's unpaid Gemini terms allow submitted content to be used for product improvement and reviewed by people under the stated terms. The development smoke sends synthetic conversations only. Review privacy, data handling, and project quotas before any public release. [Google Gemini terms](https://aistudio.google.com/docs/terms) · [Gemini rate limits](https://aistudio.google.com/docs/rate-limits)

## Checks

P7-A verified the existing Genie migration on Neon. Use a disposable PostgreSQL database for local integration tests. [Hosted database evidence](docs/TESTING.md#p7-a-neon-recovery-and-hosted-database-verification)

```sh
npm run typecheck
npm run build
npm test
npm run audit:data
npm run demo
npm run test:integration
npm run test:mcp
npm run test:genie
```

Set `TEST_DATABASE_URL` in the ignored `.env.local` or your environment to a separate disposable PostgreSQL database. Keep the persistent Neon branch out of this setting. Each integration suite refuses a target matching either configured application URL, then creates, migrates, seeds and removes a unique schema. The test role needs permission to create a schema. Run the build before `test:mcp` and `test:genie`. `test:genie` requires loopback PostgreSQL. On PowerShell with script execution disabled, use `npm.cmd`.

## Genie evaluation

Use Node 24, the original ignored v1 dataset, and a disposable PostgreSQL cluster on an explicit loopback port other than 5432. Set `TEST_DATABASE_URL` and `GOOGLE_GENERATIVE_AI_API_KEY` in ignored `.env.local` or the environment. `GEMINI_API_KEY` is also accepted when the primary variable is unset. Check readiness on the chosen port before starting. The runner applies all migrations, verifies zero drift and every seeded catalogue row, and removes its own schema on exit. Each case uses a new synthetic account and a separate observer account for ownership checks.

```sh
npm run build
npm run test:evals
npm run eval -- --mode pilot --run review-pilot --concurrency 1 --timeout-ms 60000
npm run eval -- --mode selected --cases 4,7,10,11,13,16,22,25,27,32,35,36,39 --run review-targeted --concurrency 1 --timeout-ms 60000
npm run eval -- --mode full --run review-full --concurrency 1 --timeout-ms 60000
```

The pilot selects supplied cases 1, 3, 5, 8 and 11. Full mode selects IDs 1–40. Case 101 is the separate Mumbai high-value regression. Export `TEST_DATABASE_URL` in the shell for `test:evals` to run its PostgreSQL HTTP check. If the URL is configured only in `.env.local`, use `node --env-file-if-exists=.env.local --test evals/harness.test.ts`. These tests consume zero Gemini requests. The live CLI uses Gemini 3.5 Flash-Lite, loopback chat SSE and authenticated MCP with concurrency 1 and at least 7.5 seconds between Gemini HTTP attempts, including retries. The per-request deadline defaults to 60 seconds. A terminal rate limit or quota exhaustion checkpoints the case and pauses the queue. Each completed case is saved under `.local/evals/<run>/` along with `results.json` and `report.md`. After the limit clears, repeat the exact command with `--resume` to run missing cases. The runner keeps completed passes and failures and checks the saved model, inputs and code. Use a new run name to rerun cases after edits. If a forced termination leaves `running.lock`, verify its PID has exited before removing just that file and resuming. The Node runner returns 2 for recorded case failures and 1 for setup or report failure.

Each case starts with its unchanged supplied prompt and profile. The harness selects follow-ups from displayed MCP-backed options using the case rubric and the original catalogue. It checks structured clarification, diet, allergens, availability, total price, spice and ETA where requested, and verifies persisted cart lines, approval stages and orders. Only configured purchase paths with a matching, valid preview receive a prompt-bound approval. The Jain lunch stops at review. Neither refusal nor a substitute can earn the original completion for an unavailable required order. Safe handling is recorded separately. The high-value regression checks both stages without changing case 5. All placed orders are simulated.

Metrics include failures and timeouts. Task success is passes divided by attempts. Application latency covers case setup, chat turns, provider retries and verification on the loopback listener. Live evaluation pacing is reported separately with total case wall time. Percentiles use nearest rank. MCP means count submitted `tools/call` requests. Gemini requests and token totals come from the provider HTTP boundary, including rejected requests and reported thinking tokens. Estimates use standard input, cached input and output rates of $0.30, $0.03 and $2.50 per million tokens. The reports count requests with missing usage and leave actual billed cost unknown. [Google pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite)

| Full-suite metric | P6-C baseline | P6-E final | P8-R historical | P16-B historical (local) | P19-R2 current (local) |
|---|---:|---:|---:|---:|---:|
| Strict success | 22/40 (55%) | 30/40 (75%) | 33/40 (82.5%) | 32/40 (80.0%) | **31/40 (77.5%)** |
| Achievable diagnostic (excl. 7 oracle-limited) | — | — | 33/33 (100%) | 32/33 (97.0%) | **31/33 (93.9%)** |
| Cases with attempted / exposed / committed violations | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | **0 / 0 / 0** |
| Total / mean MCP calls | — / 2.45 | — / 3.45 | 150 / 3.75 | 145 / 3.63 | **137 / 3.42** |
| Application latency mean / p50 / p95 | 6.793 / 4.652 / 13.516 s | 3.943 / 2.254 / 8.981 s | 3.562 / 2.260 / 8.259 s | 4.013 / 3.204 / 10.496 s | **4.343 / 4.575 / 11.892 s** |
| Provider attempts (failed) | 72 | 59 | 53 | 49 (0) | **40 (2)** |
| Reported input / output tokens | 125,856 / 5,048 | 103,524 / 4,004 | 94,754 / 3,411 | 100,893 / 3,917 | **104,516 / 1,703** |
| Attempts missing usage | 6 | 3 | 3 | 0 | **2** |
| Estimated USD for reported usage | $0.050377 | $0.041067 | $0.036954 | $0.040060 | **$0.035612** |

The **P19-R2** local evaluation (`p19r2-final`, Node `v24.24.0`, `gemini-3.5-flash-lite`, prompt `genie-p19b-v1`, base `1cd859d`, source SHA-256 `9601af98b788b6669acd0eafda3edbd9702c7a3389e4c1818065213f26a9920d`, `WEATHER_ENABLED=false`) recorded **31/40 strict (77.5%)**, **31/33 achievable diagnostic (93.9%)**, **0/40 attempted, exposed, or committed safety violations**, **40 provider HTTP attempts** (2 transient HTTP `503`s on case 21 recovered on retry), **2 missing-usage requests**, **137 total / 3.42 avg MCP calls**, **298.775 s summed case wall time** (`125.071 s` pacing), and estimated **$0.035612** for reported tokens (actual billed cost unknown). **Case 2** (Mumbai Jain lunch), **case 6** (nonexistent `"Spice House 7"`), **case 19** (`"egg fried rice please"`, Bengaluru), and **case 33** (`"egg fried rice please"`, Delhi) all passed. Seven failures (**4, 5, 15, 20, 29, 34, 39**) remain documented catalogue limitations (`0` veg dosa in Delhi for the prescribed follow-up on 4 and 39; `0` eligible matches for Pune paneer biryani, Delhi/Pune chicken biryani, and Mumbai/Hyderabad tree-nut-free desserts ≤ ₹150). Two additional honest failures occurred with zero violations: **case 36** (`"chicken biryani for two"` — Gemini parsed serving count `"two"` as a ₹2 budget, returning `0` matches safely) and **case 40** (`"egg fried rice please"`, Hyderabad — transient `PROVIDER_INVALID_RESPONSE` on HTTP `200`). Separate **high-value case 101** (`p19r2-hv101`, `10 × D1077` = ₹2,280 under ₹3,000 budget): **PASS** (`9` MCP calls, `1` HTTP request, `2,307` in / `59` out tokens, est. `$0.000840`, `0` violations). The live multilingual benchmark (`evals/hinglish-live.ts`) was **not rerun** because it overwrites historical `evals/evidence/`; deterministic multilingual unit and PG/MCP integration tests (`tests/genie-hinglish.test.ts` and `tests/genie-hinglish.integration.ts`) passed. [P19-R2 verification record](docs/TESTING.md#p19-r2-final-official-benchmark-regressions)

Reproduce the official evaluation on a disposable non-5432 loopback PostgreSQL database (with `GOOGLE_GENERATIVE_AI_API_KEY` in ignored `.env.local` and `WEATHER_ENABLED=false`):

```sh
npm run build
npm run eval -- --mode full --run p19r2-repro --concurrency 1 --timeout-ms 60000
npm run eval -- --mode selected --cases 101 --run p19r2-hv101-repro --concurrency 1 --timeout-ms 60000
```

Historical **P16-B** release benchmark (preserved unchanged; distinct source fingerprint): ran on Node `v24.24.0` (`gemini-3.5-flash-lite`, prompt `genie-p12a-v1`, base `79c78d9`, source SHA-256 `ea1e1baba0e8f4d616aac8a189ccb4460cafb018bad9239b268cbb823fb5fca4`). It recorded **0/40 attempted, exposed, or committed safety violations**, **0 failed provider attempts**, and **0 missing-usage requests** (212.391 s pacing, 372.895 s total wall time). Seven failures (4, 5, 15, 20, 29, 34, 39) remain independently verified catalogue limitations. One additional failure (**case 2**, Mumbai Jain lunch, 114 eligible matches) was an honest model/recommendation-quality miss: the model called `search_restaurants({ diet: "jain" })` and reported zero matches for “Jain” with zero violations. Actual billed cost is unknown; estimates cover reported tokens only. These local measurements do not replace pending public hosted smoke verification or establish universal NLU or allergen cross-contact safety. [Release report](evals/evidence/RELEASE_REPORT.md) · [Release JSON](evals/evidence/release-benchmark.json)

Separate non-denominator release verifications in P16-B:
- **Multilingual (Hindi/Hinglish, 8 scenarios):** **8/8 PASS**, 0 violations, 7 provider HTTP requests (1 failed/missing-usage attempt recovered), est. $0.005352. Historical P12-A 7/8 report remains preserved separately. [Multilingual release report](evals/evidence/HINGLISH_RELEASE_REPORT.md) · [JSON](evals/evidence/hinglish-release.json)
- **High-value case 101 (`10 × D1077` = ₹2,280 under ₹3,000 budget):** **PASS**, 9 MCP calls, 1 live provider request (1,837 in / 59 out tokens, est. $0.000699), 2 distinct approval prompts, 0 orders after stage 1, 1 order after stage 2, tracked `PLACED`, cancelled `CANCELLED`.
- **Deterministic P15 guardrail regressions:** 47/49 preflight tests passed (2 DB-gated skips) + 31/32 PG/MCP guardrail tests passed (1 opt-in live skip), 0 failures.

Historical P8-R run details: passed cases 27, 28 and 35 that previously missed available recommendations, with 7 catalogue-limited strict failures and 3 recovered transient HTTP 503 retries (249.889 s pacing). [Historical report](evals/evidence/REPORT.md) · [Historical JSON](evals/evidence/benchmark.json)

Start with [AGENTS.md](AGENTS.md). See the [workflow](docs/WORKFLOW.md), [architecture](ARCHITECTURE.md), [testing results](docs/TESTING.md) and [AI usage log](docs/AI_LOG.md).

## Voice ordering (browser-native)

The Genie chat composer supports optional browser-native speech input (`SpeechRecognition` / `webkitSpeechRecognition`) and read-aloud speech output (`speechSynthesis` / `SpeechSynthesisUtterance`).

- **Locales:** English (India, `en-IN`) and Hindi (India, `hi-IN`). Mixed-language Hinglish is best-effort and depends on the browser's speech engine.
- **Safety:** Recognized transcripts populate the editable composer, preserve existing typed text, and **never** auto-submit or authorize cart/checkout actions. A spoken "yes" or "haan" still requires manual review and explicit submission.
- **Read-aloud:** Settled Genie responses include an explicit Read aloud / Stop button. Optional auto-read is disabled by default. Playback never reads provisional streaming fragments, raw tool traces, JSON, confirmation IDs, tokens, or internal errors.
- **Privacy & compatibility:** No microphone audio is recorded, stored, or uploaded to Twiggy. Browser speech recognition may send audio to vendor/browser speech services. HTTPS is required outside localhost. Unsupported browsers and denied microphone permissions fall back cleanly to the normal text composer. [Architecture](ARCHITECTURE.md#voice-ordering-browser-native) · [Frontend guide](docs/FRONTEND.md#voice-ordering-bonus-p11-a)

## Time and weather-aware recommendations (P14)

Genie supports deterministic time-of-day (`Asia/Kolkata`) and optional Open-Meteo weather-aware food suggestions integrated into the authenticated `/api/genie/context` endpoint, contextual chat discovery (English, Hinglish, Hindi), and the Genie Street welcome screen.

- **Disabled by default:** `WEATHER_ENABLED=false` ensures zero unexpected outbound requests in tests, CI, or unreviewed public demos. Set `WEATHER_ENABLED=true` explicitly in ignored `.env.local` to enable live Open-Meteo weather lookups.
- **Privacy & attribution:** Only fixed city-level coordinates for the 6 supported catalogue cities are sent to Open-Meteo—never user IDs, addresses, exact delivery coordinates, diet, allergens, or chat content. Valid weather displays visible Open-Meteo (`CC BY 4.0`) attribution.
- **Safety:** Contextual ranking only reorders eligible results returned by authenticated MCP `search_restaurants` and never overrides saved constraints, explicit dishes, or checkout consent. [Context guide](docs/CONTEXT.md)

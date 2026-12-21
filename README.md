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

The API defaults to port 3000 and binds to `127.0.0.1` in development. Run `npm run build` and `npm start` to use the compiled server. Build with development dependencies available. A runtime-only install uses the built `dist/` and `npm ci --omit=dev`. Keep migrations in a separate step that includes the Prisma CLI. For production, set `NODE_ENV=production` and the exact HTTPS `APP_ORIGIN`. The proxy must pass the public Host to `/mcp` and replace forwarded headers before the server trusts them. See `.env.example` for listener, expiry, evaluation quotas and proxy settings.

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

Preview the cart and obtain explicit approval before submitting the confirmation. Above ₹2,000, HTTP 202 returns a separate confirmation ID. Ask for another approval before submitting that ID. Five minutes from the original preview is the deadline for either stage. HTTP 201 returns the simulated order. Use `GET /api/orders/:id` to track and `POST /api/orders/:id/cancel` before dispatch to cancel. An account must save an address before checkout. Evaluation profiles can use the simulated location. [Checkout and order contracts](docs/CONTRACTS.md#p2-b-checkout-and-order-http)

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

The Genie service authenticates existing account sessions and runs actions through the same `/mcp` listener. Use a loopback-capable listener. Conversation and approval state require the additive `20261222120000_genie_foundation` migration, pending on Neon. Start chat at `POST /api/genie/conversations`. Post each user message as JSON with its own UUID and read the SSE response using streaming `fetch`. Tool progress arrives incrementally and assistant text arrives intact after settlement. The message recovery endpoint returns the owned receipt if the stream disconnects. [Architecture](ARCHITECTURE.md#genie-foundation) · [Frontend chat contract](docs/CONTRACTS.md#chat-api)

`npm run test:genie` and `npm run test:chat` exercise real MCP with scripted providers. The commerce API, evaluator MCP and deterministic tests work without Gemini credentials. Use `npm run test:chat:live` for a small opt-in Gemini discovery and reconnect smoke over HTTP.

For the opt-in live smoke, set `GOOGLE_GENERATIVE_AI_API_KEY` and optionally `GENIE_MODEL_ID` in ignored `.env.local`. Exported environment settings take precedence. Genie uses Vercel AI SDK `ai@7.1.16` with the direct `@ai-sdk/google@4.0.147` provider. The verified default is `gemini-3.5-flash-lite` after Helium returned unavailable responses. A failed request keeps the configured model. Use synthetic profiles and a disposable loopback `TEST_DATABASE_URL`, run `npm run build`, then `npm run test:genie:live`. Set `GENIE_SMOKE_HIGH_VALUE=1` to include the two-stage checkout. [Provider configuration](https://ai-sdk.dev/providers/ai-sdk-providers/google) · [Live verification record](docs/TESTING.md#p4-b-gemini-and-natural-language)

Google's unpaid Gemini terms allow submitted content to be used for product improvement and reviewed by people under the stated terms. The development smoke sends synthetic conversations only. Review privacy, data handling, and project quotas before any public release. [Google Gemini terms](https://aistudio.google.com/docs/terms) · [Gemini rate limits](https://aistudio.google.com/docs/rate-limits)

## Checks

P4-R passed 104 deterministic tests and a local live chat smoke on disposable PostgreSQL. The Genie migration remains pending on Neon because both direct preflight connections timed out. Use the local database setup for development until hosted verification can resume. [Review evidence](docs/TESTING.md#p4-r-independent-review)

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

Start with [AGENTS.md](AGENTS.md). See the [workflow](docs/WORKFLOW.md), [architecture](ARCHITECTURE.md), [testing results](docs/TESTING.md) and [AI usage log](docs/AI_LOG.md).

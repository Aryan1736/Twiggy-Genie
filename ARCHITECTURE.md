# Twiggy Genie architecture

The P1 foundation, P2 commerce API, P3 MCP adapter, and P16-A single-origin production serving use the following architecture.

In production (`NODE_ENV=production`), the same Express 5 service resolves `web/dist` relative to `import.meta.dirname` and serves compiled Vite assets (`public, max-age=31536000, immutable` for hashed `.js`/`.mjs`/`.css` bundles, `public, max-age=3600` for non-hashed public assets, `no-cache` for `index.html`) plus a safe Express 5 SPA fallback restricted to `GET`/`HEAD` on `/`, `/groups/join`, and `/groups/join/` when `Accept` allows HTML. `/api/*`, `/mcp`, `/health`, `/assets/*`, missing asset files, and unsupported methods never fall back to `index.html`. See [Deployment guide](docs/DEPLOYMENT.md).

```mermaid
flowchart LR
  Client[Browser or eval client] --> API[Express API]
  Evaluator[Official or compatible MCP client] --> MCP[Streamable HTTP /mcp]
  MCP --> Auth
  MCP --> Commerce
  API --> Auth[Session and bearer verification]
  API --> Commerce[Shared discovery, cart and checkout services]
  Auth --> Prisma[Prisma and pg]
  Commerce --> Policy[Diet, allergens, budget and ETA]
  Commerce --> Prisma
  Prisma --> DB[(PostgreSQL)]
  Seed[Validated original JSON seed] --> Prisma
```

## Backend foundation

Signup hashes the password with Argon2id and inserts the account, profile and session atomically. Login checks the stored Argon2id hash and creates a new session. The server returns a cookie with an opaque value. In production it uses the `__Host-` prefix, `Path=/`, Secure, HttpOnly and SameSite=Lax. Cookie writes require a custom header and check Origin when present. The API is same-origin and provides no cross-origin credential support. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) · [OWASP CSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)

Session cookies and evaluation tokens use 32 random bytes. Database lookup uses SHA-256 digests. Expired credentials are rejected. Logout removes the presented session. Session expiry defaults to seven days and evaluation token expiry to one day. Profile updates derive the owner from the credential and share a per-user write lock with cart mutations. Defaults are configurable for local and evaluation use.

The migration includes unique emails and digests, user foreign keys, city and dietary enums, whole-INR integer prices and budgets, timestamp fields with time zones, and catalogue value checks. The seed preserves source coordinates, IDs, availability and description text. Menu responses expose an allowlist of restaurant and dish properties. In-process rate limits apply per IP for one service instance. Request logs record a generated request ID, HTTP status and timing. Bodies, paths, credentials and database errors are excluded from request logs.

Coordinates provided explicitly carry the `provided` source. For city-only profiles or addresses without coordinates, `city_default` denotes a simulator point. No address geocoding occurs. City points are Bengaluru (12.9716, 77.5946), Mumbai (19.0760, 72.8777), Delhi (28.6139, 77.2090), Hyderabad (17.3850, 78.4867), Pune (18.5204, 73.8567) and Chennai (13.0827, 80.2707). Menu ETA adds the dish prep time to estimated travel time at 20 km/h, rounded up to whole travel minutes.

## Commerce services and PostgreSQL transactions

Express obtains the authenticated user ID and delegates to `searchRestaurants`, `getMenu`, `viewCart`, `addItem`, `setItemQuantity` or `clearCart`. Inputs are parsed by the service using shared schemas, so an MCP adapter can reuse the same validation and domain rules. Discovery reads the profile, selects at most 101 restaurant rows and uses one bounded dish query for candidate restaurants. A city over 100 candidates or a filtered menu over 100 rows fails explicitly. The supplied catalogue has 20 restaurants per city and 25 dishes each. Restaurant descriptions are excluded from discovery queries and outputs. Sources of freshness are the persisted profile and imported catalogue snapshot.

`Cart` has a unique owner, optional restaurant and budget override, and a revision. `CartItem` has one row per cart and dish. Its foreign keys use the same restaurant ID for both parents, so an inconsistent dish/cart pairing cannot reach the database. The migration adds the tables, an index on the catalogue's dish/restaurant pair for the foreign key, and constraints for quantity, version and budget. Totals are derived from current menu prices and quantities. Cart eligibility uses the same policy as menu discovery. Existing affected items remain visible with warning codes after a profile edit and can be reduced or removed.

Every profile or cart write starts a Read Committed transaction and acquires the same transaction-scoped advisory lock keyed by authenticated user ID. Lock order is user first, followed by profile/cart reads, line and header writes, then commit. First-cart creation, validation, line writes and version changes are atomic. A waiting transaction reads the latest committed profile and cart after it acquires the lock. Cart views use Repeatable Read so header, profile and lines form one snapshot. Different users transact independently, except in the harmless event of a hash collision that serializes their writes. Catalogue import is out of band and insert-and-verify only. [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html) · [Neon connection pooling](https://neon.com/docs/connect/connection-pooling)

The supplementary MCP cart editor uses the existing set and clear services. Its replacement service acquires the same write lock, verifies that the target is a new line at the current restaurant, and validates the complete proposed cart against the current profile, open state and effective budget. It deletes the old line, inserts the new line and increments the existing cart revision in a single commit. The revision invalidates earlier checkout previews.

## Checkout and order lifecycle

`previewOrder` and `placeOrder` reuse `withUserWrite`, `readCartState`, `cartSnapshot` and the cart's validation. Each preview generates a fresh 32-byte opaque ID and stores its SHA-256 digest. The `CheckoutConfirmation` row binds the owner, cart ID and revision, five-minute expiry, stage and digest of a canonical server snapshot. The snapshot includes dish IDs and quantities, prices, total, effective budget, restaurant details, the profile revision, diet, allergens and delivery location. Profile writes increment a revision so restoring prior values does not reactivate a preview. Accounts require a saved address. Evaluation users may use their saved simulation point.

Placement acquires the per-user transaction lock, checks the owned credential, takes shared PostgreSQL row locks on its catalogue rows in dish-ID order, and then reads the cart, profile and policy inputs. The snapshot includes the catalogue rows' `xmin` version markers. A committed edit followed by restoration invalidates the earlier snapshot, even when the visible fields match. The locks hold the validated catalogue rows through checkout commit. An approval that expires while waiting fails when evaluated under the transaction lock. [PostgreSQL row locking](https://www.postgresql.org/docs/18/explicit-locking.html) · [PostgreSQL row versions](https://www.postgresql.org/docs/18/ddl-system-columns.html)

A high-value first approval consumes step 1 and inserts a distinct step 2 in the same transaction with the original expiry. Final placement persists the order, copies the line data, records PLACED, consumes the final credential and clears the purchased cart in one commit. Unique constraints on the final credential and on cart ID plus revision protect the logical checkout. A retry of that final credential exposes only the owned order reference with the consumed error. Order items use stored IDs, names, quantities and unit prices and have an update-blocking trigger. They have no live catalogue relationship. This preserves the sale snapshot through catalogue changes.

At placement the simulator stores its scheduled timestamps. ACCEPTED falls two seconds after PLACED and PREPARING follows at five seconds. Dispatch and delivery follow using one wall-clock second per simulated minute of preparation and travel, with a minimum of one second per segment. Personal tracking and cancellation acquire the owner advisory lock first. Group tracking acquires the caller and group advisory locks and checks active membership. Both paths then acquire the same `Order` row lock with `FOR NO KEY UPDATE`, re-read state, and append the due events. Group SSE projects due status without writing. A restarted process can materialize the same history from the persisted timestamps. Cancellation is allowed before dispatch and recorded as a terminal event. A repeated cancellation returns the original result. A rejected late cancellation still persists previously due progression. [Prisma transactions](https://www.prisma.io/docs/orm/prisma-client/queries/transactions)

### Live order tracking via SSE

`GET /api/orders/:id/events` (`server/commerce/order-events.ts`) reuses `trackOrderWithSchedule` and the existing per-user PostgreSQL advisory lock inside `withUserWrite`. No second simulator exists, and the unique `(order_id, status)` constraint prevents duplicate persisted `OrderEvent` rows when multiple tabs or clients subscribe concurrently.

- **Scheduling strategy:** Each open stream schedules its next check around `nextTransitionAt` from the persisted timestamps, capped at a bounded 5-second interval (100 ms minimum floor) with a `checking` guard preventing overlapping async checks. Same-process cancellations and advances also trigger an in-process listener so `CANCELLED` pushes immediately. Tradeoff: zero Redis/broker dependency and low DB load while still detecting cross-process cancellations or revoked sessions within 5 seconds.
- **No long-lived DB transaction:** Connections are acquired only for each brief credential check and `trackOrderWithSchedule` call.
- **Session & resource safety:** Every check re-verifies that the presented session cookie or evaluation bearer digest is still present and unexpired in PostgreSQL. Per-account streams are capped at 4 (`429 RATE_LIMITED`), global streams at 64 (`503 STREAM_BUSY`), write backpressure at 64 KiB, heartbeats at 10 seconds, and stream lifetime at 2 minutes. All timers and listeners clear on disconnect, terminal state, auth revocation, DB error, or server shutdown (`closeOrderStreams`).
- **Frontend consistency:** `OrderStreamManager` (`web/src/api/order-stream.ts`) keeps at most one SSE connection per displayed non-terminal order (capped at 3 concurrent streams), skips terminal orders, uses bounded exponential backoff on reconnect, ignores duplicates/stale revisions, and closes immediately on cancellation, delivery, unmount, logout, or account switch. Zero Gemini calls are made for live tracking.
- **Proxy requirements:** Production proxies must disable response buffering (`X-Accel-Buffering: no`, `Cache-Control: no-store, no-transform`) and allow long-lived HTTP responses up to at least 2 minutes. Public HTTPS proxy verification remains pending.

### Voice ordering (browser-native)

`web/src/voice/speech.ts` and `web/src/voice/useVoiceControls.ts` add speech input and output strictly as a client-side extension of the existing chat composer and settled message list:

- **Zero backend/schema changes:** No paid speech API, API key, server-side audio storage, database migration, or extra LLM call is introduced.
- **Separate feature detection:** `detectSpeechRecognition` checks `SpeechRecognition` and `webkitSpeechRecognition`; `detectSpeechSynthesis` checks `speechSynthesis` and `SpeechSynthesisUtterance`. Unsupported browsers keep the normal text composer active.
- **Bounded, non-submitting input:** `SpeechRecognitionController` enforces a single active session, a 30-second max listening window, interim/final transcript merging that preserves existing typed text and respects the 2,000-character limit, and clean teardown on stop, error, unexpected end, navigation, logout, account switch, or unmount. It never auto-submits transcripts; every submitted voice message enters the existing authenticated chat pipeline with full diet, allergen, budget, preview, and high-value approval checks.
- **Safe, mutually exclusive output:** `SpeechSynthesisController` reads only settled responses via `buildTurnSpeechText` (assistant/clarification text and safe summaries of authoritative preview/order cards). It excludes tool traces, JSON, confirmation/prompt IDs, tokens, and internal errors. Optional auto-read defaults to `false` and skips historical turns on load. `createVoiceCoordinator` enforces mutual exclusion so recognition stops playback and playback aborts recognition.
- **Privacy and browser dependency:** Microphone access is requested only after explicit click. Recognition may rely on external browser/vendor speech services and requires HTTPS outside localhost. Hinglish code-switching is best-effort; full deterministic Hinglish language handling is deferred to P12.

### Group ordering (P13-A, P13-B & P13-C backend complete)

P13-A adds `GroupOrderSession`, `GroupMembership`, and `GroupInvitation`, shared Zod contracts (`shared/group.ts`), advisory locks (`server/group/transaction.ts`), `server/group/service.ts`, and `/api/groups`. P13-B adds `GroupCartItem`, `server/group/basket.ts`, `withUserAndGroupWrite`, five `/api/groups/:id/basket*` routes, individual diet/allergen/budget + group budget checks, privacy masking (`NEEDS_ATTENTION`), `expected_revision` conflict detection, and atomic leave/removal cleanup. P13-C completes the backend with `20261222150000_group_ordering_checkout` (`Order.group_id` XOR personal/group, `GroupCheckoutConfirmation`, immutable `GroupOrderContribution`, aggregate `OrderItem.quantity` up to `990`), `withMultiUserAndGroupWrite` (sorted user locks → group lock → catalogue `FOR SHARE` locks with bounded retry), reused checkout helpers from `server/commerce/checkout.ts`, host-only preview/two-stage >₹2,000 checkout/cancellation, participant order tracking without host address, `group_id: null` preference memory exclusion, and viewer-safe authenticated SSE (`GET /api/groups/:id/events`). Frontend UI (P13-D) and independent review (P13-R) remain pending. [Full group ordering architecture](docs/GROUP_ORDERING.md)

The backend enforces the stages and accepts the exact checkout snapshot. In P4 the host must use two separate explicit user messages for a high-value order. It must bind each message to the pending user, preview and approval stage, use it once and keep both credentials out of model context.

## MCP transport and identity

Express authenticates the bearer on every applicable `/mcp` request. Each accepted POST gets its own SDK server and Streamable HTTP transport. Express closes them after the response or a connection close. A commerce transaction already admitted may finish after the disconnect. The SDK handles the protocol lifecycle, negotiation and message framing. A shared tool registry maps validated calls to commerce services. Each SDK handler receives the user ID from its own verified HTTP request. There is no MCP session to share or resume. Commerce state and simulator timestamps live in PostgreSQL.

The server replies with JSON for requests and accepts notifications with empty HTTP 202 responses. GET and DELETE return 405. The endpoint checks the Host against `APP_ORIGIN` and allows loopback hostnames in development and tests. A supplied Origin must match `APP_ORIGIN` exactly. Clients may omit Origin. The endpoint applies a 16 KiB uncompressed JSON limit and a separate per-IP request limit. Protocol versions from June 2025 onward use one message per POST. The SDK retains March 2025 batch compatibility. Production HTTPS proxy configuration must preserve the public Host. Browser clients served from another origin need an explicit future integration decision. [Streamable HTTP specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [TypeScript SDK server guide](https://ts.sdk.modelcontextprotocol.io/server)

## Persistent database

Neon hosts PostgreSQL for project `muddy-forest-38710078` on its `production` database branch. The service stays a long-running Node.js Express process, with one Prisma client and one `pg` pool per process. The pool uses Neon's pooled endpoint from `DATABASE_URL`. Imports use the same application URL. Prisma CLI uses `DATABASE_URL_UNPOOLED` for migrate deploy and status so migration locking can use a direct session. Runtime TLS verifies the certificate and hostname for Neon-issued URLs, and the driver enables channel binding. [Neon secure connections](https://neon.com/docs/connect/connect-securely) · [Prisma PostgreSQL connections](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/postgresql)

The CLI's ignored `.neon` file pins the database target and the tracked `neon.ts` declares the Postgres-only service policy. The CLI can refresh the ignored `.env.local`. Process environment values take precedence. A measured Neon connection exceeded the original three-second connection limit. The pool now allows up to 15 seconds to connect or acquire a client, retains a five-second query timeout, and allows the seed transaction up to 15 seconds to start. One readiness query checks application table presence and an open restaurant with a dish. Shutdown marks readiness unavailable, closes both order stream types, and rejects new streams and chat turns. The listener stays open while accepted chat settles so internal MCP can finish. HTTP then closes before Prisma disconnects, with a 65-second forced-exit deadline.

## Target architecture

```mermaid
flowchart TD
  Web[React chat and cart] --> Genie[Server agent and consent state]
  Genie --> MCP[Streamable HTTP /mcp]
  External[Inspector and judges] --> MCP
  Web --> API[Auth and commerce API]
  API --> Domain[Shared commerce service]
  MCP --> Domain
  Domain --> DB[(PostgreSQL)]
  Sim[Order simulator] --> DB
  Sim --> Web
```

Keep one TypeScript service for the API, agent, MCP server and simulator. Deploy the built React app on the same origin. Give Genie an actual MCP client. All write paths must call the same domain service. The model receives task data and typed results, never tokens, confirmation secrets or arbitrary restaurant descriptions. The agent host can keep the ID returned by preview and attach it to an approved call.

## Genie foundation

`createGenie` accepts an authenticated account session on each operation. The account uses the same identity for REST and MCP. `createGenieMcp` issues a fresh 90-second bearer per connected turn and reuses it for that turn's MCP calls. The verifier uses the existing digest lookup. Genie revokes the bearer on close, sweeps expired records on issuance and caps outstanding records at four per account. The browser has its session cookie. MCP receives the bearer over the app's configured loopback port. The client blocks redirects, checks advertised schemas and applies eight-second request and 45-second turn deadlines. A wildcard or loopback listener works in production and development. The future chat handler must run after the listener has bound and have access to its actual port. The production MCP Host allowlist accepts loopback names from loopback connections.

PostgreSQL stores conversation ownership, settled turn receipts and any outstanding approval. A separate public prompt ID is minted at each stage. `AWAITING_FIRST` accepts a whole affirmative or negative message bound to that prompt. A normal approval claims `PLACING_FINAL`. A high-value first approval claims `PLACING_FIRST` and can only issue `AWAITING_SECOND`. The second prompt requires a different user message and advances to `PLACING_FINAL`. `COMPLETED`, `REJECTED`, `EXPIRED` and `INVALIDATED` clear the trusted credential. Backend validation checks cart revision, profile revision, address, catalogue versions, total, stage and expiry before writing an order. A new preview, trusted cart edit or constraints change supersedes pending prompts account-wide. REST changes are detected by backend snapshot validation even when the displayed total is unchanged.

The existing per-user PostgreSQL lock serializes short claim and finish transactions across conversations. A durable 90-second turn claim covers the network gap, with no transaction held across MCP. The unique owner/message key prevents duplicate actions. A lost browser response can replay the stored receipt. A lost final placement response leaves `PLACING_FINAL` as an uncertain outcome. Explicit recovery reuses that credential, follows owner-only `PREVIEW_USED` with `track_order`, and resumes the original authorization if its call never reached MCP and the credential is still valid. The backend uniqueness constraint protects the cart revision. A different preview waits until final uncertainty resolves. If the host crashes while handling a first high-value response, expiry of the claim discards that sequence. Stage one can only create a challenge and cannot create an order. The user needs a new preview and two fresh approvals. A cart or cancellation response can also be lost after commit. Genie records uncertainty and the client must inspect current state before authorizing a new mutation.

The provider sees a bounded transcript, shopping constraints and validated read projections. Checkout and cart writes use the trusted action path. Order tracking omits addresses and error observations carry allowlisted codes. JSON receipts expose safe summaries and public prompt references. Raw confirmation credentials live only in the private conversation row while a stage or final recovery needs them. The database stores that recoverable value in a restricted application table. Database roles and backup access therefore protect both pending credentials and delivery information. No provider reasoning is persisted.

The competition limits are 12 conversations per account, 100 messages per conversation plus up to four reserved final-recovery attempts if needed, and 2,000 characters per user or assistant message. Conversation creation prunes eligible inactive history older than 30 days for that account. Unresolved final placement keeps its recovery credential until it is resolved. The provider sees at most 12 recent turns and may execute up to four reads in one turn. The existing MCP rate limit applies to loopback traffic and should be load-tested before public deployment.

### Gemini interpretation and guarded cart changes

The direct Google adapter uses one SDK request per provider step. The versioned `genie-p4b-v1` instructions guide discovery and clarification. For a read proposal, Genie validates arguments, intersects filters with saved and conversation restrictions, invokes MCP and passes back a bounded observation. The adapter keeps opaque SDK function-call signatures in that turn's closure so Gemini can receive its tool result. The database stores redacted conversation text, safe receipts and usage counters. It excludes raw provider messages and reasoning.

For a clear cart or cancellation request, the host parses a bounded command from the actual user text and resolves exact names, IDs, quantities and singular cart references through authoritative MCP results. Gemini can propose the resolved action. The host requires an exact match before a write. Order lookup uses an explicit ID or a conversation order reference. Conditional or ambiguous language leaves checkout authorization to its own prompt-bound message, and an ambiguous cart target asks for an exact selection.

Saved city, diet and allergens remain authoritative. Recognized natural-language exclusions further narrow the conversation. Discovery limits only filter search. Explicit purchase or meal-total ceilings also restrict the conversation’s cart edits and checkout, up to the saved or explicitly authorized shopping budget. An unrecognized declared allergy blocks new recommendations and positive cart changes until the user revises the task restrictions. For a signed-in cart mutation, MCP carries an internal guard in request metadata. The commerce transaction checks cart identity and revision, profile revision and the resulting cart's task policy under the existing user lock. External evaluator tool schemas stay compatible. Checkout snapshot validation still binds the approved cart, profile and catalogue state.

Provider calls have a shared 20-second step deadline, capped by the remaining turn time, and produce at most 768 output tokens per request. A turn allows five model steps, four proposed reads and eight MCP calls overall. Identical validated read proposals stop the loop. Gemini uses bounded tool results and at most 12 recent turns with per-message truncation. The host records observed request duration and available input/output token counts. Failed requests retain their safe error classification and omit unknown usage.

### Preference memory from completed orders

For broad recommendations and supported requests such as “Recommend something based on my past orders,” Genie reads up to 30 completed orders for the authenticated account, newest first. A due simulated delivery counts even if tracking has yet to materialize its final status. Cancelled and still-active orders are excluded. Each order contributes one count per dish ID and one count for the restaurant's current catalogue cuisine when that restaurant is available in the catalogue. Most recent order time breaks frequency ties.

The host applies existing discovery policy in one authenticated MCP search. It ranks current results by exact dish frequency and recency, then by cuisine frequency and recency, with MCP ordering as the final tie-breaker. An explicit history request limits suggestions to eligible history matches when available and can offer ordinary suggestions when none match. If history is empty, ordinary requests fall through to existing discovery, and explicit history requests can use an already specified course or task dish or cuisine. User and profile restrictions still determine eligibility. Named-food discovery, ordinary course discovery, and commerce actions keep their existing routes.

The host derives signals on demand from the existing order and catalogue tables. There is no separate stored preference profile. Signals contain no inferred dietary or allergy restrictions and stay in the host. The existing bounded conversation transcript may include the redacted recommendation text shown in chat. Personalization can change which eligible dishes appear and their order. It makes no cart or order changes.

### Time and weather-aware context (P14-A)

A small deterministic context engine (`shared/context.ts`, `server/context/time.ts`, `server/context/weather.ts`, `server/context/recommendations.ts`) resolves `Asia/Kolkata` meal periods with an injectable clock and fetches optional current city-level weather from Open-Meteo (`WEATHER_ENABLED`, default `false`). Weather requests use fixed HTTPS endpoints, allowlisted 6-city coordinates, 2.5s `AbortController` timeout, 16 KiB body cap, `redirect: 'error'`, Zod validation, freshness checks, 15-minute bounded cache, in-flight deduplication, and 60-second failure cooldown. Contextual chat turns run at most one authenticated MCP `search_restaurants` call (`limit: 20`), distinguish user-stated from provider-observed weather, respect P8-A explicit course-request ordering, and degrade gracefully to time-only suggestions when weather is unavailable. [Context documentation](docs/CONTEXT.md)

### Chat transport and durable recovery

Express attaches an SSE observer to the existing Genie service after the owner-scoped turn claim. The observer can publish real tool starts, tool results and provider usage as they happen. The authoritative cart, preview, order and final assistant text are sent from the settled receipt. Public schemas wrap each event with a stable ID, conversation and message UUIDs, and its event index. Tool summaries derive from allowlisted request fields and validated MCP results. Text comes from completed steps and does not stream individual model tokens.

An HTTP socket owns delivery only. Accepted turns settle independently of disconnect and still face the 45-second execution deadline and account concurrency lease. Chat applies a shared per-IP quota of 240 requests per 15 minutes and a per-process cap of 16 active submissions. The stream uses a 10-second heartbeat, a 60-second lifetime, a 64 KiB outstanding write limit and `X-Accel-Buffering: no`. Graceful shutdown pauses new chat submissions and drains accepted turns while the internal MCP listener remains available. Validate proxy buffering, distributed admission and shutdown behavior in the deployment environment.

Completed messages store their safe events in the existing PostgreSQL receipt. A repeat POST with the same ID and payload replays that receipt. Reconnecting clients can fetch the owned turn without submitting another operation. A process interruption before settlement can lose provisional tool frames. After 90 seconds the lease can settle as uncertain, with final checkout recovery still governed by the original credential and owner. The original authorization expiry ends the account-wide uncertainty hold. A different conversation can proceed after expiry while the original conversation remains available for owner recovery. Explicit recovery through the HTTP API uses a fresh message ID each time. [HTTP and SSE contract](docs/CONTRACTS.md#chat-api)

## Data model

| Entity | Fields and decisions |
|---|---|
| Users, profiles and credentials | Separate real accounts and fresh eval users. Persist city, address, coordinates and their source, diet, allergens and optional budget. Bind sessions and token digests to user IDs. |
| Restaurants and dishes | Preserve R and D IDs. Foreign key dishes.restaurant_id. Index city and restaurant ID. Keep raw descriptions out of agent outputs. |
| Cart and lines | One active cart per user, version incremented on edits. Store dish ID and positive quantity. Start with one restaurant per cart. Ask before switching. |
| Checkout confirmation | Credential digest, owner, cart ID and version, canonical snapshot digest, approval stage and optional parent, expiry and consumption timestamps. |
| Genie conversation and turn | Owner, task constraints, clarification, last observed cart and trusted checkout phase. Ordered turns record user text, safe events and consumed approval stages. A composite foreign key binds turns to the same account as the conversation. |
| Orders and lines | Owner, unique final confirmation and cart revision, address, delivery coordinates, profile policy, budget, immutable item and price snapshots, ETA and scheduled timestamps. |
| Order events | Persist individual transitions from PLACED through delivery or cancellation. The order and status pair is unique. |

## Decisions to test

- POST /api/eval/token must create a fresh isolated user each time and return just a token. Accept the exact profile fields from the brief. A city-only profile needs a documented simulated city coordinate. Mark the ETA as estimated. Use actual saved coordinates for normal users.
- P3 exposes the eight mandatory tools and supplementary `edit_cart`. P4-A separates trusted user actions from read-only provider proposals.
- Recompute totals from authoritative rows. A budget change requires explicit consent. For orders above ₹2,000 require a separate additional confirmation. After first approval return a pending challenge bound to the same snapshot. A single call must never complete that flow. External clients are responsible for collecting human consent. An ID alone proves a preview exists. Genie additionally checks the latest user turn and its pending approval state in code.
- Reject invalid, stale, mismatched, expired or consumed previews. In a database transaction lock the cart and preview, recheck constraints and open status, consume the preview and create exactly one order. Test concurrent submissions.
- Document the simulator speed, rounding, opening-state snapshot and cancellation policy. A simple ETA for one restaurant uses the maximum preparation time of the cart items plus travel time.

## Governance and implementation boundaries
See docs/DECISIONS.md for decision status and docs/CONTRACTS.md for proposed wire shapes. Domain service is the authority for policy and transactional writes; transport and UI cannot bypass it. Persist sessions, cart constraints, preview state and order events; avoid relying on in-memory state across restarts. Treat profile edits as explicit authenticated operations, not instructions in chat or catalogue data. Use rate limits, request validation, CSRF protection for cookie writes, bounded tool loops and sanitized logs. No production credentials in client bundle. Actual schema, indexes, deployment topology and simulator timings must be updated after implementation.

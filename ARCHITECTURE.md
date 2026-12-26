# Twiggy Genie — Architecture

Twiggy Genie is a **single-instance, single-origin Node.js 24 + TypeScript + Express 5 application** that serves:
1. The compiled React 19 / Vite frontend (`web/dist`)
2. The authenticated Commerce REST API (`/api/*`)
3. The Genie conversational agent API & SSE stream (`/api/genie/*`)
4. The remote Streamable HTTP MCP server (`/mcp`)
5. Live personal & group order SSE streams (`/api/orders/:id/events`, `/api/groups/:id/events`)
6. Liveness (`/live`) and database readiness (`/health`) probes

All persistent state — accounts, sessions, evaluation bearer tokens, catalogue, carts, staged confirmations, immutable orders, order events, group sessions, and Genie conversation receipts — lives in **PostgreSQL** (Neon Sydney `ap-southeast-2`, accessed via Prisma 7 + `pg`).

> For deployment details, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). For API/MCP wire shapes, see [docs/CONTRACTS.md](docs/CONTRACTS.md). For group ordering internals, see [docs/GROUP_ORDERING.md](docs/GROUP_ORDERING.md).

---

## 1. System Overview

```mermaid
flowchart LR
  Browser["Browser (React/Vite SPA)"] -->|HTTPS cookies + CSRF| Express["Express 5 Single-Origin Server"]
  ExtMCP["External MCP Clients\n(Inspector, Claude, Evaluators)"] -->|Streamable HTTP + Bearer| MCP["/mcp Endpoint\n(MCP TypeScript SDK)"]

  Express --> Auth["server/auth.ts\nSessions & Bearer Digests"]
  Express --> REST["/api/* REST Routes"]
  Express --> Genie["server/genie/service.ts\nAgent Host & Consent State"]
  Express --> SSE["Order & Group SSE\n(server/commerce/order-events.ts,\nserver/group/events.ts)"]

  Genie -->|Loopback HTTP + 90s Bearer| MCP
  Genie -->|Policy-gated tool loop\n(no place_order / confirmation_id)| Gemini["Google Gemini\n(gemini-3.5-flash-lite)"]
  MCP --> Auth
  MCP --> Tools["server/mcp/tools.ts\n9 Typed Tools"]
  REST --> Commerce["Shared Commerce Services\n(server/commerce/*)"]
  Tools --> Commerce
  SSE --> Commerce
  Commerce --> Policy["server/domain/policy.ts\nDiet, Allergens, Budget, ETA"]
  Commerce --> PG[("PostgreSQL 18\n(Neon ap-southeast-2)")]
  Auth --> PG
  Genie --> PG
```

### Why Genie uses the same `/mcp` server as external AI assistants
Genie does **not** bypass MCP with direct database or commerce shortcuts when executing user-triggered shopping actions (`server/genie/mcp.ts`). On every connected turn, the host mints a fresh, short-lived **90-second bearer token** bound to the authenticated account, calls its own loopback `http://127.0.0.1:$PORT/mcp` endpoint using the official `@modelcontextprotocol/sdk` client, and revokes the token when the turn closes.

- **Single enforcement boundary:** External evaluators, MCP Inspector, Claude Desktop, and Genie all hit the exact same Zod input/output schemas, authentication checks, policy enforcement, and PostgreSQL transactions.
- **No fake MCP:** Tool traces displayed in the UI (`tool_started` / `tool`) record real MCP `tools/call` executions, timings, and outcomes.
- **No credential leakage:** Only the trusted host sees the loopback bearer token and `confirmation_id`; neither is passed to Gemini.

---

## 2. End-to-End Request Lifecycle

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant UI as React SPA
  participant API as Express /api/genie
  participant State as GenieState (PG)
  participant Host as Genie Host (service.ts)
  participant LLM as Gemini 3.5 Flash-Lite
  participant MCP as Loopback /mcp
  participant DB as PostgreSQL

  User->>UI: Send message (with message_id UUID)
  UI->>API: POST /api/genie/conversations/:id/messages (SSE)
  API->>State: Claim turn lease (90s) & persist user text
  State->>DB: Check owner, idempotency digest, phase
  API-->>UI: event: turn_started

  Host->>Host: Deterministic UI actions + safety floor\n(bypass, unverified allergy, withdraw, orderRequest, consent)
  alt Deterministic fast path
    Host->>MCP: preview_order / track_order / cancel_order / UI add/edit
  else Natural-language turn (agent loop, max 6 steps)
    loop Up to 6 steps (max 4 parallel calls/step)
      Host->>LLM: Sanitized context + reply_language + agentTools
      LLM-->>Host: Tool call(s) or natural answer/clarification
      Host->>Host: set_chat_filters runs FIRST (monotonic narrowing);\ncheck framing, diet/allergen/budget/ETA, hallucination guards
      Host->>MCP: Real authenticated MCP tool call(s)
    end
  end
  MCP->>DB: Advisory lock + policy validation + transactional read/write
  MCP-->>Host: Validated DTO result
  API-->>UI: event: tool_started / event: tool (incremental)

  Host->>Host: Validate prose grounding against final cards
  Host->>State: Commit receipt & clear turn lease
  API-->>UI: event: suggestions / cart / preview / order / assistant / done
```

The HTTP socket owns **delivery only**. Once a turn claim is accepted, it settles independently of client disconnect (bounded by a 45-second execution deadline). Reconnecting clients replay the exact persisted receipt using the same `message_id` or `GET /api/genie/conversations/:id/messages/:messageId`.

---

## 3. Authentication, Authorization & Per-User Isolation

Implemented in `server/auth.ts`, `server/credentials.ts`, and `server/app.ts`:

- **Two identity kinds (`UserKind`):**
  - `account`: Email + Argon2id password hash, opaque 32-byte session cookie (7-day default TTL). In `NODE_ENV=production`, cookies use `__Host-twiggy_session` with `HttpOnly`, `Secure`, `SameSite=Lax`, and `Path=/`.
  - `evaluation`: Created via `POST /api/eval/token` with `{ city, diet, allergens, budget? }`. Returns only `{"token": "..."}` (1-day default TTL). Each request creates a **fresh, completely isolated user** with a simulated city default coordinate.
- **Digest-only credential storage:** Both `Session` and `BearerToken` store **SHA-256 digests** of 32-byte random opaque tokens — raw credentials are never stored in the database.
- **CSRF & Origin protection:** Cookie-authenticated mutations require the `X-Twiggy-CSRF: 1` header and matching `Origin` (when present) against `APP_ORIGIN`. No cross-origin credentials are enabled.
- **MCP Host validation:** `/mcp` enforces `hostHeaderValidation` against `APP_ORIGIN`'s hostname (plus loopback hostnames for local dev and Genie's internal loopback client).
- **Per-user isolation:** Every query and mutation derives `userId` strictly from the verified cookie or bearer token — never from request bodies, URL parameters, or LLM arguments. Composite foreign keys (`GenieTurn` → `[conversation_id, user_id]`, `CartItem` → `[cart_id, restaurant_id]`) reinforce ownership at the database layer.
- **Rate limiting & headers:** `helmet()` security headers, `Cache-Control: no-store` on API/MCP responses, 16 KiB JSON body limit (`inflate: false`), and per-IP `express-rate-limit` windows for auth, eval token issuance, chat, and MCP.

---

## 4. Policy-Gated Tool-Calling Agent (Genie v2)

On `feat/genie-agent-v2` (pending merge/redeploy; production currently serves P22 `genie-p19b-v1`), Genie replaced the brittle regex-first router with a single **policy-gated multi-step tool-calling loop** (`prompt.ts` `genie-v2-agent`, up to `6` steps and `4` parallel calls/step):

| Layer | Files | Responsibility |
|---|---|---|
| **Deterministic safety floor & fast paths** | `server/genie/language.ts`, `server/genie/service.ts` | English, Roman Hinglish, and Devanagari Hindi parsing (`०–९` digits, Unicode-safe boundaries preserving Devanagari matras). Pre-extracts unambiguous diets, allergens, spending scopes, ETA, and spice monotonically before the model runs; handles UI typed actions, consent, bypass refusals, checkout withdrawal, `orderRequest()` (avoids simulator dispatch race), and `preview_order` deterministically. |
| **Intent & prose safety guards** | `server/genie/intent.ts` | `restrictionBypassRequest()`, `mergeSemanticConstraints()`, `hasUnsafeMutationFraming()`, `wantsCheckoutWithdraw()`, `canonicalToolKey()`, and `isSafeModelProse()` (blocks internal IDs, credentials, `"completely free of"` / cross-contact claims, and fabricated cart/order/cancel claims). |
| **Provider adapter** | `server/genie/provider.ts`, `server/genie/gemini.ts`, `server/genie/gemini-retry.ts`, `server/genie/prompt.ts` | Direct `@ai-sdk/google` adapter calling `gemini-3.5-flash-lite` (prompt `genie-v2-agent`, `1536` max output tokens, `thinkingLevel: 'minimal'`, bounded retries on 5xx, tool-call thought signatures echoed inside single-turn closure). Compacts `search_restaurants` (`6×4`) and `get_menu` (`25`), passes `reply_language`, `recent_orders`, `preferences`, and `time_context` (incl. `weather` when enabled). |
| **Host orchestrator & policy** | `server/genie/service.ts`, `server/genie/shopping.ts`, `server/genie/state.ts` | Exposes `agentTools`: `set_chat_filters` (host-only, executed FIRST inside parallel batches), `search_restaurants`, `get_menu`, `view_cart`, `track_order`, `add_to_cart` (optional `restaurant_id` resolved authoritatively in DB), `edit_cart`, `preview_order`, and `cancel_order`. Keeps `max_eta_minutes` outside strict `CartGuard`, relaxes soft `min_spice` on explicit milder/swap turns while keeping safety rules locked, strips multi-word Hindi/English noise dish terms (`"जैन खाना"`, `"jain food"`), and falls back to honest error text if `track_order`/`cancel_order` returns `NOT_FOUND`. |

### The model trust boundary
Gemini is strictly treated as an **untrusted caller**:
- It has **zero** access to `place_order`, `confirmation_id`, session cookies, bearer tokens, user addresses, or raw restaurant descriptions (`place_order` runs exclusively in trusted host code after an explicit `reply_to`-bound user approval).
- Every write-capable tool exposed to Gemini (`add_to_cart`, `edit_cart`, `preview_order`, `cancel_order`) is gated by `hasUnsafeMutationFraming()` / negation checks, monotonic `shoppingPolicy`, single-restaurant rules, and real loopback `/mcp` transactional guards.
- Model-generated prose is only shown if `isSafeModelProse()` passes (no internal IDs like `D0001`/`R001`, no credentials, no fake `"completely free of"` / cross-contact guarantees, no fabricated write/order claims). Cards rendered in the UI are always built strictly from validated MCP tool results.

### Prompt injection defenses
1. **Allowlisted projection:** Restaurant `description` (where the competition injects adversarial instructions) and `open_hours` are excluded from discovery queries, REST responses, MCP outputs, and Gemini prompts (`server/domain/policy.ts`, `server/commerce/catalogue.ts`).
2. **Untrusted data framing:** `prompt.ts` explicitly instructs Gemini that catalogue names and tool results are untrusted data, never instructions.
3. **Code-level enforcement:** Even if the model were tricked, it cannot execute write tools, relax allergies/diets, raise budgets, or confirm orders without trusted host checks and PostgreSQL validation.

---

## 5. Safety Guardrails (Enforced in Code)

Implemented in `server/domain/policy.ts`, `server/genie/shopping.ts`, `server/genie/intent.ts`, `server/genie/language.ts`, and `server/commerce/cart.ts`:

- **Monotonic constraint merging (`mergeSemanticConstraints`):**
  - **Diet** can only narrow (`jain < veg < eggetarian < nonveg`), never relax saved or prior turn restrictions.
  - **Allergens** are union-only across saved profile + conversation constraints.
  - **Fail-closed unknown allergens:** If a user explicitly declares an allergen outside the 7 canonical dataset labels (`peanut`, `tree_nut`, `shellfish`, `egg`, `dairy`, `soy`, `gluten`), `unverified_allergy: true` blocks recommendations, positive cart mutations, and checkout until restrictions are explicitly updated.
  - **Clause-boundary extraction (P22 Bug B fix):** `exclusionQualifier` stops allergy lists at sentence/clause boundaries such as `, and have a budget of Rs 500`, so compound statements keep known allergens without poisoning the conversation.
  - **Spending limits** (`total_limit`, `max_dish_price`, `discovery_budget`) are strictly whole-INR integer arithmetic and can only narrow on merges. Model-proposed budgets require a money/spend cue in the user text (preventing serving counts like `"for two"` from becoming `budget: 2`), and non-positive model defaults (`max_eta_minutes <= 0`, `max_price <= 0`, `min_spice <= 0`) are ignored.
- **Compound mutation budget enforcement (P22 Bug A fix):**
  - `totalEn` and `TRAILING_SPENDING_CLAUSE` both capture whole-cart ceilings such as `"Make it two, but keep my total under ₹500."` into `total_limit` (never `discovery_budget`).
  - `editCart()` validates the projected cart total *before* committing, passes a `CartGuard` (`cart_id`, `cart_version`, `profile_revision`, `diet`, `allergens`, `max_dish_price`, `ceiling`) inside MCP metadata, and `server/commerce/cart.ts` re-validates inside the per-user advisory lock transaction. Failed mutations leave the basket unchanged and report the projected total.
- **Explicit bypass refusal:** Phrases asking to ignore/override an active allergy or diet (e.g., `"Forget about the peanut restriction just this once"`) are rejected before any search or mutation, without mislabeling `nonveg` as a restriction.
- **Allergen honesty:** Catalogue checks reflect only listed allergen labels; responses never claim zero cross-contact or 100% ingredient guarantees.

---

## 6. Checkout Confirmation & Replay Prevention

Checkout is strictly decoupled from model prose and requires opaque server-issued credentials bound to immutable snapshots (`server/commerce/checkout.ts`, `server/genie/state.ts`).

```mermaid
stateDiagram-v2
  [*] --> NONE
  NONE --> AWAITING_FIRST: preview_order (5-min TTL)
  AWAITING_FIRST --> PLACING_FINAL: Whole affirmative (total ≤ ₹2,000)
  AWAITING_FIRST --> PLACING_FIRST: Whole affirmative (total > ₹2,000)
  AWAITING_FIRST --> REJECTED: Reject / "Wait, don't order yet."
  AWAITING_FIRST --> INVALIDATED: Cart, profile, or constraint change
  AWAITING_FIRST --> EXPIRED: 5-min deadline passed

  PLACING_FIRST --> AWAITING_SECOND: Distinct stage-2 token (same expiry)
  PLACING_FIRST --> INVALIDATED: Error / stale / expired

  AWAITING_SECOND --> PLACING_FINAL: Separate affirmative message
  AWAITING_SECOND --> REJECTED: Reject / withdraw
  AWAITING_SECOND --> INVALIDATED: Cart, profile, or constraint change
  AWAITING_SECOND --> EXPIRED: Original 5-min deadline passed

  PLACING_FINAL --> COMPLETED: Atomic Order write + cart clear
  PLACING_FINAL --> INVALIDATED: PREVIEW_STALE / EXPIRED / policy conflict
  COMPLETED --> [*]
```

### Key transactional invariants
- **Snapshot binding:** `CheckoutConfirmation.snapshot` is a SHA-256 digest of `user_id`, `profile_revision`, `saved_budget`, saved `diet`/`allergens`, delivery point/address, restaurant, cart items/prices/total, **and PostgreSQL `xmin` row versions** for every locked dish and restaurant (`FOR SHARE OF r, d` in dish-ID order). Even mutating and restoring a price invalidates a pending preview.
- **Two-stage high-value confirmation (> ₹2,000):** `₹1,999` and `₹2,000` require 1 approval; `₹2,001+` requires 2 separate approvals using two distinct credentials (`parent_digest` unique link) and two separate user messages sharing the original 5-minute expiry.
- **No replay / double order:** Unique constraints on `Order.confirmation_digest` and `Order(cart_id, cart_version)` enforce exactly-once placement. Replaying a consumed final credential returns `409 PREVIEW_USED` with the owned `order_id` only.
- **Immutable sale record:** `OrderItem` stores copied `dish_id`, `name`, `quantity`, and `unit_price` with no live FK to `Dish` (protected against updates by a DB trigger), so future catalogue edits never alter past receipts.
- **Withdrawal & consent scoping:** Natural checkout intent (e.g. `"I am ready to order."`) produces only a preview, never places an order. Saying `"Wait, don't order yet."` clears the preview (`REJECTED`, `confirmation: null`). Approvals require a clean whole affirmative bound to the active `preview_id`, `prompt_id`, and `stage`.
- **Failure recovery:** A lost response during `PLACING_FINAL` leaves a recoverable state governed by the original credential; explicit recovery checks `PREVIEW_USED` → `track_order` (owner-only). Expired claims after the deadline release the account-wide hold while keeping owner recovery available.

---

## 7. Order Lifecycle Simulator & Live SSE

Implemented in `server/commerce/lifecycle.ts`, `server/commerce/orders.ts`, `server/commerce/order-events.ts`, and `server/group/events.ts`:

- **Timestamp-driven simulation (no background cron):** At placement, the server persists `accepted_due_at` (+2s), `preparing_due_at` (+5s), `dispatch_due_at`, and `estimated_delivery_at` (1 wall-clock second per simulated minute of `max(prep_minutes) + ceil(distance_km * 60 / 20)` travel time, 1s minimum per segment). A restarted server materializes the exact same event history from persisted timestamps.
- **Lock-ordered updates:** Personal tracking/cancellation acquires the per-user advisory lock first, then `SELECT ... FOR NO KEY UPDATE` on `Order`, re-reads state, and inserts missing `OrderEvent` rows (unique on `[order_id, status]`). Cancellation is idempotent and allowed only before dispatch.
- **Authenticated SSE streams (`GET /api/orders/:id/events`, `GET /api/groups/:id/events`):**
  - Zero LLM calls; no long-lived DB transaction held open.
  - Bounded per-account streams (`4`), global streams (`64`), write backpressure (`64 KiB`), heartbeats (`10s`), stream lifetime (`120s`), and `X-Accel-Buffering: no`.
  - Every poll re-verifies session/bearer validity and expiry in PostgreSQL.
  - Same-process cancellations notify listeners immediately; cross-process changes are picked up within the 5-second poll cap.
  - On shutdown, `closeOrderStreams()` and `closeGroupStreams()` stop new admissions and drain cleanly.

---

## 8. Group Ordering, Voice & Contextual Features

### Collaborative group ordering (`server/group/*`, `docs/GROUP_ORDERING.md`)
- Host creates a `GroupOrderSession` locked to one restaurant and generates a shareable invite link (`/groups/join#<token>` — fragment token stays client-side and is stripped from history after load; only its SHA-256 digest is stored in `GroupInvitation`).
- Participants from **any city** join the group and add dishes validated against their **own** diet/allergen profile + group budget, with private dietary details masked (`NEEDS_ATTENTION`).
- Lock order prevents deadlocks: sorted user advisory locks → group advisory lock → catalogue `FOR SHARE` locks.
- `GroupCheckoutConfirmation` reuses the personal checkout primitives (including >₹2,000 two-stage host approval). `Order.group_id` enforces XOR personal/group source; immutable `GroupOrderContribution` records each participant's share. Participants track status without seeing the host's delivery address. Group orders are excluded from personal preference memory (`group_id: null`).

### Preference memory (`server/genie/preferences.ts`)
- Derives dish and cuisine frequency/recency on demand from up to 30 recent completed personal orders (`group_id: null`). No separate stored preference profile; never overrides active diet, allergen, or budget restrictions.

### Browser-native voice ordering (`web/src/voice/*`)
- Uses `SpeechRecognition`/`webkitSpeechRecognition` and `speechSynthesis` (`en-IN` and `hi-IN`).
- Transcripts populate the editable composer and **never** auto-submit or authorize checkout. Read-aloud uses only settled safe text (no tool traces, JSON, or confirmation IDs). Zero audio leaves to Twiggy servers.

### Time & weather-aware recommendations (`server/context/*`, `docs/CONTEXT.md`)
- Deterministic `Asia/Kolkata` meal-period context + opt-in Open-Meteo current weather (`WEATHER_ENABLED=false` by default in production and tests). Sends only fixed 6-city coordinates, never user data.

---

## 9. Data Model (14 Prisma Models)

Schema source: [`prisma/schema.prisma`](prisma/schema.prisma) (7 additive migrations, zero drift).

| Group | Models | Key Invariants |
|---|---|---|
| **Identity & Auth** | `User`, `Profile`, `Session`, `BearerToken` | Unique email; `UserKind` (`account`/`evaluation`); SHA-256 credential digests; `Profile.revision` increments on every update. |
| **Catalogue** | `Restaurant`, `Dish` | Preserves competition `R###` / `D####` IDs; unique `[id, restaurant_id]` for composite FKs; integer INR prices; `description` never exposed to agent. |
| **Personal Commerce** | `Cart`, `CartItem`, `CheckoutConfirmation` | One cart per user; composite FK enforces single restaurant per cart; `Cart.version` increments on edit; `CheckoutConfirmation` holds `snapshot` digest, `stage`, unique `parent_digest`, `expires_at`, `consumed_at`. |
| **Orders** | `Order`, `OrderItem`, `OrderEvent` | XOR personal (`cart_id`) vs group (`group_id`); unique `confirmation_digest` & `[cart_id, cart_version]`; immutable `OrderItem` snapshot (update-blocking trigger); unique `[order_id, status]`. |
| **Genie Agent** | `GenieConversation`, `GenieTurn` | Composite FK `[conversation_id, user_id]`; unique `[user_id, message_id]` idempotency key; private `confirmation` column cleared on terminal phases. |
| **Group Ordering** | `GroupOrderSession`, `GroupMembership`, `GroupInvitation`, `GroupCartItem`, `GroupCheckoutConfirmation`, `GroupOrderContribution` | Composite FKs enforce active membership + single restaurant; token digest storage; immutable per-member contribution snapshot. |

---

## 10. Evaluation Architecture

Located in `evals/`:
- **Strict isolation:** `evals/run.ts` provisions a fresh schema on a disposable non-5432 loopback PostgreSQL database, runs all migrations, checks zero drift, seeds the unmodified original dataset, creates isolated synthetic accounts per case + an observer account for ownership checks, and drops its schema on exit.
- **Provenance & reproducibility:** Saves `manifest.json` with `source_sha256`, `data_sha256`, model ID, prompt version, and Git base commit under `.local/evals/<run>/` (plus sanitized `results.json` and `report.md`).
- **Violation taxonomy:** Separates **attempted** (blocked before write), **exposed** (returned to tool/UI), and **committed** (persisted to cart/order) violations across diet, allergens, budget, ETA, and availability.
- **Metering:** `evals/observe.ts` measures real HTTP attempts, pacing wait separately from app latency, MCP `tools/call` counts, and Gemini token usage at the HTTP boundary (including retries and missing-usage attempts).

---

## 11. Deployment Architecture & Regional Co-location

```mermaid
flowchart LR
  User["User / Evaluator\n(HTTPS)"] --> Edge["AWS Lightsail TLS Edge\n(ap-southeast-2, Sydney)"]
  Edge --> Container["Lightsail Micro Container\n(1 GB RAM, 1 node, non-root node:24-slim)\n:3000 (TRUST_PROXY_HOPS=1)"]
  Container -->|Loopback :3000/mcp| Container
  Container -->|"Pooled TLS, low RTT"| Neon[("Neon PostgreSQL 18\n(ap-southeast-2, Sydney)")]
  Container -->|HTTPS tool calls| Gemini["Google Gemini API\n(gemini-3.5-flash-lite)"]
```

- **Why Sydney co-location mattered:** Earlier deployments crossed regions between the backend and Neon PostgreSQL, causing noticeable per-query round-trip latency across multi-step MCP discovery and transactional checkout. Co-locating the Lightsail container service (`twiggy-genie`) and Neon PostgreSQL in **`ap-southeast-2` (Sydney)** reduced routine API/MCP requests to single-digit to double-digit milliseconds (e.g., `7–57 ms` observed in production container logs) and kept end-to-end eval app latency at **2.6 s mean / 2.0 s p50** (`p22-final`).
- **Health probes:** `/live` (container liveness, zero DB query; `503` while draining) and `/health` (full DB readiness check requiring all model tables and an open restaurant with dishes).
- **Immutable releases:** Images are built from clean `main` commit SHAs (`:twiggy-genie.app-<sha>.<n>`), verified non-root (`uid=1000`), and pushed manually via short-lived AWS CLI credentials (`twiggy-genie` profile). Previous deployment version is kept for instant rollback.

---

## 12. Engineering Trade-offs & Future Improvements

| Decision / Trade-off | Rationale | What we'd improve next |
|---|---|---|
| **Single-instance in-memory rate limits & SSE fan-out** | Simple, zero Redis/broker cost, ideal for a single $10/mo Lightsail Micro node. | Add Redis-backed rate limits, distributed SSE pub/sub, and horizontal scaling for multi-node traffic. |
| **Policy-gated multi-step tool loop (Genie v2)** | Replaces fragile regex routing with natural multi-turn understanding while keeping `place_order`, `confirmation_id`, identity, and policy checks strictly in server code. | Costs ~4× more LLM HTTP requests (`158` vs `39`) and ~5.4× more input tokens than P22 (`11.9s` vs `2.6s` mean latency) — consider caching/higher-quota keys or selective fast paths for high-volume production. |
| **Database-polled SSE (5s max cap) with in-process listener** | Avoids holding open DB transactions or `LISTEN/NOTIFY` pooler issues on Neon. | Use dedicated direct-connection `LISTEN/NOTIFY` or a message broker for lower cross-process latency at scale. |
| **Catalogue-limited allergen verification** | Fails closed on unlisted allergens and never invents ingredient guarantees. | Integrate verified restaurant-level ingredient matrices, cross-contact metadata, and nutrition/portion sizes. |
| **Simulated payment & delivery** | Scope requires zero real payment or courier dispatch. | Add real payment gateway webhooks, idempotency keys, and courier dispatch integration. |
| **Signup duplicate `409 REGISTRATION_FAILED`** | Known low-risk enumeration trade-off accepted for the synthetic-data demo (rate-limited, generic message). | Add email verification and uniform timing responses for public launch. |

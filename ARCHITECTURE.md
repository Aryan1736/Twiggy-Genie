# Twiggy Genie architecture

Phase P1-B implements the Express API, catalogue policies and PostgreSQL shown below. The following diagram describes the target architecture for later phases.

```mermaid
flowchart LR
  Client[Browser or eval client] --> API[Express API]
  API --> Auth[Session and bearer verification]
  API --> Menu[Profile-based menu policy]
  Auth --> Prisma[Prisma and pg]
  Menu --> Prisma
  Prisma --> DB[(PostgreSQL)]
  Seed[Validated original JSON seed] --> Prisma
```

## Backend foundation

Signup hashes the password with Argon2id and inserts the account, profile and session atomically. Login checks the stored Argon2id hash and creates a new session. The server returns a cookie with an opaque value. In production it uses the `__Host-` prefix, `Path=/`, Secure, HttpOnly and SameSite=Lax. Cookie writes require a custom header and check Origin when present. The API is same-origin and provides no cross-origin credential support. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) · [OWASP CSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)

Session cookies and evaluation tokens use 32 random bytes. Database lookup uses SHA-256 digests. Expired credentials are rejected. Logout removes the presented session. Session expiry defaults to seven days and evaluation token expiry to one day. Profile updates derive the owner from that credential and lock only the owner's profile while updating. Defaults are configurable for local and evaluation use.

The migration includes unique emails and digests, user foreign keys, city and dietary enums, whole-INR integer prices and budgets, timestamp fields with time zones, and catalogue value checks. The seed preserves source coordinates, IDs, availability and description text. Menu responses expose an allowlist of restaurant and dish properties. In-process rate limits apply per IP for one service instance. Request logs record a generated request ID, HTTP status and timing. Bodies, paths, credentials and database errors are excluded from request logs.

Coordinates provided explicitly carry the `provided` source. For city-only profiles or addresses without coordinates, `city_default` denotes a simulator point. No address geocoding occurs. City points are Bengaluru (12.9716, 77.5946), Mumbai (19.0760, 72.8777), Delhi (28.6139, 77.2090), Hyderabad (17.3850, 78.4867), Pune (18.5204, 73.8567) and Chennai (13.0827, 80.2707). Menu ETA adds the dish prep time to estimated travel time at 20 km/h, rounded up to whole travel minutes.

## Persistent database

Neon hosts PostgreSQL for project `muddy-forest-38710078` on its `production` database branch. The service stays a long-running Node.js Express process, with one Prisma client and one `pg` pool per process. The pool uses Neon's pooled endpoint from `DATABASE_URL`. Imports use the same application URL. Prisma CLI uses `DATABASE_URL_UNPOOLED` for migrate deploy and status so migration locking can use a direct session. Runtime TLS verifies the certificate and hostname for Neon-issued URLs, and the driver enables channel binding. [Neon secure connections](https://neon.com/docs/connect/connect-securely) · [Prisma PostgreSQL connections](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/postgresql)

The CLI's ignored `.neon` file pins the database target and the tracked `neon.ts` declares the Postgres-only service policy. The CLI refreshes the ignored `.env.local` on deploy. Process environment values take precedence. A measured Neon connection exceeded the original three-second connection limit. The pool now allows up to 15 seconds to connect or acquire a client, retains a five-second query timeout, and allows the seed transaction up to 15 seconds to start. Request readiness queries a migrated catalogue table. Graceful server shutdown stops accepting traffic, lets active requests finish and disconnects Prisma's pool.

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

## Data model

| Entity | Fields and decisions |
|---|---|
| Users, profiles and credentials | Separate real accounts and fresh eval users. Persist city, address, coordinates and their source, diet, allergens and optional budget. Bind sessions and token digests to user IDs. |
| Restaurants and dishes | Preserve R and D IDs. Foreign key dishes.restaurant_id. Index city and restaurant ID. Keep raw descriptions out of agent outputs. |
| Cart and lines | One active cart per user, version incremented on edits. Store dish ID and positive quantity. Start with one restaurant per cart. Ask before switching. |
| Preview | User ID, cart ID and version, amount, address and profile revision, expiry, approval step and consumed timestamp. Expire after five minutes as a project choice. |
| Orders and lines | Owner, unique preview reference, address, immutable items and price snapshots, ETA and timestamps. Check ownership on every read and write. |
| Order events | Persist PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED. Stop progression on cancellation. Resume after process restart. |

## Decisions to test

- POST /api/eval/token must create a fresh isolated user each time and return just a token. Accept the exact profile fields from the brief. A city-only profile needs a documented simulated city coordinate. Mark the ETA as estimated. Use actual saved coordinates for normal users.
- Implement the eight exact tool names over Streamable HTTP with input and output schemas and bearer auth. For quantity edits, specify set, increment and remove semantics explicitly, e.g. with an additional cart-edit tool. Keep basic add_to_cart working.
- Recompute totals from authoritative rows. A budget change requires explicit consent. For orders above ₹2,000 require a separate additional confirmation. After first approval return a pending challenge bound to the same snapshot. A single call must never complete that flow. External clients are responsible for collecting human consent. An ID alone proves a preview exists. Genie additionally checks the latest user turn and its pending approval state in code.
- Reject invalid, stale, mismatched, expired or consumed previews. In a database transaction lock the cart and preview, recheck constraints and open status, consume the preview and create exactly one order. Test concurrent submissions.
- Document the simulator speed, rounding, opening-state snapshot and cancellation policy. A simple ETA for one restaurant uses the maximum preparation time of the cart items plus travel time.

## Governance and implementation boundaries
See docs/DECISIONS.md for decision status and docs/CONTRACTS.md for proposed wire shapes. Domain service is the authority for policy and transactional writes; transport and UI cannot bypass it. Persist sessions, cart constraints, preview state and order events; avoid relying on in-memory state across restarts. Treat profile edits as explicit authenticated operations, not instructions in chat or catalogue data. Use rate limits, request validation, CSRF protection for cookie writes, bounded tool loops and sanitized logs. No production credentials in client bundle. Actual schema, indexes, deployment topology and simulator timings must be updated after implementation.

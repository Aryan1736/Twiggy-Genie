# Decision register
Baseline from existing starter and conversation. Proposed choices are not proof of implementation. Aryan may approve/revise; record date, reason, impact and migration/test plan for any change.

| ID | Decision | Rationale / status |
|---|---|---|
| D01 | TypeScript, Node 24, Express, React/Vite, PostgreSQL/Prisma, Zod, Tailwind/shadcn | Proposed baseline; one service and same-origin production UI simplify deployment |
| D02 | Official TS MCP SDK, actual MCP client inside Genie, Vercel AI SDK, Gemini initially | Proposed; pin compatible versions after testing; provider/quota not verified |
| D03 | Neon for persistent PostgreSQL. Service hosting remains open | Owner-approved in P1-M. P1-R verified the existing project's `production` database branch. |
| D04 | Opaque random MCP bearer tokens stored as digests; password hashing via maintained library; server sessions and secure cookies | Existing design; session persistence, expiry, CSRF and rate limits required |
| D05 | Preserve catalogue IDs, duplicate names and spice 0–5; seed JSON idempotently | Existing data findings; verify 120/3000; dataset ignored by Git |
| D06 | Snapshot is_open; Haversine distance, 20 km/h, ceil travel minutes, max cart prep | Existing policy; simulated ETA, documented city coordinates for eval users; real address coordinates strategy pending |
| D07 | One active cart per user, one restaurant; ask before switching; positive integer quantities | Existing architecture; no silent replacement |
| D08 | Preview binds user/cart version/profile revision/address/total, five-minute TTL, one use; atomic placement | Existing design; transaction and concurrent replay tests required |
| D09 | Above ₹2,000 requires two separate approval steps; budget increase explicit; edits invalidate preview | Existing design; external MCP clients collect consent; Genie checks actual user turns; ID alone does not prove human consent |
| D10 | Saved restrictions cannot be relaxed by a food request; additional constraints persist across turns; unknown allergens fail closed | Existing policy plus proposed session persistence; no cross-contact guarantees |
| D11 | Allowlisted structured catalogue outputs, omit raw descriptions; no prompt-only security | Existing policy; validate every write |
| D12 | Persist order events and resume simulator on restart; SSE updates | Existing design; proposed cancellation before OUT_FOR_DELIVERY only, timings pending |
| D13 | No payments, microservices, RAG, multi-agent orchestration | Scope control |
| D14 | All 40 original evals plus independent regression tests; honest failure reporting | Existing CASES guidance |
| D15 | Codex backend, Antigravity web, human reviews and commits | Existing workflow; separate worktrees recommended |
| D16 | INR integer amounts, no invented delivery fees or taxes | Proposed; total equals sum of authoritative price × quantity; document simulation |
| D17 | P1-B local credential defaults | Argon2id for passwords, 32-byte opaque tokens with SHA-256 digests, seven-day sessions and one-day eval tokens. Same-origin cookie writes require a custom header and validate Origin when present. TTLs, eval quota and trusted proxy hops are configuration defaults subject to owner review before deployment. |
| D18 | P1-B location and import behavior | City points support estimates when coordinates are unavailable. City or address changes clear stale supplied coordinates unless replaced. Seed inserts by stable ID, verifies the entire catalogue and rolls back on existing drift. See ARCHITECTURE.md and CONTRACTS.md. |
| D19 | Canonical ignored `.env.local`, pooled `DATABASE_URL`, direct `DATABASE_URL_UNPOOLED`, isolated `TEST_DATABASE_URL` | Owner-approved in P1-M. Retain Prisma 7, its PostgreSQL adapter and `pg`. Platform variables take precedence. Build generates the client before packaging runtime dependencies. |
| D20 | P1 release limitations | Owner accepts HTTP 409 on duplicate registration temporarily. Revisit account enumeration before public deployment. Verify public HTTPS and reverse-proxy behavior during deployment. P1 requires no LLM API key. |
| D21 | P2-A shopping budget and authoritative amounts | Saved budget is the default. An explicit cart override lasts until it is replaced, cleared, or the cart empties. Discovery can take its own override and a separate per-dish price limit. Cart total uses current catalogue prices and persisted quantities in whole INR. The above-₹2,000 checkout rule remains D09. |
| D22 | P2-A serialized mutations and one-restaurant integrity | Profile and cart writes take the same transaction-scoped per-user PostgreSQL advisory lock before reading. Composite foreign keys enforce cart and dish restaurant agreement. One line per dish, quantity 1–99, and a version increment for each meaningful mutation. |
| D23 | P2-A bounded discovery and cart remediation | Open saved-city catalogue, stable rating/ETA/ID ranking, allowlisted outputs. Report stale cart conflicts and permit reducing or removing affected items. Increases and budget changes must pass current full-cart policy. |
| D24 | P2-B confirmation stages and replay | Five minutes from original preview. Persist only digests of the opaque IDs and the bound snapshot. Above ₹2,000, consume step 1 and issue a distinct step 2 with the same deadline. Final replay returns `PREVIEW_USED`. Serialize by owner and uniquely constrain the cart revision and final credential. |
| D25 | P2-B deterministic simulation and cancellation | Persist the schedule at placement. Accept after two wall-clock seconds and enter preparation after five. Each simulated prep or travel minute takes one wall-clock second with a minimum of one second for each segment. Tracking and cancellation materialize due events. Cancellation is idempotent and allowed before dispatch. |
| D26 | P2-B delivered order data | Snapshot order lines, user delivery details and relevant profile fields. Require a saved account address and label the simulated fallback for evaluation users. Successful placement consumes approval and empties the cart atomically. Cancelled items stay out of the cart. |
| D27 | P2-R versioned catalogue snapshots | Hold shared catalogue row locks through preview or placement and bind PostgreSQL row versions to the short-lived fingerprint. The fingerprint format change requires a fresh preview for outstanding pre-review credentials. |
| D28 | P2-R checkout recovery | A replay of an owned consumed final credential preserves the 409 `PREVIEW_USED` contract and may disclose the owned order ID as safe error details. Losing the second challenge requires a fresh preview and two new approvals. |

Open decisions before relevant implementation: service hosting and model ID, deployment-specific session and bearer lifetimes, signup disclosure policy for public deployment, address geocoding and exact MCP tool schemas. Freeze contracts with human approval before integration.

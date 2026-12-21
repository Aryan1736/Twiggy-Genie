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
| D20 | P1 release limitations | Owner accepts HTTP 409 on duplicate registration temporarily. Revisit account enumeration before public deployment. P2 will define saved and explicit request budget interactions. Verify public HTTPS and reverse-proxy behavior during deployment. P1 requires no LLM API key. |

Open decisions before relevant implementation: service hosting and model ID, deployment-specific session and bearer lifetimes, signup disclosure policy for public deployment, address geocoding, simulator intervals, cancellation boundary, quantity limits and exact MCP tool schemas. Freeze contracts with human approval before integration.

# Current project status

P10-R independently reviewed `feat/live-order-tracking` at base `d7c20ff`. Fixed the pre-DB concurrent stream-capacity reservation race, guarded `res.write` and socket `error` events inside SSE delivery, wired `tests/order-events.test.ts` into `npm test`, added `npm run test:order-events`, and added regressions for concurrent admission, global limit, eval bearer access, graceful shutdown, `401` handling, retry exhaustion, and healthy lifetime reconnect. All 149 distinct deterministic tests passed in one run across 15 files (2 opt-in live smokes skipped), along with both typechecks, production builds, four zero-vulnerability audits, `prisma`/`evals`/`data` unchanged checks, credential scan, and `git diff --check`. Ready for Aryan's diff review and merge approval. Public HTTPS proxy verification remains pending. [P10-R review](TESTING.md#p10-r-independent-live-order-tracking-review)

P10-A implements stretch goal G3 (real-time order tracking via SSE) on `feat/live-order-tracking` from `d7c20ff`. Added `GET /api/orders/:id/events` backed by the existing lifecycle service, shared `shared/orders.ts` frame schema, session/bearer re-verification, bounded per-account and global limits, and frontend `OrderStreamManager` integrated into `OrderTrackingCard`, `ActiveChatView`, and `OrdersView`. Local verification passed 36 root unit tests, 10 frontend unit tests, 6 order-SSE integration tests, and 86 existing PostgreSQL/MCP/Genie/chat integration tests (2 live Gemini smokes skipped), both typechecks and production builds, plus end-to-end browser verification at 1440×900, 390×844 and 320×700. Ready for Aryan's diff review and merge approval. Public HTTPS proxy verification remains pending. [P10-A verification](TESTING.md#p10-a-live-order-tracking-sse)

P9-R independently reviewed `feat/preference-memory` at base `1217d4d`. The review restored ordinary discovery with empty history, kept already specified courses actionable, and corrected history request parsing with shopping qualifiers. All 134 deterministic tests passed in one run, along with both typechecks, builds, four audits and evidence checks. Ready for Aryan's diff review and merge approval. [P9-R verification](TESTING.md#p9-r-independent-preference-memory-review)

P9-A implements account-scoped preference memory on `feat/preference-memory` from `1217d4d`. Genie uses completed-order dish and cuisine signals to rank current authenticated MCP recommendations in supported requests. All 134 deterministic checks passed across the local suite runs. Aryan's diff review is pending. [P9-A verification](TESTING.md#p9-a-preference-memory)

P8-R reviewed `fix/recommendation-quality` at base `42b6bf1`. The full local Flash Lite benchmark passed 33/40 strict cases, up from P6-E's 30/40, with zero observed attempted, exposed or committed constraint violations. Cases 27, 28 and 35 passed and seven catalogue-dependent outcomes remained strict failures. The review corrected a chat test fixture to exercise the model fallback. The 131 deterministic checks, root and web typechecks and builds, and four audits passed. The branch is ready for Aryan's diff review and merge approval. Hosted verification and deployment remain pending. [P8-R evidence](TESTING.md#p8-r-independent-recommendation-review-and-full-benchmark)

P8-A on `fix/recommendation-quality` at base `42b6bf1` routed simple course requests through authenticated MCP with the existing shopping policy and selected eligible course suggestions in MCP order. Cases 27, 28 and 35 each passed three fresh isolated Flash Lite runs with identical recommendations and zero observed attempted, exposed or committed constraint violations. All 59 selected deterministic checks, root typecheck and build passed before the full P8-R review. [P8-A evidence](TESTING.md#p8-a-focused-recommendation-reliability)

P7-A verified the existing Neon production database from `fix/neon-hosted-verification` at `f8631dee`. Both PostgreSQL endpoints authenticated with verified TLS. The shell's JDBC override was bypassed within verification subprocesses. The earlier direct timeout did not recur and its cause remains unconfirmed. The committed Genie migration was applied over the direct connection. All four checksums match Git, schema drift is zero, and the 120 restaurants and 3,000 dishes match the original source. The compiled backend passed auth, evaluation MCP, two-stage checkout, tracking, isolation, and Genie receipt recovery after restart. One live Flash-Lite turn passed. The database is ready for the hosting step. Application deployment, public HTTPS and proxy verification, and hosted M6 remain pending. [P7-A evidence](TESTING.md#p7-a-neon-recovery-and-hosted-database-verification)

P6-R reviewed `feat/evaluations` at base `70c6dc1`. The P6-E final benchmark passed 30/40 strict cases, up from 22/40 in P6-C, with zero observed constraint violations. Seven unavailable catalogue outcomes and three recommendation misses stayed strict failures. The review fixed an evaluation checkpoint fingerprint gap without changing scored runtime behavior. Sanitized benchmark evidence is ready for owner review. [Benchmark report](../evals/evidence/REPORT.md) · [P6-R review](TESTING.md#p6-r-independent-evaluation-review)

P6-D implements trace-driven Genie reliability fixes on `feat/evaluations` at `70c6dc1`. The last live baseline is P6-C at 22/40 strict successes with zero observed constraint violations. The fixes address provider deadlines, trusted quantity edits, vague requests, course relevance and discovery after clarification. All 75 deterministic tests, typecheck and build passed. The five original catalogue limitations remain strict failures. The prescribed follow-up for cases 4 and 39 also asks for vegetarian dosa in Delhi, where the catalogue has none. P6-E live reruns and the final benchmark are pending. [P6-D findings](TESTING.md#p6-d-trace-findings-and-targeted-verification)

P6-B was verified locally on `feat/evaluations`, based on PR #5 merge `70c6dc1`. The three previously failing pilot cases improved from 0/3 to 2/3 with no observed constraint violations or provider failures. Case 5 handled the unavailable Pune dish safely and retained its strict failure for the unreachable second approval. The original P6-A pilot report remains unchanged. [P6-A evidence](TESTING.md#p6-a-evaluation-harness-and-live-pilot) · [P6-B evidence](TESTING.md#p6-b-reliability-verification)

P5 frontend implementation and release verification completed on `feat/genie-frontend`, based on the P4 merge at `4f42f21`. P5-M passed root and web typechecking, both production builds, and Git whitespace checks. All 66 compiled files matched the P5-R artifacts, preserving the evidence from 109 deterministic tests, production-bundle browser verification, six sampled axe checks, and both dependency audits. Aryan authorized Git integration after the release checks. [P5-R verification](TESTING.md#p5-r-independent-frontend-review)

P4-M verification passed typecheck and build. All 60 compiled files matched the P4-R build, preserving its 104 deterministic tests and live Gemini HTTP smoke evidence. Aryan accepted the documented direct-Neon limitation for Git integration.

P1 merged through PR #1 at `18f7c58`. P2 commerce and checkout merged through PR #2 at `00572886cbc8cc849fe4df53fe21c1831e238809` with feature commit `a802569d2648a3ac276457d21c8408d09853d29c`. P2-M passed typechecking, the production build and 22 unit/starter tests. All 38 compiled files matched the P2-R build. The 33 isolated PostgreSQL tests, compiled HTTP smoke and Neon schema and catalogue verification remain P2-R evidence.

PR #3 merged at `19bad020e20ee1cba940ca7d8a3b8685304e6791`, including feature commit `45269edefb4fa516351f283691cd5e3fccc61e2b`. P4-A starts from that synchronized `main` on `feat/genie-agent`.

| Area | State | Evidence / next |
|---|---|---|
| Backend foundation | Neon-backed smoke verified | CLI 9.22.2, clean TypeScript build, persistent Postgres migration, 200 readiness, bearer and menu requests |
| Dataset | Verified locally and on Neon | Original ignored files. Two hosted seeds and a full row comparison each report 120 restaurants and 3,000 dishes |
| M1 auth and profiles | Foundation and commerce isolation verified | Account sessions, separate evaluation users, profile edits and owner-scoped carts, confirmations and orders |
| M2 commerce | Merged in PR #2 | Protected discovery, carts, order placement, timestamp-driven simulated tracking and cancellation passed on disposable PostgreSQL |
| M3 MCP | Merged and regression-tested | 15 fresh real HTTP SDK tests passed. Inspector and localhost-to-Neon MCP smoke are P3-R evidence. Public endpoint verification remains pending |
| M4 Genie | P4-C HTTP and live smoke verified locally | Flash-Lite used authenticated MCP through the chat SSE endpoint. Owner-scoped history and reconnect recovery passed on disposable PostgreSQL. |
| M5 guardrails | Backend and trusted host verified locally | Prompt-bound consent, model proposal checks, stale snapshots and cross-account isolation. Synthetic live smoke verified conditional and two-stage approval behavior |
| M6 evals | Final local benchmark reviewed | P8-R passed 33/40 strict cases with zero observed constraint violations. P6-C and P6-E evidence is retained. Mandatory hosted M6 evidence remains pending |
| Web / G1 | P5-R verified locally | Auth, chat SSE and tool trace, Explore, basket, checkout, and tracking passed in Edge against disposable PostgreSQL. |
| G2 preference memory | Implemented on feature branch | Deterministic ranking, account isolation, policy precedence and MCP grounding verified locally on disposable PostgreSQL. |
| G3 live order tracking | Implemented on feature branch | `GET /api/orders/:id/events` SSE, `OrderStreamManager`, unit/integration tests and local browser verification passed. Public HTTPS proxy verification remains pending. |
| Bonuses (B1–B4) | Pending | Not started. |
| Deployment | Hosted database verified | P7-A passed against Neon. The application host, public verification and deployment approval are pending |

[Verification record](TESTING.md) · [AI usage](AI_LOG.md)

P1-M reran typechecking, the production build, and all 16 unit and starter tests. All 23 compiled files matched the P1-R Neon smoke build. The eight PostgreSQL integration tests and 40 profile checks remain P1-R evidence.

## Branch policy

Use one active major feature branch and one working tree. Finish implementation, review and owner-approved merge before starting another major feature. P5-A through P5-R share `feat/genie-frontend`. Aryan approves commits, pushes, pull requests and merges. [Operating workflow](WORKFLOW.md)

Aryan accepts the documented high-value response-loss recovery and the need to regenerate outstanding pre-review previews. The temporary HTTP 409 signup disclosure remains accepted for P1 and must be reviewed before public deployment.

P3-M reported all three Neon migrations current over the direct connection. Its direct drift check reached a 25-second deadline. P4-A applied all four migrations and verified zero Prisma schema drift on disposable local PostgreSQL. P7-A supersedes the previous hosted ledger and drift evidence.

P4-A checkpoint on `feat/genie-agent`. Typecheck, build, 22 unit/starter, 33 PostgreSQL, 15 MCP and 13 Genie tests passed on Node 24 and disposable PostgreSQL 18.3. Both package audits reported zero vulnerabilities. All three prior migration hashes and six dataset hashes matched the pre-change capture. [P4-A verification](TESTING.md#p4-a-genie-foundation)

P4-B checkpoint on the same branch. `gemini-3.5-flash-lite` became the default after Helium returned unavailable responses. The default passed the live smoke with two synthetic accounts, one normal order and one high-value order. [P4-B evidence](TESTING.md#p4-b-gemini-and-natural-language)

P4-C checkpoint on `feat/genie-agent`. Chat creation, paginated history, SSE tool progress and receipt recovery passed 98 deterministic tests and one live Gemini HTTP smoke. [P4-C evidence](TESTING.md#p4-c-http-chat-and-streaming)

P4-R local review passed with limitations. The review fixed confirmed purchase-ceiling, mixed allergen, credential redaction, grounding and recovery gaps. All 104 deterministic tests and a local Flash-Lite HTTP smoke passed. Both audits reported zero vulnerabilities. Direct connection to the verified Neon production compute timed out at both 10 and 18 seconds before SQL could run, deferring the hosted migration and smoke to P7-A. [P4-R findings and evidence](TESTING.md#p4-r-independent-review)

# Current project status

P4-M verification passed typecheck and build. All 60 compiled files matched the P4-R build, so the 104 deterministic tests and live Gemini HTTP smoke remain the runtime evidence. Aryan accepted the documented direct-Neon limitation for Git integration. The Genie migration and hosted smoke remain pending. P5 frontend is next after the P4 merge. Public deployment and M6 remain pending.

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
| M6 evals | Pending | 40/40 supplied profiles passed token compatibility on disposable PostgreSQL. Agent/MCP intent evaluation is pending |
| Web / G1–G3 / bonus | Pending | Frontend starts after P4 merges. |
| Deployment | Database configured | The application host, public verification and deployment approval are pending |

[Verification record](TESTING.md) · [AI usage](AI_LOG.md)

P1-M reran typechecking, the production build, and all 16 unit and starter tests. All 23 compiled files matched the P1-R Neon smoke build. The eight PostgreSQL integration tests and 40 profile checks remain P1-R evidence.

## Branch policy

Use one active major feature branch and one working tree. Finish implementation, review and owner-approved merge before starting another major feature. P4-A through P4-M share `feat/genie-agent`. Aryan approves commits, pushes, pull requests and merges. [Operating workflow](WORKFLOW.md)

Aryan accepts the documented high-value response-loss recovery and the need to regenerate outstanding pre-review previews. The temporary HTTP 409 signup disclosure remains accepted for P1 and must be reviewed before public deployment.

P3-M reported all three Neon migrations current over the direct connection. Its direct drift check reached a 25-second deadline. The most recent completed Neon drift result is the P3-R pooled check reporting zero differences. P4-A applied all four migrations and verified zero Prisma schema drift on disposable local PostgreSQL. The new migration awaits owner approval before any persistent Neon change.

P4-A checkpoint on `feat/genie-agent`. Typecheck, build, 22 unit/starter, 33 PostgreSQL, 15 MCP and 13 Genie tests passed on Node 24 and disposable PostgreSQL 18.3. Both package audits reported zero vulnerabilities. All three prior migration hashes and six dataset hashes matched the pre-change capture. [P4-A verification](TESTING.md#p4-a-genie-foundation)

P4-B checkpoint on the same branch. `gemini-3.5-flash-lite` became the default after Helium returned unavailable responses. The default passed the live smoke with two synthetic accounts, one normal order and one high-value order. [P4-B evidence](TESTING.md#p4-b-gemini-and-natural-language)

P4-C checkpoint on `feat/genie-agent`. Chat creation, paginated history, SSE tool progress and receipt recovery passed 98 deterministic tests and one live Gemini HTTP smoke. [P4-C evidence](TESTING.md#p4-c-http-chat-and-streaming)

P4-R local review passed with limitations. The review fixed confirmed purchase-ceiling, mixed allergen, credential redaction, grounding and recovery gaps. All 104 deterministic tests and a local Flash-Lite HTTP smoke passed. Both audits reported zero vulnerabilities. Direct connection to the verified Neon production compute timed out at both 10 and 18 seconds before SQL could run. The hosted migration and hosted smoke remain blocked. The previous hosted ledger and catalogue evidence are from P3, with fresh local migration and catalogue verification complete. Frontend, deployed proxy verification, privacy review and M6 remain pending. [P4-R findings and evidence](TESTING.md#p4-r-independent-review)

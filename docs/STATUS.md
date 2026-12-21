# Current project status

P1 merged through PR #1 at `18f7c58`. P2 commerce and checkout merged through PR #2 at `00572886cbc8cc849fe4df53fe21c1831e238809` with feature commit `a802569d2648a3ac276457d21c8408d09853d29c`. P2-M passed typechecking, the production build and 22 unit/starter tests. All 38 compiled files matched the P2-R build. The 33 isolated PostgreSQL tests, compiled HTTP smoke and Neon schema and catalogue verification remain P2-R evidence.

| Area | State | Evidence / next |
|---|---|---|
| Backend foundation | Neon-backed smoke verified | CLI 9.22.2, clean TypeScript build, persistent Postgres migration, 200 readiness, bearer and menu requests |
| Dataset | Verified locally and on Neon | Original ignored files. Two hosted seeds and a full row comparison each report 120 restaurants and 3,000 dishes |
| M1 auth and profiles | Foundation and commerce isolation verified | Account sessions, separate evaluation users, profile edits and owner-scoped carts, confirmations and orders |
| M2 commerce | Merged in PR #2 | Protected discovery, carts, order placement, timestamp-driven simulated tracking and cancellation passed on disposable PostgreSQL |
| M3 MCP | P3-R passed with deployment limitations | 15 real HTTP SDK tests and Inspector CLI passed. Compiled localhost MCP authenticated against Neon with all nine tools discoverable. Public endpoint verification remains pending |
| M4 Genie | Pending | P4 |
| M5 guardrails | Backend verified | Search, cart and checkout enforce saved restrictions. Checkout binds server-calculated totals to expiring confirmations and requires a separate challenge above ₹2,000. Genie consent handling belongs to P4 |
| M6 evals | Pending | 40/40 supplied profiles passed token compatibility on disposable PostgreSQL. Agent/MCP intent evaluation is pending |
| Web / G1–G3 / bonus | Pending | Antigravity is inactive. Frontend work remains in P1-W, P4 and P5. |
| Deployment | Database configured | The application host, public verification and deployment approval are pending |

[Verification record](TESTING.md) · [AI usage](AI_LOG.md)

P1-M reran typechecking, the production build, and all 16 unit and starter tests. All 23 compiled files matched the P1-R Neon smoke build. The eight PostgreSQL integration tests and 40 profile checks remain P1-R evidence.

## Branch policy

Keep `main` stable, reviewed and tested. Agents never implement features directly on `main`. Use a dedicated `feat/` branch for every major feature. Bug fixes may use `fix/` and maintenance or deployment tasks may use `chore/`. Start new feature branches from synchronized `main` and resume existing branches with safe synchronization. Parallel agents must use separate branches and preferably separate worktrees. Aryan approves commits, pushes, pull request creation and merges. Include the active branch, Git status and changed files in each handoff. [Operating workflow](WORKFLOW.md)

Aryan accepts the documented high-value response-loss recovery and the need to regenerate outstanding pre-review previews. The temporary HTTP 409 signup disclosure remains accepted for P1 and must be reviewed before public deployment.

P3 implementation and review are complete. Aryan authorized P3-M integration, pending successful merge. Fresh typecheck, build and 22 unit/starter tests passed. All 43 compiled files match the P3-R build. The 33 PostgreSQL and 15 MCP tests, Inspector CLI and localhost-to-Neon MCP smoke remain P3-R evidence. A direct Neon status check reported all three migrations current. The direct drift check timed out after 25 seconds. P3-R found zero drift through the pooled connection and verified all three applied checksums.

Next is P4 Genie on `feat/genie-agent`. Use a real authenticated MCP client and a reviewed server-only issuer for short-lived bearers bound to the existing account. Keep bearers and confirmation credentials outside the model, conversation and visible traces. Use trusted approval state bound to the user, conversation, preview and cart revision. Collect separate explicit messages for high-value approvals and preserve replay and response-loss behavior. Coordinate parallel frontend work on separate branches and worktrees. Public deployment and M6 evaluation remain pending.

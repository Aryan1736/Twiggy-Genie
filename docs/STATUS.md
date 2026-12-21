# Current project status

P1 merged into `main` through PR #1 at `18f7c5870b17a41f6647813cd8c6f38258c37492`. P2-A implements search, menu filters, shopping budgets and cart mutations on `feat/commerce-engine`. It passed 19 unit/starter and 16 disposable PostgreSQL integration tests. The additive cart migration and compiled loopback HTTP smoke passed against the existing Neon `production` database. Owner review and Git integration are pending.

P2-B on the same branch implements checkout preview, expiring staged confirmation, atomic placement, immutable order items and simulated tracking and cancellation. Its checks passed 22 unit/starter tests and 28 disposable PostgreSQL integration tests. The additive checkout migration is current on Neon with no Prisma schema drift. The compiled synthetic checkout flows were verified on disposable PostgreSQL and Neon.

P2-A, P2-B and P2-R are complete on `feat/commerce-engine`, based on `18f7c58`. Aryan approved integration subject to final checks and successful merge. P2-M passed typechecking, the production build and 22 unit/starter tests. All 38 compiled files matched the verified P2-R build. The 33 isolated PostgreSQL tests, compiled HTTP smoke and Neon schema and catalogue verification remain P2-R evidence.

| Area | State | Evidence / next |
|---|---|---|
| Backend foundation | Neon-backed smoke verified | CLI 9.22.2, clean TypeScript build, persistent Postgres migration, 200 readiness, bearer and menu requests |
| Dataset | Verified locally and on Neon | Original ignored files. Two hosted seeds and a full row comparison each report 120 restaurants and 3,000 dishes |
| M1 auth and profiles | Foundation and commerce isolation verified | Account sessions, separate evaluation users, profile edits and owner-scoped carts, confirmations and orders |
| M2 commerce | P2-R reviewed | Protected discovery, carts, order placement, timestamp-driven simulated tracking and cancellation passed on disposable PostgreSQL. Git integration remains pending |
| M3 MCP | Pending | Exact evaluation token HTTP endpoint verified. MCP transport and tools belong to P3 |
| M4 Genie | Pending | P4 |
| M5 guardrails | Backend verified | Search, cart and checkout enforce saved restrictions. Checkout binds server-calculated totals to expiring confirmations and requires a separate challenge above ₹2,000. Genie consent handling belongs to P4 |
| M6 evals | Pending | 40/40 supplied profiles passed token compatibility on disposable PostgreSQL. Agent/MCP intent evaluation is pending |
| Web / G1–G3 / bonus | Pending | Antigravity is inactive. Frontend work remains in P1-W, P4 and P5. |
| Deployment | Database configured | The application host, public verification and deployment approval are pending |

[Verification record](TESTING.md) · [AI usage](AI_LOG.md)

P1-M reran typechecking, the production build, and all 16 unit and starter tests. All 23 compiled files matched the P1-R Neon smoke build. The eight PostgreSQL integration tests and 40 profile checks remain P1-R evidence.

## Branch policy

Keep `main` stable, reviewed and tested. Agents never implement features directly on `main`. Use a dedicated `feat/` branch for every major feature. Bug fixes may use `fix/` and maintenance or deployment tasks may use `chore/`. Start new feature branches from synchronized `main` and resume existing branches with safe synchronization. Parallel agents must use separate branches and preferably separate worktrees. Aryan approves commits, pushes, pull request creation and merges. Include the active branch, Git status and changed files in each handoff. [Operating workflow](WORKFLOW.md)

P2-M integration is approved and pending successful merge. The next task is P3, the remote MCP server on `feat/mcp-server`, after synchronization with merged `main`. Aryan accepts the documented high-value response-loss recovery and the need to regenerate outstanding pre-review previews. The temporary HTTP 409 signup disclosure remains accepted for P1 and must be reviewed before public deployment.

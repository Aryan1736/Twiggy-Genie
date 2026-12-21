# Current project status

P1 implementation and verification are complete on `feat/backend-foundation` as of 21 Dec 2026. Aryan approved integration subject to the final checks and successful pull request merge. The existing Neon Postgres service on `production` is configured, migrated and seeded. The compiled API passed a localhost smoke test against Neon. Public HTTPS and reverse-proxy behavior will be verified during deployment.

| Area | State | Evidence / next |
|---|---|---|
| Backend foundation | Neon-backed smoke verified | CLI 9.22.2, clean TypeScript build, persistent Postgres migration, 200 readiness, bearer and menu requests |
| Dataset | Verified locally and on Neon | Original ignored files. Two hosted seeds and a full row comparison each report 120 restaurants and 3,000 dishes |
| M1 auth and profiles | Foundation verified | Account signup/login/logout and profile editing on disposable PostgreSQL. Distinct bearer identities verified on Neon. Cart and order isolation belong to P2 |
| M2 commerce | Partial | Protected menu filters and ETA. Restaurant search, cart and orders are pending P2 |
| M3 MCP | Pending | Exact evaluation token HTTP endpoint verified. MCP transport and tools belong to P3 |
| M4 Genie | Pending | P4 |
| M5 guardrails | Partial | Menu uses city, snapshot availability, diet, allergens and budget. Checkout guardrails and approval belong to P2/P3 |
| M6 evals | Pending | 40/40 supplied profiles passed token compatibility on disposable PostgreSQL. Agent/MCP intent evaluation is pending |
| Web / G1–G3 / bonus | Pending | Antigravity is inactive. Frontend work remains in P1-W, P4 and P5. |
| Deployment | Database configured | The application host, public verification and deployment approval are pending |

[Verification record](TESTING.md) · [AI usage](AI_LOG.md)

P1-M reran typechecking, the production build, and all 16 unit and starter tests. All 23 compiled files matched the P1-R Neon smoke build. The eight PostgreSQL integration tests and 40 profile checks remain P1-R evidence.

## Branch policy

Keep `main` stable, reviewed and tested. Agents never implement features directly on `main`. Use a dedicated `feat/` branch for every major feature. Bug fixes may use `fix/` and maintenance or deployment tasks may use `chore/`. Start new feature branches from synchronized `main` and resume existing branches with safe synchronization. Parallel agents must use separate branches and preferably separate worktrees. Aryan approves commits, pushes, pull request creation and merges. Include the active branch, Git status and changed files in each handoff. [Operating workflow](WORKFLOW.md)

After P1 merges and local `main` is synchronized, start the P2 commerce engine on `feat/commerce-engine`. P2 will define how saved budgets and explicit request budgets interact. The temporary HTTP 409 signup disclosure remains accepted for P1 and must be reviewed before public deployment.

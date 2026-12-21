# Current project status
Baseline: uploaded repository snapshot ae27f9c74543660c075a3571934e84b2552ff4ca, 21 Dec 2026. Documentation pack does not implement features. GitHub live state not independently checked.

| Area | State | Evidence / next |
|---|---|---|
| Starter policy, audit, demo, tests | Present | server/domain/policy.ts, scripts/, tests/; prior 10 tests reported passing; rerun locally |
| Dataset | Local prerequisite | Ignored; absent from uploaded repo ZIP; restore original data/twiggy_genie_v1 |
| M1 auth/DB | Not started | P1-B |
| M2 commerce | Partial policy only | P2 |
| M3 MCP | Not started | P3 |
| M4 Genie | Not started | P4 |
| M5 guardrails | Partial helpers only | Wire into every write, concurrency tests |
| M6 evals | Not started | CASES analysis exists, no E2E scores |
| Web / G1–G3 / bonus | Not started | P1-W then P4/P5 |
| Deployment | Not verified | Provider choice pending |

Next: human reviews decisions/contracts, verifies local starter checks and Git status, then assigns P1-B and P1-W. Initial prompts in BUILD.md. Update this file after each reviewed task with date, evidence and next action. Never mark a feature live without remote verification.

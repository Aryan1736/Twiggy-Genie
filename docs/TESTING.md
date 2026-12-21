# Verification and eval plan
Use disposable test DB; never mutate production for destructive tests. Run starter npm test, audit:data, demo with local data. Add typecheck, integration tests, web build and E2E scripts as implemented. Record commands, environment, commit and results; current pack runs no application tests.

| Gate | Required checks |
|---|---|
| P1 | Seed twice 120/3000; duplicate names retained; spice 0; invalid signup/token inputs; fresh eval users; invalid/expired tokens; isolation; no secret logs |
| P2 | Filters intersect; ETA boundaries; all four diets; allergen aliases/unknowns; closed/outside city; authoritative prices; quantity edits; budget across turns; stale preview; profile/address changes; expired/replayed ID; concurrent checkout at most one order; >2000 two steps; simulator restart and cancellation |
| P3 | Real Inspector against remote /mcp; tools/list schemas; call all eight; invalid args; cross-user/session access; injected descriptions omitted; no bypass via direct API |
| P4 | Actual LLM → MCP; ambiguous request one question; make it two; swap; no yes/no order; yes after edit requires fresh preview; malicious user/data cannot bypass policy; stream reconnect and UI errors |
| P5 | All 40 unchanged with fresh users, plus CASES regressions; no hardcoded answers; record actual failures |
| P6 | Incognito signup/login, remote token/MCP, deployment restart, mobile/keyboard, secrets/history review, documented test login, quota and uptime |

## Evals
Run supplied intents through actual agent and MCP with deterministic harness user follow-ups where expected; record transcript and expected outcome, do not fabricate approval. Keep original expectations unchanged even when dataset inconsistent; separately report unreachable branches. Per case: ID, profile, model/version/settings, tool calls, elapsed ms, token usage, cost (unknown if unavailable), task success, attempted and committed constraint violations, failure reason. Count timeouts/errors as failures. Aggregate success = passed/attempted; violation rate = cases with violation/attempted (report attempted and committed separately); mean tool calls/latency across all attempted; cost total and mean with missing count. Record date, commit, seed version, prompt version, pricing basis. No scores until measured. Save sanitized reports and reproduce command in README.

## Failure log template
Case / commit / observed result / expected result / root cause / change / rerun evidence / remaining limitation. At least one genuine failure for walkthrough; do not invent one.

# Release and walkthrough checklist
- [ ] Public repo created after unlock, real commits across five days, no secrets in history.
- [ ] Live URL works incognito without developer machine; uptime through Jan 31 verified; DB/LLM quotas and hosting costs understood.
- [ ] README setup, env example, test login, eval token curl and real MCP client instructions, feature status, actual eval metrics, AI log link.
- [ ] ARCHITECTURE reflects actual code, diagram, data model, trade-offs; decisions and limitations current.
- [ ] All mandatory requirements tested remotely; exact tool names and endpoint; all 40 evals recorded; hidden-test regressions.
- [ ] Three-line description ≤600 chars: what it does, how built, what next; only verified claims. Links lock after submission.
- [ ] Human can explain every submitted component and truthfully attest.

Walkthrough rehearsal: trace request from UI to model to MCP to domain to DB; auth and isolation; confirmation ID vs actual consent; atomic transaction/replay; ask vs act; allergen and diet policy; prompt injection; ETA and simulator; genuine eval failure/fix; deployment and trade-offs. Demonstrate with real live app and Inspector. Do not memorize claims unsupported by code.

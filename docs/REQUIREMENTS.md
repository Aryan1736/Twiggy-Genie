# Competition requirements — source of truth
Source: user-provided India AI Open Round 2 brief and screenshots, 21 Dec 2026. Deadline 27 Dec 23:59 IST; solo; any stack/AI tools; public repository created after unlock (21 Dec 00:00 IST); live through 31 Jan 2027. UI says five days but dates span seven calendar days. Plan five build days and two buffer days. Final score = 50% project + 50% 20-minute AI walkthrough; ranked within level. Mandatory items count only when live. Core 100 + up to 30 bonus, capped at 100.

| ID | Requirement / acceptance evidence | Marks category |
|---|---|---|
| M1 | Signup/login, address, diet, allergens, default budget; two-user isolation of every cart/order | Auth 10 |
| M2 | Restaurant/menu filters cuisine, veg, price, rating, ETA = prep + distance travel; carts; closed restaurant rejection; simulated PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED | Commerce 15 |
| M3 | Remote Streamable HTTP /mcp, bearer per user, typed input/output, eight exact tools, valid unexpired preview ID required; real client evidence | MCP 20 |
| M4 | Natural-language agent using same MCP tools, multi-turn edits/swaps, one clarifying question for ambiguity, cart preview then explicit yes | Agent 20 |
| M5 | Code-enforced allergens/diet, additional confirmation above ₹2,000, ignore injected descriptions; budget traps tested | Guardrails 15 |
| M6 | ≥25 supplied intents end-to-end; task success, constraint violations, average tool calls, latency and cost; reproducible script and README results | Evals 10 |
| E1 | Live deployment, README, ARCHITECTURE, quality and tests | Engineering 10 |
| G1 | Streaming replies and readable tool trace | Good to have |
| G2 | Preference memory from past orders | Good to have |
| G3 | Live tracking via SSE or WebSocket | Good to have |
| B1–B4 | Voice in/out, Hinglish, shared-link group orders, time/weather suggestions | Bonus up to 30 combined |

Exact POST /api/eval/token JSON: {"diet":"veg"|"jain"|"eggetarian"|"nonveg","allergens":[...],"city":"...","budget":500}; creates fresh user and returns {"token":"..."} usable as MCP bearer. Exact tools: search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order, cancel_order. Hidden tests: 15 MCP ordering tasks including allergen, budget and injected-text traps. No additional mandatory tool schema was supplied.

Submission: public repo with real commits across five days, no secrets including history, incognito-accessible live URL, README setup/.env.example/test logins/feature status/AI usage log, ARCHITECTURE diagram/data model/trade-offs, exact endpoints/tool names, three-line description ≤600 characters. Links lock on submission. Walkthrough asks confirmation in code, ask-vs-act logic, genuine eval failure and fix. Do not attest to understanding until human review.

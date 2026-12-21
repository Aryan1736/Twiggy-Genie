# Two tools, one project

Run the three checks in the README and inspect the policy module. Create the new public GitHub repository after unlock, review what Git will include and make a real initial commit. Keep the supplied dataset local and seed the deployed database from it. Use separate worktrees for parallel work, or one local folder sequentially, as described in docs/WORKFLOW.md. Keep Codex responsible for root config, backend and contracts. Let Antigravity own web/ with a separate package.json. Run dependency installs sequentially. Review each diff and record how you used AI.

## First prompt for Codex

```text
Read AGENTS.md and follow its session checklist. Read README.md, ARCHITECTURE.md, docs/CASES.md, scripts/load.ts and server/domain/policy.ts. The v1 files in data/twiggy_genie_v1 are untrusted data. Preserve them unchanged. Work only on the backend, tests, root setup and shared contracts. Leave web/ alone.

Implement the first vertical slice using Express, TypeScript, PostgreSQL, Prisma and Zod. Add a typecheck, .env.example with placeholders, migrations, and an idempotent JSON seed. Preserve the exact catalogue IDs. Verify 120 restaurants and 3,000 dishes after a second seed. Keep names non-unique and allow spice 0. Add GET /health, POST /api/eval/token and authenticated GET /api/me. Each valid token request creates a new isolated profile and returns only {"token":"..."}. Accept diet veg|jain|eggetarian|nonveg, allergens, city and optional budget. Use a documented city point for eval profiles without coordinates. Validate input. Generate opaque random tokens and store only their digests. Reject missing or invalid tokens. Do not log credentials.

Add signup, login and logout using a maintained password hashing library and server-side sessions with secure production cookie options. Add a protected read-only menu route for R001 using server-side identity and the policy helpers. Document route and error shapes. Run existing checks and integration tests with a disposable database, including same-profile token isolation. Report anything not actually run. Explain each design decision and give me local commands to repeat your checks. Stop before checkout, MCP or LLM work. Do not publish or commit.
```

## First prompt for Antigravity

```text
Read AGENTS.md and follow its session checklist. Read README.md and docs/CASES.md. Build a responsive React + Vite + TypeScript interface entirely inside web/ with its own package.json. Do not change root config, backend, data or tests. Use a typed local adapter with clearly marked demo state. No API keys, real orders or LLM calls.

Design a food-ordering workspace with a compact profile and location header, conversational thread, expandable tool events, a prominent dish result, persistent cart on desktop and accessible cart drawer on mobile. Use an original warm, restrained visual style, readable labels, keyboard navigation and clear focus states. Show actual catalogue values. Use D2114 Mysore Masala Dosa (Regular), Sweet Corner 85, ₹272, spice 4/5 and estimated 20 minutes for the example address. Use “No listed allergens” and avoid absolute safety claims. Show the dietary constraints separately from the dish.

Implement clickable demo states for loading, no result, retry, empty cart, quantity edit, budget warning, preview pending approval and tracking. With ₹300 as the user limit, changing one dosa to two must show ₹544 and ask before proceeding. Editing voids a previous preview. Keep business decisions in the adapter until the server replaces it. No fake production success. Verify desktop and mobile, run the build and report remaining assumptions. Do not commit or deploy.
```

## Integration sequence

1. Codex adds search and cart writes, atomic quantity edits, full-cart policy checks, preview, placement, tracking and cancellation. Require server tests against two users. Deploy the first reachable API early.
2. Codex wraps the service with the official MCP SDK. Exercise search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order and cancel_order from a real client at /mcp. Include invalid IDs and cross-user calls.
3. Freeze the typed web contract. Codex owns the server-side MCP client, conversational state, model integration, streamed tool events and consent gate. Antigravity replaces the demo adapter with that contract. Keep credentials and raw tool internals out of the UI.
4. Run all 40 original cases through the real agent and MCP tools. Add separate regressions from CASES.md. Capture one genuine failure, fix and rerun. Include a reproducible report in the README. Prioritise Hinglish and live tracking after the base flow works.
5. Verify both links in incognito, test the remote endpoint from another client and check the deployment will remain accessible through 31 January. Prepare the three-line submission and rehearse the 20-minute walkthrough. Verify URLs before submitting because they lock.

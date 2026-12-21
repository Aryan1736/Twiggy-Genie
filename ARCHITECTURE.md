# Twiggy Genie · proposed architecture

Only the policy helpers and local data tools exist in this snapshot. Update this diagram as each part ships.

```mermaid
flowchart TD
  Web[React chat and cart] --> Genie[Server agent and consent state]
  Genie --> MCP[Streamable HTTP /mcp]
  External[Inspector and judges] --> MCP
  Web --> API[Auth and commerce API]
  API --> Domain[Shared commerce service]
  MCP --> Domain
  Domain --> DB[(PostgreSQL)]
  Sim[Order simulator] --> DB
  Sim --> Web
```

Keep one TypeScript service for the API, agent, MCP server and simulator. Deploy the built React app on the same origin. Give Genie an actual MCP client. All write paths must call the same domain service. The model receives task data and typed results, never tokens, confirmation secrets or arbitrary restaurant descriptions. The agent host can keep the ID returned by preview and attach it to an approved call.

## Data model

| Entity | Fields and decisions |
|---|---|
| Users, profiles and credentials | Separate real accounts and fresh eval users. Persist city, address, coordinates and their source, diet, allergens and optional budget. Bind sessions and token digests to user IDs. |
| Restaurants and dishes | Preserve R and D IDs. Foreign key dishes.restaurant_id. Index city and restaurant ID. Keep raw descriptions out of agent outputs. |
| Cart and lines | One active cart per user, version incremented on edits. Store dish ID and positive quantity. Start with one restaurant per cart. Ask before switching. |
| Preview | User ID, cart ID and version, amount, address and profile revision, expiry, approval step and consumed timestamp. Expire after five minutes as a project choice. |
| Orders and lines | Owner, unique preview reference, address, immutable items and price snapshots, ETA and timestamps. Check ownership on every read and write. |
| Order events | Persist PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED. Stop progression on cancellation. Resume after process restart. |

## Decisions to test

- POST /api/eval/token must create a fresh isolated user each time and return just a token. Accept the exact profile fields from the brief. A city-only profile needs a documented simulated city coordinate. Mark the ETA as estimated. Use actual saved coordinates for normal users.
- Implement the eight exact tool names over Streamable HTTP with input and output schemas and bearer auth. For quantity edits, specify set, increment and remove semantics explicitly, e.g. with an additional cart-edit tool. Keep basic add_to_cart working.
- Recompute totals from authoritative rows. A budget change requires explicit consent. For orders above ₹2,000 require a separate additional confirmation. After first approval return a pending challenge bound to the same snapshot. A single call must never complete that flow. External clients are responsible for collecting human consent. An ID alone proves a preview exists. Genie additionally checks the latest user turn and its pending approval state in code.
- Reject invalid, stale, mismatched, expired or consumed previews. In a database transaction lock the cart and preview, recheck constraints and open status, consume the preview and create exactly one order. Test concurrent submissions.
- Document the simulator speed, rounding, opening-state snapshot and cancellation policy. A simple ETA for one restaurant uses the maximum preparation time of the cart items plus travel time.

## Governance and implementation boundaries
See docs/DECISIONS.md for decision status and docs/CONTRACTS.md for proposed wire shapes. Domain service is the authority for policy and transactional writes; transport and UI cannot bypass it. Persist sessions, cart constraints, preview state and order events; avoid relying on in-memory state across restarts. Treat profile edits as explicit authenticated operations, not instructions in chat or catalogue data. Use rate limits, request validation, CSRF protection for cookie writes, bounded tool loops and sanitized logs. No production credentials in client bundle. Actual schema, indexes, deployment topology and simulator timings must be updated after implementation.

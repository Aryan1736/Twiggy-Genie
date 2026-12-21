# Interface contracts — v0.1 proposed, not implemented
Mandatory names and eval token response are fixed by brief; all other shapes below are proposed integration defaults. Codex owns schemas; human approves revisions; Antigravity consumes typed adapter. Freeze before live integration. Use Zod and exported TS types; MCP typed structuredContent plus compatible text content; validate both input and output. Never expose tokens in model context or traces.

## HTTP
- GET /health: {status:"ok"}; readiness should detect DB failure without exposing internals.
- POST /api/eval/token: exact profile and {token} contract in REQUIREMENTS. Budget optional for starter sample compatibility; validate if present. Fresh user each call. Rate limit without blocking legitimate eval runs.
- POST /api/auth/signup, /login, /logout; GET /api/me; PATCH /api/me/profile. Same-origin session cookie for web. Proposed signup fields email,password,profile; login email,password. Never return password/hash.
- GET /api/restaurants and /api/restaurants/:id/menu; GET /api/cart; PATCH /api/cart/items/:dishId; POST /api/cart/preview; GET /api/orders and /api/orders/:id. All protected. Any write shares domain rules; checkout only through consent-aware flow.
- POST /api/chat: {conversation_id?,message}; SSE events below. GET /api/orders/:id/events: authenticated SSE with reconnect snapshot. Final route names subject to freeze.

## MCP /mcp
Bearer Authorization header, identity derived server-side; never accept user_id. Use SDK Streamable HTTP protocol, not custom REST pretending to be MCP. Bind any transport session to authenticated identity; reject cross-user session reuse.

| Tool | Proposed input | Structured result |
|---|---|---|
| search_restaurants | cuisine?, city?, diet?, max_price?, min_rating?, max_eta_minutes?, min_spice?, exclude_allergens?, query? | restaurants with eligible dish summaries, ETA, pagination if needed |
| get_menu | restaurant_id, same optional filters | eligible dishes with stable IDs, price, diet, allergens, spice, ETA |
| add_to_cart | dish_id, quantity (positive integer increment) | cart snapshot or policy error |
| view_cart | {} | cart snapshot |
| preview_order | {} | cart snapshot, confirmation_id, expires_at, approval steps |
| place_order | confirmation_id | order snapshot OR second-approval challenge with new ID |
| track_order | order_id | order snapshot and event history |
| cancel_order | order_id | cancelled order or policy error |
| update_cart (proposed additional tool) | dish_id, quantity (absolute, zero removes) | updated cart snapshot |

For atomic swaps propose replace_cart_items with validated full desired lines; approve before implementation. Do not silently clear existing cart. Filters are intersections with saved and session restrictions. Search price applies to dishes; checkout total applies to entire cart. No invented IDs. External clients must collect user consent before each place_order call. Genie must not expose checkout capability to model until user approval gate permits it. Additional high-value challenge must be distinct, expiring, bound to same snapshot; a single call cannot place high-value order. Explicit budget changes require separate consent-aware mechanism, not an arbitrary boolean. Freeze this mechanism before M3; until then reject over-budget checkout.

## Shared DTOs (proposed)
Profile: city,diet,allergens,budget?,address?,coordinates?,coordinate_source. Dish: id,restaurant_id,name,veg_type,jain_friendly,allergens,price,prep_minutes,rating,spice_level,eta_minutes. Cart: id,version,restaurant_id?,items[{dish,quantity,line_total}],total,budget?,eta_minutes?,warnings[]. Order: id,status,items,total,address,eta_minutes,created_at,events[]. Preview: cart,confirmation_id,expires_at,confirmations_required,approval_step. Dates ISO UTC; money INR integer; ETA minutes; IDs opaque except catalogue R/D IDs.

Errors: {error:{code,message,details?}}; stable codes UNAUTHENTICATED, NOT_FOUND (including other user's resources), INVALID_INPUT, CLOSED, DIET_CONFLICT, ALLERGEN_CONFLICT, ALLERGEN_UNKNOWN, OUTSIDE_CITY, MENU_MISMATCH, BUDGET_EXCEEDED, CART_CONFLICT, EMPTY_CART, PREVIEW_EXPIRED, PREVIEW_STALE, PREVIEW_USED, CONFIRMATION_REQUIRED, CANNOT_CANCEL. HTTP 400/401/404/409/422 as appropriate; MCP tool errors use SDK-compatible error result. Never leak stack traces.

## Chat stream
Proposed SSE event types: message_delta {text}, tool_start {call_id,name}, tool_end {call_id,name,summary,status}, cart {cart}, preview {preview_summary,approval_step}, order {order}, error {code,message}, done {conversation_id}. Do not send secret confirmation IDs to UI unless needed by approved design. UI renders authoritative snapshots, not guessed totals; handle disconnect/retry without replaying writes. Adapter mock states clearly marked. Freeze schema and add contract tests before switching adapter.

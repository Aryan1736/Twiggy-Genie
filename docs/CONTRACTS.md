# Interface contracts

The P1-B HTTP endpoints below have an implementation on `feat/backend-foundation`. Later interfaces remain provisional until owner review. The competition's evaluation token response and eight mandatory tool names are fixed. Never expose tokens in model context or traces.

## P1-B HTTP

| Endpoint | Request and response |
|---|---|
| `GET /health` | Public. Returns 200 with `{"status":"ok"}` when PostgreSQL can query the configured catalogue table. Returns 503 with `SERVICE_UNAVAILABLE` if the database or required schema is unavailable. |
| `POST /api/eval/token` | Accepts exactly `{city,diet,allergens,budget?}`. Returns 200 with `{"token":"..."}`. Each request creates an isolated user and profile. Budget remains optional for compatibility with the supplied intents. |
| `POST /api/auth/signup` | Accepts `{email,password,profile}`. Sets a server session cookie and returns 201 with an empty body. |
| `POST /api/auth/login` | Accepts `{email,password}`. Sets a fresh session cookie and returns 204. Bad email/password combinations have the same 401 response. |
| `POST /api/auth/logout` | Uses the presented session cookie. Deletes its session, clears the cookie and returns 204. |
| `GET /api/me` | Returns `{id,kind,email?,profile}` for the credential's user. Kind is `account` or `evaluation`. |
| `PATCH /api/me/profile` | Accepts a nonempty subset of signup profile fields and returns 200 with `{profile}`. Set address, coordinates or budget to JSON null to clear that value. Clearing coordinates uses the city point. Changing either city or address without coordinates resets the location to the city point. |
| `GET /api/restaurants/:id/menu` | Returns `{restaurant,dishes}` for a matching-city open restaurant. Each dish uses the shared dish fields below. Applies persisted diet, listed allergens and the profile budget as a per-dish ceiling. No matches returns an empty array. Missing restaurant returns 404. A different city returns 422 `OUTSIDE_CITY` and a closed menu returns 409 `CLOSED`. |

Signup profiles require city, diet and allergens. Budget, address and `coordinates:{lat,lng}` are optional. A budget is a nonnegative whole INR amount up to PostgreSQL's signed integer limit. Profile responses use the shared profile fields below and always include coordinates and their source (`provided` or `city_default`). Diet is `veg`, `jain`, `eggetarian` or `nonveg`. Input cities resolve case-insensitively to the six catalogue cities. Allergen aliases such as `peanuts` normalize to `peanut`. Unknown values and additional fields fail validation.

Protected profile and menu routes accept a session cookie or `Authorization: Bearer <token>`. An explicit bearer takes precedence. Cookie browser writes, including signup, login and logout, require `X-Twiggy-CSRF: 1` and the configured exact origin if the request includes an Origin header. Use JSON for requests with bodies. Content type errors return 415 and body size violations return 413. Auth and evaluation throttles return 429 `RATE_LIMITED`. Duplicate registration returns 409 `REGISTRATION_FAILED` with a generic message. Input validation details contain field paths and issue codes. The restaurant response exposes `id,name,city,cuisine,rating,price_band,is_open`.

P1 retains the existing budget behavior. The menu compares individual prices with the saved default budget. A profile edit can explicitly set or clear the saved budget. P2 will define the interaction between saved budgets and explicit request budgets and evaluate the authoritative cart total. The independent second-confirmation threshold remains strictly above ₹2,000. Any conversation-level budget increase contract still needs owner approval.

Aryan accepted the duplicate-registration HTTP 409 temporarily for P1. The status can reveal registration state. Revisit signup behavior before public deployment.

## Proposed later HTTP
- GET /api/restaurants; GET /api/cart; PATCH /api/cart/items/:dishId; POST /api/cart/preview; GET /api/orders and /api/orders/:id. All protected. Any write shares domain rules; checkout only through consent-aware flow.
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

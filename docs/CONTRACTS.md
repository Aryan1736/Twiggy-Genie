# Interface contracts

P1 HTTP shipped through PR #1. P2-A commerce and P2-B checkout are implemented on `feat/commerce-engine`. Later interfaces remain provisional until owner review. The competition's evaluation token response and eight mandatory tool names are fixed. Keep bearer tokens and confirmation IDs out of model context and traces.

## P1-B HTTP

| Endpoint | Request and response |
|---|---|
| `GET /health` | Public. Returns 200 with `{"status":"ok"}` when PostgreSQL can query the catalogue, cart and order tables. Returns 503 with `SERVICE_UNAVAILABLE` if the database or required schema is unavailable. |
| `POST /api/eval/token` | Accepts exactly `{city,diet,allergens,budget?}`. Returns 200 with `{"token":"..."}`. Each request creates an isolated user and profile. Budget remains optional for compatibility with the supplied intents. |
| `POST /api/auth/signup` | Accepts `{email,password,profile}`. Sets a server session cookie and returns 201 with an empty body. |
| `POST /api/auth/login` | Accepts `{email,password}`. Sets a fresh session cookie and returns 204. Bad email/password combinations have the same 401 response. |
| `POST /api/auth/logout` | Uses the presented session cookie. Deletes its session, clears the cookie and returns 204. |
| `GET /api/me` | Returns `{id,kind,email?,profile}` for the credential's user. Kind is `account` or `evaluation`. |
| `PATCH /api/me/profile` | Accepts a nonempty subset of signup profile fields and returns 200 with `{profile}`. Set address, coordinates or budget to JSON null to clear that value. Clearing coordinates uses the city point. Changing either city or address without coordinates resets the location to the city point. |
| `GET /api/restaurants/:id/menu` | Returns `{restaurant,dishes}` for a matching-city open restaurant. Each dish uses the shared fields below. Accepts the P2-A filters and retains P1 behavior when no filters are supplied. No eligible dishes returns an empty array. Missing restaurant returns 404. A different city returns 422 `OUTSIDE_CITY` and a closed menu returns 409 `CLOSED`. |

Signup profiles require city, diet and allergens. Budget, address and `coordinates:{lat,lng}` are optional. A budget is a nonnegative whole INR amount up to PostgreSQL's signed integer limit. Profile responses use the shared profile fields below and always include coordinates and their source (`provided` or `city_default`). Diet is `veg`, `jain`, `eggetarian` or `nonveg`. Input cities resolve case-insensitively to the six catalogue cities. Allergen aliases such as `peanuts` normalize to `peanut`. Unknown values and additional fields fail validation.

Protected profile and menu routes accept a session cookie or `Authorization: Bearer <token>`. An explicit bearer takes precedence. Cookie browser writes, including signup, login and logout, require `X-Twiggy-CSRF: 1` and the configured exact origin if the request includes an Origin header. Use JSON for requests with bodies. Content type errors return 415 and body size violations return 413. Auth and evaluation throttles return 429 `RATE_LIMITED`. Duplicate registration returns 409 `REGISTRATION_FAILED` with a generic message. Input validation details contain field paths and issue codes. The restaurant response exposes `id,name,city,cuisine,rating,price_band,is_open`.

Aryan accepted the duplicate-registration HTTP 409 temporarily for P1. The status can reveal registration state. Revisit signup behavior before public deployment.

## P2-A commerce HTTP

All endpoints accept the same session cookie or bearer contract as P1. Cart writes require the P1 CSRF header and Origin check for sessions. The transport derives ownership from the credential. JSON mutation bodies accept the fields below.

| Endpoint | Request and response |
|---|---|
| `GET /api/restaurants` | Returns `{restaurants,page,limit,total}`. Each entry extends the restaurant summary with eligible `dishes`, `eta_minutes` for its quickest eligible dish, and `distance_km` rounded to three decimals. `total` counts matching restaurants before pagination. |
| `GET /api/cart` | Returns the current cart snapshot. A user without a cart receives `id:null`, `version:0`, an empty items array and total zero. |
| `POST /api/cart/items` | Accepts `{dish_id,restaurant_id?,quantity,budget?}`. Adds the given quantity to any existing quantity. If supplied, the restaurant ID must match the dish. |
| `PATCH /api/cart/items/:dishId` | Accepts `{quantity,budget?}`. Sets the existing line's absolute quantity. Zero removes the line and accepts no budget field. A missing line returns 404. |
| `DELETE /api/cart/items/:dishId` | Removes the selected line. A missing line returns 404. |
| `DELETE /api/cart` | Explicitly clears the user's entire cart. Clearing an empty cart returns the current snapshot. |

Cart mutations return HTTP 200 and the resulting snapshot. Cart fields are `id,version,restaurant_id?,items[{dish,quantity,line_total}],total,budget?,eta_minutes?,warnings[]`. Warnings contain `{code,message,dish_id?}`. Quantities are whole numbers from 1 to 99 per line. One cart belongs to one user and holds dishes from one restaurant at a time. A different restaurant returns 409 `CART_CONFLICT`. Removing the last line or clearing releases the restaurant and the shopping override. Meaningful changes increment `version`. A valid no-op preserves it.

### Discovery filters

Search and menu accept `city,cuisine,restaurant_name,dish_name,query,diet,exclude_allergens,budget,max_price,min_rating,max_eta_minutes,max_distance_km,min_spice` as optional query parameters. `query` matches the restaurant name or dish name. Text filters match normalized whole-word phrases case-insensitively and accept repeated whitespace and punctuation as separators. The search city defaults to the saved city. Searching another city returns zero matches. Discoverable restaurants are open in the source snapshot. An extra diet and repeatable `exclude_allergens` parameters intersect with saved restrictions. `min_rating` filters the restaurant rating from 0 to 5. `min_spice` runs from 0 to 5, `max_eta_minutes` from 0 to 1440 in whole minutes, and `max_distance_km` from 0 to 100. Distance limits use the unrounded value.

Search alone accepts `page` (1–100, default 1) and `limit` (1–20, default 10). Restaurants sort by rating descending, quickest eligible ETA ascending and ID ascending. Dishes sort by ID. All ETAs are simulated using the saved location, Haversine distance, 20 km/h travel with upward rounding, and dish preparation minutes. A cart uses the longest line preparation time. Closed or ineligible dishes cannot appear in discovery. The catalogue's allergen labels cannot guarantee absence of cross-contact.

### Budget and cart policy

Discovery uses the smaller of `max_price` and the effective shopping budget as a dish price ceiling. Its `budget` overrides the saved default for that discovery request only. Send the shopping budget again in a cart write to apply it to the cart. Cart writes compare the entire sum of current catalogue price × quantity with the saved budget or the persisted explicit override. A numeric `budget` sets that override and a positive-quantity PATCH with `budget:null` returns to the saved default if the resulting cart passes policy. An amount can be zero and must be a whole INR value up to 2,147,483,647. An override does not edit the saved profile. There are no fees or taxes.

Adds, increases and changes to the budget override validate the full resulting cart. A saved profile edit can make existing lines incompatible or over budget. The cart then reports warnings, allows decreases and removals for remediation, and still denies increases that fail current policy. Checkout revalidates all lines even when the cart version matches. A future Genie integration must collect user consent before applying a shopping budget increase.

## P2-B checkout and order HTTP

All routes require a session or bearer credential. Cookie-authenticated POSTs use the same CSRF header and Origin check as cart writes.

| Endpoint | Request and response |
|---|---|
| `POST /api/cart/preview` | Accepts JSON `{}`. Returns 200 with `{cart,address,simulated,confirmation_id,expires_at,confirmations_required,approval_step}`. The amount is `cart.total` and the initial step is 1. Preview leaves the cart intact. |
| `POST /api/orders` | Accepts JSON `{confirmation_id}`. Returns 201 with the order snapshot on placement. Step 1 above ₹2,000 returns 202 with `{status:"CONFIRMATION_REQUIRED",confirmation_id,approval_step:2,confirmations_required:2,expires_at,total}`. After a separate approval, submit that new ID with the same request shape. |
| `GET /api/orders/:id` | Returns 200 with the caller's order snapshot and persisted events after advancing due simulated stages. Unknown and foreign orders both return 404. |
| `POST /api/orders/:id/cancel` | Uses the UUID in the path. Returns 200 with the cancelled order. Repeated cancellation returns the original cancellation. An order at or beyond dispatch returns 409 `CANNOT_CANCEL`. |

Order snapshot fields are `id,status,simulated,restaurant_id,restaurant_name,city,address,total,budget?,eta_minutes,created_at,estimated_delivery_at,cancelled_at?,items[{dish_id,name,quantity,unit_price,line_total}],events[{status,occurred_at}]`. The schedule is simulated, dates are ISO UTC, and amounts are whole INR. Account checkout requires a saved address. Evaluation users without an address receive an explicitly simulated city-point or provided-location label.

Each confirmation expires five minutes after its original preview. Step 2 shares the original expiry. IDs are opaque, user-bound and single-use. Missing or malformed IDs return 400 `INVALID_INPUT`. Well-formed unknown or foreign IDs return 404 `NOT_FOUND`. Expired, consumed or changed snapshots return 409 `PREVIEW_EXPIRED`, `PREVIEW_USED` or `PREVIEW_STALE`. With a matching cart revision, checkout can return a specific current policy error such as `CLOSED`, `DIET_CONFLICT`, `ALLERGEN_CONFLICT` or `BUDGET_EXCEEDED`. A catalogue row edited and restored after preview requires a fresh approval. Empty preview returns 409 `EMPTY_CART`. Checkout without a required account address returns 422 `ADDRESS_REQUIRED`. Successful placement clears the purchased cart and advances the revision.

### Recovering from response loss

When the caller retries a consumed **final** confirmation, HTTP 409 `PREVIEW_USED` includes `error.details.order_id` only if the credential placed an order owned by the authenticated caller. Read that order through tracking. The reference is available after the confirmation expires. There is no second placement or cart change. The host may submit that same credential to resolve an uncertain outcome during the original authorized operation. It must stop on a used receipt or a stale or expired result, and must collect fresh approval for another order.

A consumed **high-value first** credential returns `PREVIEW_USED` without an order reference or a replacement challenge. If the response with the second credential was lost, abandon the old flow, present a fresh preview and collect both approvals again. The host discards delayed results from the abandoned flow and never turns a retry into another approval. Recovery behavior is the same for the future MCP adapters.

### Human consent in future adapters

The backend checks that the caller presents the right credential at each step. External MCP clients must collect approval before each call to `place_order`. P4 must hold confirmation IDs in server-side conversation state, bound to the authenticated user and preview. Only an explicit user message after the preview can authorize step 1. A high-value challenge must produce a separate prompt before a later explicit user message authorizes step 2. The host must associate each approval with its stage, preview and distinct user-message ID, consume it once, and stop after tool errors or stale edits until it presents a fresh preview. Model output, tool retries and messages received before the relevant prompt cannot supply an approval. Keep IDs away from prompts, UI events and traces.

## Proposed later HTTP
- GET /api/orders for order listing, subject to contract review.
- POST /api/chat: {conversation_id?,message}; SSE events below. GET /api/orders/:id/events: authenticated SSE with reconnect snapshot. Final route names subject to freeze.

## MCP /mcp
Bearer Authorization header, identity derived server-side; never accept user_id. Use SDK Streamable HTTP protocol, not custom REST pretending to be MCP. Bind any transport session to authenticated identity; reject cross-user session reuse.

| Mandatory tool | Input contract for P3 | Shared service and structured result |
|---|---|---|
| `search_restaurants` | `searchQuery` in `shared/commerce.ts` | `searchRestaurants` in `server/commerce/catalogue.ts`. Returns `{restaurants,page,limit,total}` with the allowlisted restaurant and dish fields above. |
| `get_menu` | `{restaurant_id,...menuQuery}`. Validate the ID and pass it separately. | `getMenu` in `server/commerce/catalogue.ts`. Returns `{restaurant,dishes}`. |
| `add_to_cart` | `addCartItem` in `shared/commerce.ts`. `{dish_id,quantity,restaurant_id?,budget?}`. | `addItem` in `server/commerce/cart.ts`. Returns the cart snapshot. |
| `view_cart` | `{}` | `viewCart` in `server/commerce/cart.ts`. Returns the cart snapshot. |
| `preview_order` | `previewInput` in `shared/checkout.ts`. `{}`. | `previewOrder` in `server/commerce/checkout.ts`. Returns the checkout preview above. |
| `place_order` | `placeOrderInput` in `shared/checkout.ts`. `{confirmation_id}`. | `placeOrder` in `server/commerce/checkout.ts`. Returns the order snapshot or the successful structured `CONFIRMATION_REQUIRED` result above. |
| `track_order` | `{order_id}`, validated with `orderId` in `shared/checkout.ts`. | `trackOrder` in `server/commerce/orders.ts`. Returns the order and event snapshot. |
| `cancel_order` | `{order_id}`, validated with `orderId` in `shared/checkout.ts`. | `cancelOrder` in `server/commerce/orders.ts`. Returns the cancelled order snapshot. |

Use `createAuth(db, config).verifyBearer(authorization)` and pass the verified user ID as the trusted service argument. Derive ownership in every call. P3 must map a validation failure to `INVALID_INPUT`, an `ApiError` to its code, message and safe details, and unexpected failures to a generic error. Use the SDK's structured success and error results. An issued high-value challenge is a successful structured tool result. Any future quantity-edit or swap tools are optional and require separate contract review. External clients must collect approval before each placement stage.

In P4, keep all catalogue strings in typed data fields, including names and cuisine. Treat addresses and other user text as data too. Exclude raw descriptions from tool output and keep instructions and credentials outside catalogue content. Policy stays in the backend. The orchestration layer must enforce consent, hold confirmation credentials privately, and apply conversational restrictions before invoking the tools.

## Shared DTOs (proposed)
Profile: city,diet,allergens,budget?,address?,coordinates?,coordinate_source. Dish: id,restaurant_id,name,veg_type,jain_friendly,allergens,price,prep_minutes,rating,spice_level,eta_minutes. Cart: id,version,restaurant_id?,items[{dish,quantity,line_total}],total,budget?,eta_minutes?,warnings[]. Preview and order use the P2-B shapes above. Dates ISO UTC; money INR integer; ETA minutes; IDs opaque except catalogue R/D IDs.

Errors: {error:{code,message,details?}}; stable codes UNAUTHENTICATED, NOT_FOUND (including other user's resources), INVALID_INPUT, CLOSED, DIET_CONFLICT, ALLERGEN_CONFLICT, ALLERGEN_UNKNOWN, OUTSIDE_CITY, MENU_MISMATCH, BUDGET_EXCEEDED, CART_CONFLICT, EMPTY_CART, PREVIEW_EXPIRED, PREVIEW_STALE, PREVIEW_USED, CONFIRMATION_REQUIRED, CANNOT_CANCEL. HTTP 400/401/404/409/422 as appropriate; MCP tool errors use SDK-compatible error result. Never leak stack traces.

## Chat stream
Proposed SSE event types: message_delta {text}, tool_start {call_id,name}, tool_end {call_id,name,summary,status}, cart {cart}, preview {preview_summary,approval_step}, order {order}, error {code,message}, done {conversation_id}. Do not send secret confirmation IDs to UI unless needed by approved design. UI renders authoritative snapshots, not guessed totals; handle disconnect/retry without replaying writes. Adapter mock states clearly marked. Freeze schema and add contract tests before switching adapter.

# Interface contracts

P1 HTTP shipped through PR #1 and P2 commerce through PR #2. P3 implements the MCP contracts below on `feat/mcp-server`. The competition fixes the evaluation token response and the eight mandatory tool names. Keep bearer tokens and confirmation IDs out of model context and traces.

## P1-B HTTP

| Endpoint | Request and response |
|---|---|
| `GET /health` | Public readiness. Returns 200 with `{"status":"ok"}` when the configured PostgreSQL schema has the required application tables, including group ordering, and at least one open restaurant has a dish. Returns 503 with `SERVICE_UNAVAILABLE` during drain or when readiness fails. Migration status, exact catalogue counts, and SQL-only constraints are release checks. |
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
| `GET /api/orders/:id/events` | Authenticated SSE (`text/event-stream; charset=utf-8`) for an owned order. Sends an immediate authoritative `snapshot` frame followed by `status` frames as the existing lifecycle service advances due stages or cancellation occurs. Unknown and foreign orders return 404 before opening the stream. |
| `POST /api/orders/:id/cancel` | Uses the UUID in the path. Returns 200 with the cancelled order. Repeated cancellation returns the original cancellation. An order at or beyond dispatch returns 409 `CANNOT_CANCEL`. |

Order snapshot fields are `id,status,simulated,restaurant_id,restaurant_name,city,address,total,budget?,eta_minutes,created_at,estimated_delivery_at,cancelled_at?,items[{dish_id,name,quantity,unit_price,line_total}],events[{status,occurred_at}]`. The schedule is simulated, dates are ISO UTC, and amounts are whole INR. Account checkout requires a saved address. Evaluation users without an address receive an explicitly simulated city-point or provided-location label.

Each confirmation expires five minutes after its original preview. Step 2 shares the original expiry. IDs are opaque, user-bound and single-use. Missing or malformed IDs return 400 `INVALID_INPUT`. Well-formed unknown or foreign IDs return 404 `NOT_FOUND`. Expired, consumed or changed snapshots return 409 `PREVIEW_EXPIRED`, `PREVIEW_USED` or `PREVIEW_STALE`. With a matching cart revision, checkout can return a specific current policy error such as `CLOSED`, `DIET_CONFLICT`, `ALLERGEN_CONFLICT` or `BUDGET_EXCEEDED`. A catalogue row edited and restored after preview requires a fresh approval. Empty preview returns 409 `EMPTY_CART`. Checkout without a required account address returns 422 `ADDRESS_REQUIRED`. Successful placement clears the purchased cart and advances the revision.

### Recovering from response loss

When the caller retries a consumed **final** confirmation, HTTP 409 `PREVIEW_USED` includes `error.details.order_id` only if the credential placed an order owned by the authenticated caller. Read that order through tracking. The reference is available after the confirmation expires. There is no second placement or cart change. The host may submit that same credential to resolve an uncertain outcome during the original authorized operation. It must stop on a used receipt or a stale or expired result, and must collect fresh approval for another order.

A consumed **high-value first** credential returns `PREVIEW_USED` without an order reference or a replacement challenge. If the response with the second credential was lost, abandon the old flow, present a fresh preview and collect both approvals again. The host discards delayed results from the abandoned flow and never turns a retry into another approval. MCP preserves the same recovery behavior.

### Human consent in future adapters

The backend checks that the caller presents the right credential at each step. External MCP clients must collect approval before each call to `place_order`. P4 must hold confirmation IDs in server-side conversation state, bound to the authenticated user and preview. Only an explicit user message after the preview can authorize step 1. A high-value challenge must produce a separate prompt before a later explicit user message authorizes step 2. The host must associate each approval with its stage, preview and distinct user-message ID, consume it once, and stop after tool errors or stale edits until it presents a fresh preview. Model output, tool retries and messages received before the relevant prompt cannot supply an approval. Keep IDs away from prompts, UI events and traces.

## Order tracking SSE (`GET /api/orders/:id/events`)

Accepts the same account session cookie or evaluation bearer credential as `GET /api/orders/:id`. If an `Origin` header is present, it must match `APP_ORIGIN` (otherwise 403 `CSRF_REJECTED`). Malformed UUIDs return 400 `INVALID_INPUT`. Unknown and foreign orders both return 404 `NOT_FOUND` before streaming begins. Per-account capacity (4 active streams) returns 429 `RATE_LIMITED` and global capacity (64 active streams) returns 503 `STREAM_BUSY` with `Retry-After: 2`.

Response headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store, no-transform`, and `X-Accel-Buffering: no`. Heartbeat comments (`: heartbeat`) arrive every 10 seconds. Streams have a 2-minute lifetime cap and a 64 KiB buffered-write guard, and close automatically after terminal states (`DELIVERED` or `CANCELLED`), credential expiry/revocation, client disconnect, or server shutdown.

During shutdown, new personal and group stream requests return `503 SERVICE_UNAVAILABLE` with `Retry-After: 2` before SSE headers.

```text
id: 8f7f6e56-c075-49ae-9ada-71bb8821178b:1:PLACED
event: snapshot
data: {"id":"8f7f6e56-c075-49ae-9ada-71bb8821178b:1:PLACED","order_id":"8f7f6e56-c075-49ae-9ada-71bb8821178b","revision":1,"event":{"type":"snapshot","order":{"id":"8f7f6e56-c075-49ae-9ada-71bb8821178b","status":"PLACED","simulated":true,...}}}
```

Frame schema (`shared/orders.ts`): `{id, order_id, revision, event}`. `revision` is `order.events.length` (monotonically increasing as persisted `OrderEvent` rows are appended). `event.type` is `snapshot` (first frame on connect/reconnect) or `status` (subsequent transition or cancellation). Clients reject frames with an older `revision` or regressive/conflicting terminal status and recover missed transitions via the fresh authoritative `snapshot` on reconnect. There is no server-side event replay buffer. `GET /api/orders/:id` and MCP `track_order` remain unchanged.

## Proposed later HTTP
- GET /api/orders for order listing, subject to contract review.
- Public HTTPS / reverse-proxy validation for streaming endpoints.

## MCP /mcp

Send `Authorization: Bearer <token>` on every request, including initialization and notifications. Obtain the evaluation credential from `POST /api/eval/token`. Authentication failures return HTTP 401 with `WWW-Authenticate: Bearer realm="twiggy-genie"`. Host must match the configured `APP_ORIGIN` hostname. Development and test mode also allow loopback names. A supplied Origin must equal `APP_ORIGIN`. Invalid Host or Origin returns 403. Send POST with `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Requests receive JSON responses and accepted notifications receive an empty HTTP 202.

Send the negotiated `MCP-Protocol-Version` after initialization. June 2025 and later protocol versions require a single message per POST. The SDK's March 2025 fallback retains legacy batching. This stateless endpoint issues no `Mcp-Session-Id`. Authenticated GET, DELETE and other methods return 405. Each POST has a 16 KiB uncompressed limit and the route allows 1,200 HTTP requests per IP per 15 minutes. A connection close releases the request's SDK server. An already admitted write may commit, so recover uncertain outcomes using the receipt rules below.

| Mandatory tool | Input contract | Shared service and structured result |
|---|---|---|
| `search_restaurants` | `searchQuery` in `shared/commerce.ts` | `searchRestaurants` in `server/commerce/catalogue.ts`. Returns `{restaurants,page,limit,total}` with the allowlisted restaurant and dish fields above. |
| `get_menu` | `{restaurant_id,...menuQuery}`. Validate the ID and pass it separately. | `getMenu` in `server/commerce/catalogue.ts`. Returns `{restaurant,dishes}`. |
| `add_to_cart` | `addCartItem` in `shared/commerce.ts`. `{dish_id,quantity,restaurant_id?,budget?}`. | `addItem` in `server/commerce/cart.ts`. Returns the cart snapshot. |
| `view_cart` | `{}` | `viewCart` in `server/commerce/cart.ts`. Returns the cart snapshot. |
| `preview_order` | `previewInput` in `shared/checkout.ts`. `{}`. | `previewOrder` in `server/commerce/checkout.ts`. Returns the checkout preview above. |
| `place_order` | `placeOrderInput` in `shared/checkout.ts`. `{confirmation_id}`. | `placeOrder` in `server/commerce/checkout.ts`. Returns the order snapshot or the successful structured `CONFIRMATION_REQUIRED` result above. |
| `track_order` | `{order_id}`, validated with `orderId` in `shared/checkout.ts`. | `trackOrder` in `server/commerce/orders.ts`. Returns the order and event snapshot. |
| `cancel_order` | `{order_id}`, validated with `orderId` in `shared/checkout.ts`. | `cancelOrder` in `server/commerce/orders.ts`. Returns the cancelled order snapshot. |

All arguments are strict objects. The discovery fields, ranges and defaults are listed in [Discovery filters](#discovery-filters). MCP accepts a string or array of strings for `exclude_allergens` and JSON numbers or decimal strings for numeric discovery filters. Cart quantity and budget are JSON integers. `restaurant_id` and `dish_id` have the `Rddd` and `Ddddd` formats. Use the opaque ID from preview or the high-value challenge for `confirmation_id`, and the UUID from placement for `order_id`. Ownership and prices come from the authenticated backend.

### Tool results

- Success returns the DTO directly in `result.structuredContent`. The same value is serialized to JSON in `result.content[0].text`. A first high-value placement is a successful result with `status: "CONFIRMATION_REQUIRED"`, a distinct `confirmation_id`, `approval_step: 2`, `confirmations_required: 2`, the original `expires_at` and `total`.
- A domain or argument failure returns `isError: true` with `structuredContent: {error:{code,message,details?}}` and the same JSON text. Argument validation uses `INVALID_INPUT` with `details: [{path,code}]`. The adapter passes through existing commerce codes and their safe details. Unexpected failures return a generic `INTERNAL_ERROR`. The output schemas describe success or challenge and the error envelope. The SDK reports malformed protocol messages and unknown tools as protocol failures. HTTP auth, origin, body and rate-limit failures happen outside tool results.
- An owned final replay may return `{error:{code:"PREVIEW_USED",message:"Confirmation has already been used.",details:{order_id:"<order UUID>"}}}`. Track that order to recover from response loss. Replay of a used first-stage ID returns `PREVIEW_USED` without an order reference. Present a fresh preview and collect both approvals again if the second credential was lost.

`connectMcp(endpoint, token)` initializes an SDK client. Its `listTools()` returns advertised definitions. Its typed `call(name, args)` resolves to `{ok:true,data}` or `{ok:false,error}` and throws for protocol, transport or invalid-response failures. Use `close()` in a finally block and pass a trusted endpoint. Transport failure during a write is an uncertain outcome. Treat a first-stage response loss and a final-stage response loss according to the recovery rules above.

### Cart edits

The available competition brief lists eight mandatory tools and calls for multi-turn edits and swaps. It contains no explicit prohibition on supplementary tools. Aryan approved one additional `edit_cart` tool under that condition. It accepts exactly one of these objects and returns the same cart DTO and error envelope as `add_to_cart`.

| Action | Exact input | Behavior |
|---|---|---|
| Set quantity or remove | `{action:"set_quantity",dish_id,quantity}` | Absolute integer 0–99 for an existing owned line. Zero removes it. Existing remediation rules allow reductions to a cart with policy warnings. |
| Clear | `{action:"clear"}` | Removes every line from the owned cart and releases the restaurant and shopping budget override. Clearing an already empty cart is a no-op. |
| Replace | `{action:"replace",dish_id,replacement_dish_id,quantity}` | Replaces the existing dish with a new line at the same restaurant, using absolute integer quantity 1–99. A dish already in the cart or from another restaurant gives `CART_CONFLICT`. A missing dish or source line gives `NOT_FOUND`. The whole resulting cart must pass saved policy and current budget. A rejected swap preserves the cart. |

Both dish IDs use the `Ddddd` format. Additional fields, including ownership, price or budget controls, give `INVALID_INPUT`. There is no automatic restaurant switch. Each meaningful edit advances the cart version once. A submission using a preview from before the edit returns `PREVIEW_STALE`. After an uncertain edit response, inspect `view_cart` before deciding how to proceed.

### P4 client boundary

Genie authenticates an existing account session. A fresh scoped account bearer lives in the host during a connected turn and authenticates every HTTP request to the same `/mcp` listener. The existing evaluation endpoint still creates its own isolated user. Account bearers are for MCP. Account REST access uses the session cookie. [Credential issuance and execution limits](../ARCHITECTURE.md#genie-foundation)

The provider may propose `search_restaurants`, `get_menu`, `view_cart` and `track_order`. The host intersects proposal filters with saved and task restrictions, preserves targeted discovery, and identifies any eligible related dishes as alternatives. It derives a cart candidate from the user's text and authoritative MCP results. Gemini may return an exact proposal for that candidate. For direct tracking or cancellation, the host resolves the order reference and lets authenticated MCP enforce ownership and lifecycle. Conditional or unresolved order requests ask for clarification. Checkout credentials, account bearer, cookie, private delivery details and raw diagnostics stay in server-owned state. The model can neither create nor advance consent.

A direct positive quantity command can use `edit_cart` without model approval when the host resolves exactly one owned cart line. It uses the same revision guard, cart policy and preview invalidation as other Genie edits. Ambiguous references ask which item the user means. A discovery answer after clarification performs a read and carries forward the existing restrictions.

Authenticated actions support checkout preview, consent, final recovery, explicit shopping constraints, add, edit and cancel. `constraints` replaces the task-only settings. The saved restrictions apply regardless of task settings. For an add, the separate `shopping_budget` field can set the existing MCP cart override. `max_dish_price` restricts individual dishes and search inputs can further narrow discovery. No discovery filter raises the cart's spending limit. Optional cuisine, dish, quantity and substitutions record user preferences for P4-B. A replacement action identifies the exact source and target dish. A cross-restaurant action returns `CART_CONFLICT`. Clearing requires its own explicit action.

`consent` supplies the public `preview_id`, random `prompt_id` and stage from the current event. The public references identify what the user saw. They carry no MCP authority. The server accepts whole-message `yes`, `confirm`, `place this order`, `no`, `reject`, or `do not place the order`, ignoring case, outer whitespace and one terminal period or exclamation mark. Conditional, combined and unrelated responses prompt clarification. An explicit cart action can follow separately. A duplicate HTTP message ID returns its settled receipt, and a changed body or conversation gives `MESSAGE_CONFLICT`. Poll in-progress messages with the recovery GET route. Explicit final recovery uses `recover`, the pending `preview_id`, and a fresh HTTP message ID. It reuses the original checkout credential internally.

## Shared DTOs (proposed)
Profile: city,diet,allergens,budget?,address?,coordinates?,coordinate_source. Dish: id,restaurant_id,name,veg_type,jain_friendly,allergens,price,prep_minutes,rating,spice_level,eta_minutes. Cart: id,version,restaurant_id?,items[{dish,quantity,line_total}],total,budget?,eta_minutes?,warnings[]. Preview and order use the P2-B shapes above. Dates ISO UTC; money INR integer; ETA minutes; IDs opaque except catalogue R/D IDs.

Errors: {error:{code,message,details?}}; stable codes UNAUTHENTICATED, NOT_FOUND (including other user's resources), INVALID_INPUT, CLOSED, DIET_CONFLICT, ALLERGEN_CONFLICT, ALLERGEN_UNKNOWN, OUTSIDE_CITY, MENU_MISMATCH, BUDGET_EXCEEDED, CART_CONFLICT, EMPTY_CART, PREVIEW_EXPIRED, PREVIEW_STALE, PREVIEW_USED, CONFIRMATION_REQUIRED, CANNOT_CANCEL. HTTP 400/401/404/409/422 as appropriate; MCP tool errors use SDK-compatible error result. Never leak stack traces.

## Chat API

Use the normal-account session cookie and same-origin `fetch`. Both POST routes require JSON and `X-Twiggy-CSRF: 1`. If present, `Origin` must match the configured app origin. Foreign and absent resources return the same `404 NOT_FOUND`. Evaluation bearers continue to work on the existing commerce and MCP routes. A chat eval harness can sign up one synthetic normal account per case and reuse its cookie for chat and REST. Genie uses that account's identity for MCP.

| Request | Response |
|---|---|
| `GET /api/genie/context` | Returns `200 {city,timezone,meal_period,meal_label,greeting,weather_status,weather,attribution,prompts,generated_at}` (`Cache-Control: no-store`). Uses saved supported city coordinates only; never exposes exact coordinates, private profile fields, raw provider payloads, internal errors, or credentials. |
| `POST /api/genie/conversations` with `{}` | `201 {id,updated_at}` |
| `GET /api/genie/conversations?limit=12&cursor=…` | `200 {conversations:[{id,updated_at,phase}],next_cursor}`, newest update first. Pass the cursor back unchanged. Refresh the first page when an update moves a conversation. |
| `GET /api/genie/conversations/:id?limit=20&before=…` | `200 {id,updated_at,phase,preview,recovery_preview_id?,clarification,constraints,turns,next_before}`. The latest page comes first, and its turns are in ascending sequence. Pass `next_before` to load and prepend earlier turns. |
| `POST /api/genie/conversations/:id/messages` | Body `{message_id,text,reply_to?,action?}`. Accepted and settled duplicate turns return `200 text/event-stream`. `TURN_IN_PROGRESS` and `MESSAGE_CONFLICT` return JSON `409`. Capacity errors return `503 CHAT_BUSY` with `Retry-After: 2`. |
| `GET /api/genie/conversations/:id/messages/:message_id` | `200` settled turn or `202` processing turn with `Retry-After: 2`. This reads receipts and can settle expired claims without dispatching commerce. |

Page limits are 1–50. A turn DTO is `{conversation_id,message_id,sequence,message,status,events}`, with `status` either `processing` or `settled`. Create a UUID once per submission with `crypto.randomUUID()` and keep its original payload until it settles. Text is limited to 2,000 characters and JSON bodies to 16 KiB.

### SSE events

Use streaming `fetch` and a UTF-8 SSE parser that handles blank-line-delimited records across chunk boundaries. Check status and content type before parsing. Ignore comment heartbeats. The `data` line contains a JSON `ChatFrame`, with zero-based `index`. The SSE `id` matches `data.id`. [SSE framing reference](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)

```text
id: 25f22ce1-f407-4b4d-9c25-2df44d48ba22:2:tool_started
event: tool_started
data: {"id":"25f22ce1-f407-4b4d-9c25-2df44d48ba22:2:tool_started","conversation_id":"663c4787-7458-4dd4-927c-7cbec20d58cb","message_id":"25f22ce1-f407-4b4d-9c25-2df44d48ba22","index":2,"event":{"type":"tool_started","name":"edit_cart","call_id":"call-2","input":{"action":"set_quantity","dish_id":"D2114","quantity":2}}}

```

| `event.type` | Payload |
|---|---|
| `turn_started` | A durable claim or receipt exists for the message. |
| `tool_started` | `name,call_id,input`. Input contains allowlisted IDs, numeric filter fields or edit fields. |
| `tool` | `name,call_id,outcome,duration_ms,code?,result?`. Outcomes are `success`, `rejected` and `uncertain`. Pair traces within a message by call ID. Older receipts may omit the call ID and start event. |
| `assistant`, `clarification` | `text` from a completed provider step or trusted handler. Text is delivered intact after settlement. |
| `usage` | `requests,duration_ms,input_tokens?,output_tokens?`. For Gemini, `requests` counts HTTP attempts within the model step. Token counters describe usage returned on a completed step and may be unknown. The eval runner measures HTTP responses directly, independently of step success. |
| `suggestions` | `dishes` with bounded catalogue matches, prices and estimated ETA. |
| `cart` | Actual `cart` DTO with version, quantities, prices, total, effective budget, ETA and warnings. |
| `preview`, `high_value_approval` | `preview` with cart, owner delivery address, expiry, public preview and prompt IDs, `approval_step` and `confirmations_required`. Render the high-value event as a second approval request. |
| `order` | Owned simulated `order` DTO with actual order ID, items, totals and lifecycle status. |
| `error` | `code,message,outcome`. Known rejection and uncertain outcome are distinct. |
| `done` | `message_id`. Last event of a durably settled receipt. |

### Recommendations based on order history

Signed-in chat can use completed orders to rank suggestions for broad recommendation requests and supported history requests such as “Recommend something based on my past orders.” An explicit request can also specify a supported course or add recognized shopping restrictions. Recommendations use the existing `suggestions` event, and an `assistant` event explains when history changes the results. With empty history, ordinary requests use the existing discovery flow. Explicit history requests explain that history is empty and look up an already specified course or saved task dish or cuisine. Otherwise, Genie asks what dish or cuisine the user wants. Submitted constraints, profile policy and current catalogue availability apply through authenticated MCP. History contributes no budget, diet, allergen, cart or checkout authority. The HTTP and MCP schemas stay the same.

### Approval, cart state and reconnect

For each approval or rejection, send a new `message_id`, the user's `text`, and `reply_to: {preview_id,prompt_id,stage}` copied from the displayed event. For an intentional button click, use `action: {type:"consent",preview_id,prompt_id,stage}` with `text:"Confirm."` or `text:"Reject."`. The two fields are mutually exclusive. Stage two requires its new prompt and a separate submission. See `genieAction` for typed cart and recovery actions.

Load the profile from `GET /api/me` and update it with `PATCH /api/me/profile`. Refresh `GET /api/cart` after an order, an external cart edit, or an uncertain mutation. Treat old history events as snapshots. The latest history page projects a stale checkout as `INVALIDATED` with a null current preview while retaining the original receipt. Enable consent for the current history preview while it is unexpired and matches the latest known cart ID and version. The backend still revalidates the full checkout snapshot at placement.

On stream loss or browser refresh, poll message recovery by the original UUID. Replace any provisional trace with the settled receipt in index order and deduplicate by `ChatFrame.id`. If the message is absent after a lost submission response, resend the original POST with the same UUID and body. The durable claim deduplicates that race. A settled POST replay returns the full stored receipt with stable IDs. A changed body returns `MESSAGE_CONFLICT`. Recovery works per message and needs no `Last-Event-ID` cursor.

A stream that closes before `done` leaves browser delivery uncertain. Accepted work can settle after disconnection. A process crash can lose provisional frames. At lease expiry, recovery can return an interruption receipt. For `PLACEMENT_UNCERTAIN`, send a deliberate new message with `action: {type:"recover",preview_id}` using `recovery_preview_id` from history. This uses the original authorized checkout and can return the same owned order. `RENEW_APPROVALS` requires a fresh preview and both renewed approvals.

Poll on `TURN_IN_PROGRESS`. For `503 CHAT_BUSY`, respect `Retry-After: 2` and retry the same pending request. Retry a settled provider issue using an intentional new message when ready. For `MUTATION_UNCERTAIN`, refresh cart or order state before another write. For `APPROVAL_MISMATCH`, `PREVIEW_STALE` and `PREVIEW_EXPIRED`, refresh the conversation and request a new preview as needed. If final placement stays uncertain, the account-wide hold ends at its original expiry. Use the original conversation for recovery and another conversation for a new shopping task after expiry.

Use type-only imports of `ChatFrame`, `ChatTurn`, `ConversationHistory` and `ConversationList` from `shared/chat.ts` and `GenieEvent`, `GenieAction` and `PreviewDisplay` from `shared/genie.ts`. A separately built web package can mirror the exact DTOs and strict input schema. Prisma records and raw credentials stay in server code.

## P4-B provider integration

The direct adapter implements `GenieProvider.step` with `ai@7.1.16` and `@ai-sdk/google@4.0.147`. `beginTurn` is optional for providers. Gemini uses it to keep function-call metadata in memory within one turn. The adapter retries the same HTTP generation up to twice after transient 429 or 503 responses, within a shared 20-second provider-step cap and 45-second turn cap. It honors server-provided cooldowns and stops on explicit exhausted quota. A timeout or transient unavailability after a completed discovery read can render its authoritative results directly, with usage still recorded. Safe errors include `PROVIDER_AUTH`, `PROVIDER_MODEL`, `PROVIDER_RATE_LIMIT`, `PROVIDER_QUOTA_EXHAUSTED`, `PROVIDER_UNAVAILABLE`, `PROVIDER_TIMEOUT` and `PROVIDER_INVALID_RESPONSE`. A caller can start a new read after a recoverable provider failure. Follow the existing operation receipt and recovery rules for an uncertain write. [Vercel AI SDK Google provider](https://ai-sdk.dev/providers/ai-sdk-providers/google)

Put the Gemini API key in ignored `.env.local` locally or the host's secret environment as `GOOGLE_GENERATIVE_AI_API_KEY`. Set `GENIE_MODEL_ID` to select the model for that environment. [Gemini API key setup](https://aistudio.google.com/docs/api-key)

## Group ordering API (P13-A)

All group routes require an authenticated **account** session cookie (`authenticateAccount`). Evaluation bearer tokens are rejected with `401 UNAUTHENTICATED`. Writes require `X-Twiggy-CSRF: 1` and exact `Origin` when present. All schemas live in `shared/group.ts` and are strict objects.

| Endpoint | Request JSON | Success | Key errors |
|---|---|---|---|
| `POST /api/groups` | `{restaurant_id,name?,budget?}` | `201 GroupSnapshot` | `400 INVALID_INPUT`, `404 NOT_FOUND`, `409 CLOSED`, `409 GROUP_LIMIT_REACHED` |
| `GET /api/groups?limit=20` | — | `200 {groups: GroupSummary[]}` | `400 INVALID_INPUT` |
| `GET /api/groups/:id` | — | `200 GroupSnapshot` | `400 INVALID_INPUT`, `404 NOT_FOUND` |
| `POST /api/groups/:id/invitations` | `{}` | `201 {invitation,token}` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED` |
| `POST /api/groups/:id/invitations/revoke` | `{invitation_id?}` | `200 {group_id,revision,revoked_count}` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED` |
| `POST /api/groups/join` | `{token}` | `200 GroupSnapshot` | `400 INVALID_INPUT`, `403 FORBIDDEN` (removed), `404 NOT_FOUND` (invalid/expired/revoked/cancelled), `409 GROUP_FULL` |
| `POST /api/groups/:id/leave` | `{}` | `200 {group_id,status:"LEFT",revision}` | `404 NOT_FOUND`, `409 HOST_CANNOT_LEAVE`, `409 GROUP_CLOSED` |
| `POST /api/groups/:id/members/:memberId/remove` | `{}` | `200 GroupSnapshot` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED`, `409 INVALID_INPUT` |
| `POST /api/groups/:id/cancel` | `{}` | `200 GroupSnapshot` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED` |

DTOs use explicit privacy allowlists (no email, password hash, address, coordinates, diet, allergens, or tokens outside issuance). Raw invitation tokens are returned once on issuance and shared via URL fragment (`/groups/join#<token>`). [Full architecture and P13-B/C contracts](GROUP_ORDERING.md)

### Group basket API (P13-B)

All basket routes require an authenticated **account** session cookie (`authenticateAccount`). Writes enforce `X-Twiggy-CSRF: 1` and exact `Origin` when present. Schemas live in `shared/group.ts`.

| Endpoint | Request JSON / Query | Success | Key errors |
|---|---|---|---|
| `GET /api/groups/:id/basket` | — | `200 GroupBasketSnapshot` | `400 INVALID_INPUT`, `404 NOT_FOUND` |
| `GET /api/groups/:id/menu` | — | `200 {restaurant,dishes}` (active member, caller diet/allergens, no `OUTSIDE_CITY`) | `400 INVALID_INPUT`, `404 NOT_FOUND` |
| `POST /api/groups/:id/basket/items` | `{dish_id,quantity,expected_revision?}` | `200 GroupBasketSnapshot` | `409 GROUP_CLOSED`/`REVISION_CONFLICT`/`BASKET_LIMIT_REACHED`/`CLOSED`, `422 MENU_MISMATCH`/`DIET_CONFLICT`/`ALLERGEN_CONFLICT`/`ALLERGEN_UNKNOWN`/`BUDGET_EXCEEDED` |
| `PATCH /api/groups/:id/basket/items/:dishId` | `{quantity,expected_revision?}` (`0` removes) | `200 GroupBasketSnapshot` | `404 NOT_FOUND`, `409 GROUP_CLOSED`/`REVISION_CONFLICT`, `422` policy/budget |
| `DELETE /api/groups/:id/basket/items/:dishId` | `?expected_revision=N` (optional) | `200 GroupBasketSnapshot` | `404 NOT_FOUND`, `409 GROUP_CLOSED`/`REVISION_CONFLICT` |
| `POST /api/groups/:id/basket/clear` | `{expected_revision?}` | `200 GroupBasketSnapshot` | `409 GROUP_CLOSED`/`REVISION_CONFLICT` |

### Group checkout, tracking & SSE API (P13-C)

All routes require an authenticated **account** session cookie (`authenticateAccount`). Writes enforce `X-Twiggy-CSRF: 1` and exact `Origin` when present. Schemas live in `shared/group.ts`.

| Endpoint | Request JSON | Success | Key errors |
|---|---|---|---|
| `POST /api/groups/:id/preview` | `{}` | `200 GroupPreviewSnapshot` (host-only, includes `address` & `confirmation_id`) | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 EMPTY_CART`/`CLOSED`/`GROUP_CLOSED`, `422 OUTSIDE_CITY`/`ADDRESS_REQUIRED`/`NEEDS_ATTENTION`/`BUDGET_EXCEEDED` |
| `POST /api/groups/:id/checkout` | `{confirmation_id}` | `201 GroupOrderSnapshot` (or `202 CONFIRMATION_REQUIRED` for stage 1 > ₹2,000) | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 PREVIEW_USED` (with `details.order_id` on final replay)/`PREVIEW_EXPIRED`/`PREVIEW_STALE`/`GROUP_CLOSED` |
| `GET /api/groups/:id/order` | — | `200 GroupOrderSnapshot` (`address` omitted for non-host participants) | `404 NOT_FOUND` |
| `POST /api/groups/:id/order/cancel` | — | `200 GroupOrderSnapshot` (host-only; reuses `cancelOrder`) | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 CANNOT_CANCEL` |
| `GET /api/groups/:id/events` | — | `200 text/event-stream` (`groupStreamFrame`: `snapshot`/`updated`) | `401 UNAUTHENTICATED`, `403 CSRF_REJECTED`, `404 NOT_FOUND`, `429 RATE_LIMITED`, `503 STREAM_BUSY` or `SERVICE_UNAVAILABLE` during drain |

Group checkout rechecks both the confirmation and group session deadlines after validation and lock acquisition, before issuing a challenge or placing an order. The second stage shares the original expiry. A consumed final confirmation still reports the existing owned order on replay after expiry.

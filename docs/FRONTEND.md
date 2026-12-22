# P5 frontend integration — contract and anti-hallucination guide
22 Dec 2026 | Source snapshot: P4-M status in uploaded Twiggy-Genie-main.zip. Revalidate against synchronized main before coding. This is a UI integration plan, not a contract amendment. The actual route handlers, shared schemas and docs/CONTRACTS.md win.

## Scope / ownership
Antigravity owns web/ only under AGENTS.md; Codex owns root config/backend/shared/evals. Coordinate separate approved integration changes if serving the built frontend or proxying same-origin API requires edits outside web/. No framework migration or dependency changes outside ownership. Proposed minimal stack: React + TypeScript + Vite, CSS variables and reusable components, small icon library; owner approves dependency choices. Prefer simple and typed over heavy animation packages. No frontend implementation in this handoff.
P4 merged according to supplied status, but hosted Genie migration/smoke, public deployment and M6 remain pending. Use locally migrated disposable dev/test database for full-stack tests; never modify hosted DB without approval. No mock fallback that masks backend failure. A clearly labelled development-only fixture mode may be used for visual review; cannot appear in real submission or acceptance evidence.

## Local build and serving

Install dependencies with `npm ci` at the root and `npm ci --prefix web`. The web TypeScript build and runtime event validation both use the root shared schemas. Run `npm --prefix web run build` to emit `web/dist`. Vite dev and preview can proxy `/api` and `/health` to the local Express listener selected by `VITE_API_PROXY`. Set Express `APP_ORIGIN` to the exact browser origin. The production bundle uses relative API URLs, so serving it requires same-origin routing for `/api`. The existing MCP listener still serves Genie and the competition client. [Verified local setup](TESTING.md#p5-r-independent-frontend-review)

## Authoritative files
- server/app.ts and server/genie/chat.ts (routes and auth)
- shared/http.ts (profile/auth validation), shared/commerce.ts, shared/mcp.ts (commerce shapes)
- shared/chat.ts and shared/genie.ts (chat DTO, actions and event union)
- server/domain/policy.ts (server constraints/allergen normalization)
- docs/CONTRACTS.md, docs/CASES.md, docs/TESTING.md (behavior/verification)
Use type-only imports where appropriate; never bundle backend modules/secrets into browser. If separately built package mirrors schemas, test parity against actual shared definitions and document. No fake response fields or implementation shortcuts.

## Auth & commerce transport
Use same-origin fetch, server session cookie, JSON where required, X-Twiggy-CSRF: 1 for browser writes including auth. Do not store session bearer in localStorage; evaluation token endpoint is not normal user login. 204 success has no JSON body. Errors use {error:{code,message,details?}}. Treat foreign and missing 404 identically. No real payments/delivery.
| UI | Current real endpoint |
|---|---|
| Signup/login/logout | POST /api/auth/signup, /login, /logout (full prefix /api/auth on each) |
| Load/edit profile | GET /api/me; PATCH /api/me/profile |
| Explore | GET /api/restaurants; GET /api/restaurants/:id/menu |
| Current cart | GET /api/cart |
| Create/list conversations | POST /api/genie/conversations with {}; GET /api/genie/conversations |
| Conversation history | GET /api/genie/conversations/:id |
| Chat / typed action | POST /api/genie/conversations/:id/messages |
| Recover receipt | GET /api/genie/conversations/:id/messages/:message_id |
| Track known owned order | GET /api/orders/:id |

Manual commerce REST writes exist (see CONTRACTS), but default in Genie workspace is send explicit typed actions through chat so task constraints and consent use the same MCP path. Explore actions can create/use active conversation. Do not invoke direct POST /api/orders from Genie UI. Cross-conversation/external cart edits require refreshed state and stale preview handling. If direct manual commerce is proposed, get owner approval for exact integration and preserve server enforcement.

Profile cities: Bengaluru, Mumbai, Delhi, Hyderabad, Pune, Chennai. Diet enum veg/jain/eggetarian/nonveg. Known allergens: peanut, tree_nut, shellfish, egg, dairy, soy, gluten. Validate budget as nonnegative whole INR; optional profile budget/address; account checkout needs saved address. Use server aliases/normalization. Do not add unsupported options. Address and coordinates may be cleared as documented. Catalogue labels cannot guarantee absence of cross-contact.

## Chat submission & typed controls
Construct UUID once using crypto.randomUUID per intentional submission. Keep original text/body until settled; limit 2000 chars. Use exactly one of action or reply_to. All action payloads require text and message_id. Examples (IDs illustrative placeholders, not real catalogue):
- Add button: action {type:"add",args:{dish_id,restaurant_id,quantity:1}} from real suggestion. No fabricated IDs or arbitrary budget override.
- Set quantity/remove: action {type:"edit",args:{action:"set_quantity",dish_id,quantity}} absolute, 0 removes; valid 1–99 otherwise. Clear requires explicit intent: action {type:"edit",args:{action:"clear"}}. Replace requires explicit same-restaurant item pair and real quantity.
- Review: action {type:"preview"}, text "Review my order."
- Consent: action {type:"consent",preview_id,prompt_id,stage}, text "Confirm." or "Reject." as documented. Free-text replies use reply_to with same IDs and stage, not both fields.
- Cancel known order: action {type:"cancel",args:{order_id}} with explicit text.
- Recovery: action {type:"recover",preview_id} only after correct uncertain-placement state and actual recovery_preview_id.
Use typed constraints action only where approved by current schema/handler, and distinguish conversation constraints from saved profile. Never loosen saved restrictions or explicit purchase ceiling silently. Do not optimistically claim write success; update from emitted or refreshed authoritative state.

## Streaming + state
POST streaming fetch (not EventSource). Check HTTP status and content type first; UTF-8 decoder handles chunks, records separated by blank lines, heartbeat comments ignored. Validate ChatFrame; dedup by frame.id and reconcile index order per message. Track pending UUID and actual payload. No token-by-token animation pretending model streams text; assistant text arrives intact after settlement. Map every actual event:
| type | UI |
|---|---|
| turn_started | pending turn |
| tool_started | running trace row (name, call_id, allowlisted input) |
| tool | complete/rejected/uncertain row + duration_ms + optional safe summaries; pair within message |
| assistant | text |
| clarification | question, await answer |
| suggestions | <=3 real dish cards: id, restaurant_id, restaurant_name, name, price, eta_minutes |
| cart | latest real cart snapshot |
| preview | stage 1 card |
| high_value_approval | distinct stage 2 card |
| order | owned order receipt/tracking |
| error | meaningful rejected vs uncertain state |
| usage | optional actual diagnostics, omit absent counters |
| done | durable completion, settle pending state |
Do not fabricate progress steps. Supported MCP names: search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order, cancel_order, edit_cart (supplemental). Display only events actually returned. Legacy receipts may lack call_id/start. Treat model text and catalogue as untrusted; render safely, no raw HTML/command execution. Keep secrets/opaque commerce confirmation IDs out of browser, prompts and traces.

Load profile and cart on auth, conversation list with opaque cursor, history with next_before and ordered turns. Derive conversation label from first available user message, if not loaded use date/neutral label (no invented title field). Old events are historical snapshots; never let replay overwrite latest cart state or trigger mutations. Cart is account-wide; refresh upon order, external edit, uncertain mutation and conversation switch. Avoid requests/races when switching conversations; scope cache to authenticated user; clear on logout/switch.

## Consent / failure recovery
PreviewDisplay contains public preview_id/prompt_id/approval_step, cart, address, simulated, expires_at, confirmations_required. Approval UI active only for current unexpired preview matching latest known cart id/version; backend revalidates everything. Phase AWAITING_FIRST or AWAITING_SECOND corresponds to the currently active prompt. New user message and UUID per approval; stage 2 requires separate explicit click/message and newly returned prompt. Never auto-submit on render, replay, retry, timer or old message. No direct confirmation_id exposure.
- Before done + stream loss: poll GET receipt for original UUID; 202 Retry-After:2; settled 200 replaces provisional events. If absent after lost submission, retry original POST with same UUID/body. Never regenerate ID for same request. Different body conflicts.
- TURN_IN_PROGRESS: poll; CHAT_BUSY 503 respect Retry-After and retry same attempt. MESSAGE_CONFLICT: stop and reconcile. MUTATION_UNCERTAIN: refresh authoritative state before another write.
- PLACEMENT_UNCERTAIN: original conversation + deliberate recover with recovery_preview_id; never duplicate purchase. RENEW_APPROVALS: new preview and renewed stages. APPROVAL_MISMATCH/PREVIEW_EXPIRED/PREVIEW_STALE: refresh and request fresh review. No automatic acceptance.
- CART_CONFLICT: explain and ask user before changing restaurant. ADDRESS_REQUIRED: edit profile then fresh preview. DIET_CONFLICT/ALLERGEN_CONFLICT/ALLERGEN_UNKNOWN/BUDGET_EXCEEDED/CLOSED: show rejected status/appropriate remediation, no bypass. Rate limit/auth/error display must be real, not a false order success.

## Mockup corrections (mandatory)
| Appears in visual reference | Actual implementation rule |
|---|---|
| rank_options tool / fixed tool timings | Not a tool; use actual emitted names, outcomes and durations. |
| Restaurant names, dosa prices, review counts, images, rating, ETA ranges | Example art only. Chat suggestions have no rating/review count/photo; render supplied fields only. Explore rating exists but no review count or photo URL. Exact ETA from response, labelled simulated. Don’t invent “best match” ranking. |
| Estimated delivery ₹35, handling fees, conflicting mobile basket ₹300 / ₹140 x 2 | No fees/tax in current backend. Use cart.total and line_total. Show ₹280 for 2 x ₹140 only when that actual DTO is returned. Budget remaining always server-consistent. |
| No peanuts chip | Label as user's exclusion / catalogue-label filter, not safety guarantee; show cross-contact caveat in relevant places. |
| Attachment, notification icons, global order list, live order events | Omit unless real contracts verified and scope approved; GET /api/orders and order SSE are proposed, not implemented in snapshot. Tracking by owned ID can poll GET /api/orders/:id. |
| Order on the way headline while preparing | State copy must match actual server status. Never invent delivery timestamp or driver. |
| Device chrome and background decorative shapes | App design only; don't render fake device status bar or entire reference images. |
| User avatar A and sample conversation history | Derive from real session and real owned data; no canned content. |

## Voice ordering bonus (P11-A)
- **Files:** `web/src/voice/speech.ts` (typed browser API wrappers, feature detection, transcript merging, error mapping, voice selection, safe speech text builder, `SpeechRecognitionController`, `SpeechSynthesisController`, `createVoiceCoordinator`) and `web/src/voice/useVoiceControls.ts` (React lifecycle hook).
- **Composer integration (`ChatComposer.tsx`):** Mic toggle button (44×44 touch target, idle / starting / listening / processing / unsupported states), compact `en-IN` / `hi-IN` selector, optional `Auto-read` toggle (off by default), inline status/error/privacy messaging, and full keyboard/text fallback.
- **Message read-aloud (`ChatMessage.tsx`):** Explicit `Read aloud` / `Stop` button on settled responses with speakable content. Provisional streaming frames are never spoken.
- **Safety boundaries:** Transcripts never auto-submit; manual edits abort active dictation; recognition and synthesis are mutually exclusive; both stop on submission, conversation switch, logout/session expiry, and unmount. No audio is uploaded or stored by Twiggy.
- **Compatibility:** Recognition and synthesis are detected independently. Browser speech recognition may rely on vendor services and requires HTTPS outside localhost. Hinglish recognition is best-effort via the selected locale.


## Group ordering frontend (P13-D)
- **Navigation:** `Group orders` (`Users` icon) in `Sidebar.tsx` (desktop sidebar + mobile drawer). Separate shopping context from personal cart and Genie chat.
- **Invitation deep-link:** `/groups/join#<token>` parsed by `parseInvitationFragment`, fragment immediately stripped via `history.replaceState(null, '', '/')`, held strictly in React memory across login/signup, and redeemed only on explicit **Join group** click. Production hosting must serve `web/dist/index.html` for `/groups/join`.
- **Group-scoped menu:** Uses `GET /api/groups/:id/menu` so cross-city participants can browse the group restaurant under their own diet and allergen exclusions.
- **Live sync:** `GroupStreamManager` (`web/src/api/group-stream.ts`) opens one SSE stream per active group workspace, coalesces burst refreshes, resets retry budget on healthy 2-minute lifetime rollovers, and closes on group switch, logout, account switch, `401`, `403`, or `404`.
- **Checkout:** Host-only preview (`POST /api/groups/:id/preview`), in-memory confirmation credentials only, separate deliberate clicks for stage 1 and stage 2 above `₹2,000`, and conservative `PREVIEW_USED` / uncertain-response recovery.

## Contextual welcome (P14-A)
- **Files:** `web/src/components/chat/WelcomeView.tsx`, `web/src/api/client.ts` (`genieApi.getContext`), `web/src/types/contracts.ts`, `web/src/App.tsx`, `web/src/styles/components.css`.
- **Behavior:** Loads `GET /api/genie/context` on authenticated bootstrap, profile city change, and stale welcome return (> 10 min). Ignores stale responses and clears state on logout. No continuous polling.
- **Presentation:** Compact Genie Street greeting, saved city, optional weather badge (`24°C · Rainy`), and visible `Open-Meteo · CC BY 4.0` attribution link shown **only** when `weather_status === 'available'`. Hides weather and attribution completely when disabled or unavailable with no error banners or fake temperatures.
- **Interaction:** Contextual quick-craving cards submit via the normal chat flow only on explicit click (never auto-submits, adds to cart, or places orders).

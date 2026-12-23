# Twiggy Genie — Conversational Personality & Response Contract

This document defines the runtime response contract for Genie across English, Roman Hinglish, and Devanagari Hindi. It reflects the actual implementation in `server/genie/service.ts`, `server/genie/language.ts`, `server/genie/actions.ts`, `server/genie/prompt.ts`, and `web/src/App.tsx`.

## 1. Guiding Principle
**The LLM understands. The host validates and authorizes. MCP executes. Verified results determine what Genie says and displays.**

No extra LLM calls are introduced for prose paraphrasing or template rewriting.

## 2. Personality & Tone
- **Warm, approachable, concise** — sounds like a knowledgeable food companion, never robotic or overly verbose.
- **Language-matched automatically** from the user's message via `detectResponseLanguage()` (`server/genie/language.ts`):
  - English → natural English (`en`)
  - Roman Hinglish → natural Roman Hinglish (`hinglish`)
  - Devanagari Hindi → natural Devanagari Hindi (`hi`)
- Language is never inferred from user name, email, or city. Users may switch languages freely across turns without losing active task constraints.
- The voice selector (`EN · English (India)` / `HI · Hindi`) controls browser speech recognition and read-aloud only.

## 3. Separation of Prose, Structured Cards, and Activity Traces
| Surface | Responsibility |
|---|---|
| **Assistant prose** (`assistant` event) | Natural 1–2 sentence context-aware intro, mutation acknowledgement, basket recall, dietary explanation, or recovery guidance. **Never** dumps raw dish IDs (`D0001`), restaurant IDs (`R001`), internal error codes (`CART_CONFLICT`, `ADDRESS_REQUIRED`), or line-by-line repetitions of card metadata. |
| **Structured cards** (`suggestions`, `preview`, `cart`, `order`) | Authoritative dish names, restaurants, INR prices, estimated ETAs, Add buttons, checkout approvals, and live status. |
| **Expandable activity** (`Genie's Activity` / `ToolTrace`) | Exact MCP tool names, durations, outcomes, and technical error codes for judges and debugging. |

## 4. Context Continuity & Trusted Reference Resolution
- **Task constraints** (`shared/genie.ts`, persisted in `GenieConversation.constraints`):
  - Hard safety limits (`diet`, `allergens`, `total_limit`, `shopping_budget`) are strictly enforced by `shoppingPolicy()`.
  - Explicit positive craving preferences (`preferred_diet`, e.g., `nonveg` from `"Bhai kuch nonveg khana hai"`) survive refinements such as `"300 ke andar kuch dikhao"` and `"Kuch spicy hai?"` without weakening hard saved restrictions.
  - Task resets (`"Let's start over"`, `"Forget the budget"`) clear only temporary task-local filters — never the basket or saved profile preferences.
- **Alternative food choices** (`alternativeDishTerms` + `normalizeFoodTerm` in `server/genie/language.ts`):
  - Strips shared modifiers (`mein kuch spicy hai?`, `under 300`, `fast delivery`) before splitting `or`/`ya`/`या` so `"Chicken ya mutton mein kuch spicy hai?"` executes two bounded read-only MCP lookups (`chicken` and `mutton`) with shared `min_spice: 3` and active budget filters.
  - Interleaves matched alternatives fairly across recommendation slots and honestly notes when an alternative has no eligible matches (e.g., `mutton`/`fish`/`prawn` in open Bengaluru restaurants).
  - Excludes allergies, negations, exclusions (`except`), mutations, and orders from alternative parsing.
- **Ordinal & contextual selection** (`resolveAction` & `lastSuggestions` in `server/genie/actions.ts`):
  - Scans backward across settled turns for the most recent contextually relevant ordered `suggestions` snapshot — survives non-discovery turns (e.g., basket total queries), but stops immediately at a task reset (`isTaskReset`), an empty discovery result (`suggestions: []`), or a completed `order` event so stale cards cannot be silently selected.
  - Resolves `"add the first one"`, `"add the second dish"`, `"pehla wala add karo"`, `"doosra wala"`, `"the cheaper one"`, and re-validates exact dish identity, eligibility, and price via MCP before proposing a mutation.
- **Contextual quantity modification** (`mutationIntent` + `resolveAction`):
  - Distinguishes absolute quantity changes (`"actually, make it two"`, `"do kar do"`) from incremental additions (`"add one more"`, `"ek aur add karo"`).
  - Targets the unambiguous cart line (single item or named match); clarifies on empty cart or multiple ambiguous items.
- **Mutation acknowledgement** (`describeCartMutation` in `server/genie/actions.ts`):
  - Every settled cart mutation (`add`, `set_quantity`, `replace`, `clear`) emits a grounded, language-matched `assistant` reply with dish name, quantity, and updated total.

## 5. Basket Recall, Checkout Routing & Sync
- **Basket queries** (`basketQuery` in `server/genie/language.ts`): distinguishes contents (`"Maine kya add kiya hai?"` → dish names, quantities, total) from total-only (`"Kitne paise hue?"` → total), always reading authoritative `view_cart` via MCP.
- **Checkout initiation vs approval** (`wantsPreview`, `looksLikeConfirmation`):
  - Natural phrases (`"Chalo order karte hain"`, `"Let's order"`, `"Place my order"`) initiate the trusted `preview_order` flow — never placing an order directly.
  - `"Yes, confirm my order"` without an active preview explains that review is required first (never routes to food discovery or places an order).
  - High-value double confirmation (>₹2,000), stage binding, expiry, stale-preview checks, and conditional-approval rejection remain strictly server-enforced.
- **Frontend basket sync** (`web/src/App.tsx`):
  - Authoritative `cart` events received over SSE immediately update the right-hand basket via `applyAuthoritativeCart()` (guarded by `session.signal`, `activeConvRef`, and monotonic `cartSeqRef` / `cartVersionRef`).
  - Older in-flight `GET /api/cart` responses can never overwrite newer cart state; `settleSubmission()` also refetches after turn settlement.

## 6. Price Direction, Qualitative Cravings, Comparisons & Delivery Experience
- **Price direction** (`shoppingFromText` in `server/genie/language.ts`, filtered in `groundDiscovery()`): supports `above`/`more than`/`se upar`/`se zyada` (`>`), `at least`/`kam se kam` (`>=`), `below`/`less than`/`ke neeche`/`se kam` (`<`), `under`/`up to`/`ke andar`/`tak` (`<=`), `between X and Y`, and `around X` (±20%). New contradictory discovery directions replace prior discovery bounds without clearing explicit `total_limit`. Conflicts with `total_limit` ask for clarification.
- **Ingredient exclusions** (`exclude_ingredients`): task-local soft filter (e.g., `"without rice"`, `"bina chawal"`) matched against dish names with an explicit note that hidden ingredients are not listed in the dataset. Allergen safety stays strictly separate.
- **Advice, comparisons, qualitative cravings & alternatives** (`recommendationAdviceRequest`, `comparisonTerms`, `qualitativeCravingTerms`, `differentFromPrevious`): compare active options with verified facts, fetch both sides of comparisons (`idli` vs `dosa`), map qualitative cravings (`light`/`halka`, `filling`) without inventing nutrition claims, and exclude previously shown dishes when asked for something different.
- **Contextual cart deltas**: `"ek aur daal do"`, `"jo cart me hai use fir se dalo"`, and `"add another"` increment the unambiguous cart line (`delta +1`); `"remove one"` decrements (`delta -1`); `"nahi, total do hi rakho"` sets exact absolute quantity.
- **Delivery ETA & lifecycle notifications** (`DeliveryCelebration.tsx`, `web/src/App.tsx`): `"Kitni der lagegi?"` / `"How long will it take?"` routes to `track_order` MCP tool. Live `PREPARING` and `OUT_FOR_DELIVERY` transitions show non-blocking toasts (+ unread indicator on `Orders`); live `DELIVERED` transitions queue an accessible celebration modal with lightweight CSS confetti (reduced-motion safe, no autoplay audio, account-scoped `localStorage` deduplication so historical orders never replay on login).

## 7. Non-Negotiable Safety Invariants
- Zero fabricated dishes, prices, ETAs, spice levels, allergen guarantees, or order statuses.
- Prompt injection in catalogue text or history cannot authorize mutations.
- No internal dish IDs or raw error strings leak into conversational prose.

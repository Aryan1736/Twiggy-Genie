# Group Ordering Architecture (P13)

Status: **P13-A foundation in progress** on `feat/group-ordering` (branched from synchronized `main` at `02260f67b5d81a9a2bb9e929fa70aeb5fada5848`).

This document defines the complete P13 architecture before implementation. Subsequent stages will build on this foundation sequentially on the same branch:

- **P13-A (this stage):** Architecture, additive database schema, group lifecycle, secure invitations, membership authorization, and initial authenticated REST API.
- **P13-B:** Collaborative basket (`GroupCartItem`) and participant-owned contributions with individual dietary/allergen and budget enforcement.
- **P13-C:** Host-only checkout reusing authoritative commerce policy/pricing/approval/order primitives, plus authenticated group SSE synchronization.
- **P13-D:** Frontend UI under `web/` including URL-fragment invitation redemption, collaborative basket, and live tracking.
- **P13-R:** Independent security and concurrency review.
- **P13-M:** Owner-approved merge.

---

## 1. User journey

1. An authenticated **host** creates a group order for one open restaurant (optionally giving it a short display name and a whole-INR group budget ceiling).
2. The host issues a shareable invitation link containing a 256-bit secret in the URL fragment (`/groups/join#<token>`).
3. Each invited friend signs in with their own Twiggy **account** (no anonymous guests). The client extracts the fragment token, clears it from browser history, and submits `POST /api/groups/join` with the token in the JSON body.
4. *(P13-B)* Each active member adds, edits, or removes only their own dish contributions from the group's single restaurant. Each member's selections are checked against that member's saved diet, allergens, and optional contribution budget, as well as the group budget.
5. *(P13-C)* The host previews the combined group basket. Material edits invalidate the preview. Total ≤ ₹2,000 requires one host approval; total > ₹2,000 requires two distinct host approvals. Checkout creates one immutable simulated order snapshot.
6. *(P13-C/D)* Group members observe status updates via authenticated group SSE without exposing the host's delivery address or other members' private profiles.

---

## 2. Entity relationship diagram

```mermaid
erDiagram
  User ||--o{ GroupOrderSession : hosts
  User ||--o{ GroupMembership : joins
  Restaurant ||--o{ GroupOrderSession : "selected for"
  GroupOrderSession ||--o{ GroupMembership : has
  GroupOrderSession ||--o{ GroupInvitation : issues
  GroupOrderSession ||--o{ GroupCartItem : "P13-B planned"
  GroupMembership ||--o{ GroupCartItem : "P13-B owns"
  Dish ||--o{ GroupCartItem : "P13-B references"
  GroupOrderSession ||--o| Order : "P13-C planned"
```

### P13-A tables (implemented in this stage)

- **`GroupOrderSession`**: `id`, `host_id` (`FK -> User`, `RESTRICT`), `restaurant_id` (`FK -> Restaurant`, `RESTRICT`), `name` (nullable, 1–80 chars), `status` (`OPEN | PLACED | CANCELLED | EXPIRED`), `revision` (`>= 1`), `budget` (nullable, `>= 0` INR integer), `created_at`, `updated_at`, `expires_at` (`> created_at`).
- **`GroupMembership`**: composite PK `(group_id, user_id)`, `group_id` (`FK -> GroupOrderSession`, `CASCADE`), `user_id` (`FK -> User`, `RESTRICT`), `role` (`HOST | PARTICIPANT`), `status` (`ACTIVE | LEFT | REMOVED`), `joined_at`, `left_at` (null iff `ACTIVE`).
  - Partial unique index enforces at most one `HOST` row per group.
  - Check constraint enforces `HOST` must always be `ACTIVE`.
- **`GroupInvitation`**: `id`, `group_id` (`FK -> GroupOrderSession`, `CASCADE`), `token_digest` (unique `CHAR(64)` SHA-256 hex digest), `created_at`, `expires_at` (`> created_at`), `revoked_at` (nullable).

Personal `Cart`, `CartItem`, `CheckoutConfirmation`, `Order`, `OrderItem`, and `OrderEvent` tables remain **unchanged** in P13-A.

### Future tables (deferred)

- **P13-B — `GroupCartItem`**: `(group_id, user_id, dish_id)` composite PK, `restaurant_id` (composite FK matching `GroupOrderSession` and `Dish`), `quantity` (1–99), `updated_at`.
  - Optionally `GroupMembership.contribution_budget Int?` if per-member caps are added beyond profile default budgets.
- **P13-C — `GroupCheckoutConfirmation`** (or additive nullable `group_id` / `group_revision` columns on a dedicated table): binds host user ID, group ID, group revision, canonical group snapshot digest (including participant membership, individual policy revisions, host delivery context, and catalogue `xmin` markers), stage (`1 | 2`), parent digest, expiry (5 minutes), and `consumed_at`.

---

## 3. Configurable product defaults

| Constant | Default | Justification |
|---|---|---|
| `MAX_GROUP_MEMBERS` | `10` | Includes the host; bounds DTO payload size and collaborative lock contention. |
| `MAX_ACTIVE_GROUPS_PER_HOST` | `3` | Limits active group spam per account (counts `OPEN` and unexpired groups). |
| `GROUP_TTL_SECONDS` | `86400` (24 h) | Server-enforced group expiry; stale groups cannot stay open indefinitely. |
| `INVITATION_TTL_SECONDS` | `86400` (24 h) | Capped at `group.expires_at`; rotating invalidates previous active tokens. |
| `GROUP_NAME_MAX_LENGTH` | `80` | Prevents oversized payloads and keeps UI cards readable. |
| `MAX_GROUPS_LIST_LIMIT` | `50` (default `20`) | Bounds `GET /api/groups` responses. |

These are design defaults, not competition requirements. Expiry is always evaluated server-side against the injected `Clock`.

---

## 4. Group lifecycle state machine

```mermaid
stateDiagram-v2
  [*] --> OPEN : Host creates group
  OPEN --> CANCELLED : Host cancels (atomic)
  OPEN --> EXPIRED : Server clock >= expires_at
  OPEN --> PLACED : P13-C host checkout commits
  CANCELLED --> [*]
  EXPIRED --> [*]
  PLACED --> [*]
```

Rules enforced in P13-A:

- Only `OPEN` groups with `expires_at > now` accept membership operations and invitation issuance/rotation.
- When an `OPEN` group is observed with `expires_at <= now` during a write (or read-side projection), its effective status is `EXPIRED`. Write operations persist `status = 'EXPIRED'` and increment `revision` before rejecting the mutation.
- `CANCELLED`, `EXPIRED`, and `PLACED` are terminal and cannot be reopened.
- `PLACED` is reserved in the enum for P13-C; no endpoint transitions to `PLACED` in P13-A.
- `CHECKOUT_PENDING` is intentionally omitted in P13-A because no checkout enforcement exists yet. P13-C can either serialize checkout via the group advisory lock + revision check or add `CHECKOUT_PENDING` when implementing checkout.
- Meaningful mutations advance `revision` by 1 atomically:
  - Group creation starts at `revision = 1`.
  - Issuing/rotating an invitation advances `revision`.
  - Revoking active invitation(s) advances `revision`.
  - Participant joining (or a `LEFT` participant rejoining) advances `revision`.
  - Participant leaving advances `revision`.
  - Host removing a participant advances `revision`.
  - Host cancelling the group advances `revision`.
  - Materializing `OPEN -> EXPIRED` advances `revision`.
  - Idempotent join by an already `ACTIVE` member preserves `revision`.

---

## 5. Invitation security design

- **Entropy and format:** 32 random bytes from `node:crypto.randomBytes(32)` encoded as URL-safe `base64url` (43 characters, 256 bits of entropy), reusing `server/credentials.ts`.
- **Storage:** Only the SHA-256 hex digest (`token_digest`) is stored in PostgreSQL. Raw tokens are never persisted.
- **Exposure:** Raw tokens are returned only once, in the `201` response to `POST /api/groups/:id/invitations`. They never appear in logs, error messages, group snapshots, list endpoints, or analytics.
- **Shareable link format:** `/groups/join#<token>`. Putting the secret in the URL fragment prevents browsers from sending it in the HTTP request line, keeping it out of reverse-proxy/server access logs and `Referer` headers. P13-D reads `window.location.hash`, immediately strips the fragment with `history.replaceState`, and posts `{ token }` in the JSON body to `POST /api/groups/join`.
- **Rotation and revocation:** Issuing a new invitation atomically revokes any previously active (unrevoked, unexpired) invitations for that group. Hosts can also explicitly revoke active invitations via `POST /api/groups/:id/invitations/revoke`.
- **Input validation & enumeration resistance:** Malformed or oversized tokens are rejected with `400 INVALID_INPUT` via strict regex `/^[A-Za-z0-9_-]{43}$/`. Well-formed unknown, revoked, expired, or cancelled-group tokens return a generic `404 NOT_FOUND` (`"Invitation is invalid or expired."`) so attackers cannot probe group IDs or invitation states.
- **Least privilege:** A valid invitation grants only the ability to request membership under the group's rules. It never grants access to the host's personal cart, profile, address, credentials, chat history, or unrelated orders.

---

## 6. Authorization matrix & rejoin policy

All group endpoints require an authenticated **account** session cookie (`auth.authenticateAccount`). Evaluation bearer tokens are rejected with `401 UNAUTHENTICATED`. Cookie-authenticated writes enforce `X-Twiggy-CSRF: 1` and exact `Origin` matching when `Origin` is present.

Identity (`user_id`), role, and membership are always derived server-side from the verified credential and PostgreSQL state. Any client-supplied `user_id`, `host_id`, or `role` is rejected by strict Zod schemas.

| Action | Host | Active Participant | Non-member / Removed / Left |
|---|---|---|---|
| Create group (`POST /api/groups`) | Any authenticated account | Any authenticated account | Any authenticated account |
| List own active groups (`GET /api/groups`) | Own groups only | Joined active groups only | Empty (never discovers others) |
| Read group (`GET /api/groups/:id`) | Allowed | Allowed | `404 NOT_FOUND` |
| Issue / rotate invitation | Allowed | `403 FORBIDDEN` | `404 NOT_FOUND` |
| Revoke invitation(s) | Allowed | `403 FORBIDDEN` | `404 NOT_FOUND` |
| Join via valid invitation | Idempotent `200` | Idempotent `200` | `LEFT` can rejoin; `REMOVED` gets `403 FORBIDDEN` |
| Leave group | `409 HOST_CANNOT_LEAVE` | Allowed | `404 NOT_FOUND` |
| Remove participant | Allowed (not self) | `403 FORBIDDEN` | `404 NOT_FOUND` |
| Cancel group | Allowed (`OPEN` only) | `403 FORBIDDEN` | `404 NOT_FOUND` |
| Checkout *(P13-C)* | Allowed | `403 FORBIDDEN` | `404 NOT_FOUND` |

### Rejoin policy

- **Already `ACTIVE`**: idempotent `200 OK`, no revision change.
- **Previously `LEFT`** (voluntary exit): may rejoin through a currently valid, unrevoked, unexpired invitation if the group is `OPEN` and under `MAX_GROUP_MEMBERS`.
- **Previously `REMOVED`** (host removed them): **denied** with `403 FORBIDDEN`. A removed participant cannot regain access using a stale or re-shared invitation.

---

## 7. Participant privacy boundaries

Group responses use explicit DTO allowlists.

**Exposed in `GroupSnapshot`:**
- `id`, `name`, `status`, `revision`, `budget`, `max_members`, `member_count`, `my_role`, `created_at`, `updated_at`, `expires_at`
- `restaurant`: `{ id, name, city, cuisine, rating, price_band, is_open }` (no description, no coordinates)
- `members[]`: `{ user_id, display_name, role, status, joined_at }` (only `ACTIVE` members)
  - `display_name` is a safe opaque label (`"Host"` for the host, `"Member " + user_id.slice(0, 6).toUpperCase()` for participants) until an explicit user-chosen display name exists.

**Never exposed in group responses:**
- Email addresses
- Password hashes
- Session cookies, bearer tokens, raw invitation tokens, or token digests
- Full personal profile data (city/address/coordinates/saved budget)
- Private dietary preferences or allergy histories
- Host delivery address (even to joined participants)
- Unrelated order history or chat history

In **P13-B**, individual dietary/allergen enforcement will return generic policy errors to the contributor without broadcasting sensitive allergy details to other group members.

---

## 8. Concurrency and lock ordering

Group operations use transaction-scoped PostgreSQL advisory locks:

- **User lock** (existing `withUserWrite`): `pg_advisory_xact_lock(hashtextextended(userId::text, 0))`
- **Group lock** (new `withGroupWrite`): `pg_advisory_xact_lock(hashtextextended('group:' || groupId::text, 1))`

### Canonical global lock order

To prevent deadlocks when an operation touches multiple locks, **every** transaction must acquire locks in this strict order:

1. **User lock(s)** — ascending `user_id` text order.
2. **Group lock** — `group_id`.
3. **Catalogue row `FOR SHARE` locks** — ascending `dish_id` order *(P13-B/P13-C)*.

Operations in P13-A:

- `createGroup`: takes host `user` lock, enforces `MAX_ACTIVE_GROUPS_PER_HOST`, validates open restaurant, creates `GroupOrderSession` + `GroupMembership (HOST, ACTIVE)` atomically.
- `issueInvitation`, `revokeInvitations`, `cancelGroup`, `removeMember`, `leaveGroup`: take `group` lock, re-read group status/expiry/caller membership inside the transaction, apply atomic change + revision increment.
- `joinGroup`: looks up `GroupInvitation` by `token_digest` to resolve `group_id` (read-only), then takes `group` lock and **re-reads and re-validates** the invitation, group status, expiry, member count, and existing membership before mutating. If the invitation was revoked or the group was cancelled/expired/filled while waiting for the lock, the transaction rejects cleanly.

Database constraints (`UNIQUE`, `PRIMARY KEY`, partial unique index on `HOST`, `CHECK` constraints) remain the final backstop.

---

## 9. API contracts (P13-A)

Base prefix: `/api/groups`. All routes require an authenticated `account` session cookie. Writes require `X-Twiggy-CSRF: 1` and exact `Origin` when present.

| Method & Path | Request Body | Success Response | Key Errors |
|---|---|---|---|
| `POST /api/groups` | `{ restaurant_id, name?, budget? }` | `201 GroupSnapshot` | `400 INVALID_INPUT`, `404 NOT_FOUND` (restaurant), `409 CLOSED`, `409 GROUP_LIMIT_REACHED` |
| `GET /api/groups?limit=20` | — | `200 { groups: GroupSummary[] }` | `400 INVALID_INPUT` |
| `GET /api/groups/:id` | — | `200 GroupSnapshot` | `400 INVALID_INPUT`, `404 NOT_FOUND` |
| `POST /api/groups/:id/invitations` | `{}` | `201 { invitation, token }` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED` |
| `POST /api/groups/:id/invitations/revoke` | `{ invitation_id? }` | `200 { group_id, revision, revoked_count }` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED` |
| `POST /api/groups/join` | `{ token }` | `200 GroupSnapshot` | `400 INVALID_INPUT`, `403 FORBIDDEN` (removed), `404 NOT_FOUND` (invalid/expired/revoked/cancelled), `409 GROUP_FULL` |
| `POST /api/groups/:id/leave` | `{}` | `200 { group_id, status: "LEFT", revision }` | `404 NOT_FOUND`, `409 HOST_CANNOT_LEAVE`, `409 GROUP_CLOSED` |
| `POST /api/groups/:id/members/:memberId/remove` | `{}` | `200 GroupSnapshot` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED`, `409 INVALID_INPUT` (cannot remove host) |
| `POST /api/groups/:id/cancel` | `{}` | `200 GroupSnapshot` | `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GROUP_CLOSED` |

---

## 10. Future collaborative basket design (P13-B contract)

- Each active member can add/update/remove **only their own** `GroupCartItem` lines for the group's single `restaurant_id`.
- Individual diet and allergen restrictions apply to **that member's own contributions** (not automatically merged into a single group-wide restriction unless the host explicitly opts into one in a later iteration).
- Metadata-based allergen filtering **cannot guarantee** absence of cross-contact.
- Each contribution mutation acquires `withGroupWrite`, validates the contributor's current profile, restaurant open state, quantity (`1–99`), optional member contribution budget, and combined group `budget`, then atomically writes the line and increments `group.revision`.
- Removing a member or a member leaving removes their pending `GroupCartItem` rows in the same transaction and advances `group.revision`.
- Proposed P13-B endpoints:
  - `GET /api/groups/:id/basket`
  - `POST /api/groups/:id/basket/items`
  - `PATCH /api/groups/:id/basket/items/:dishId`
  - `DELETE /api/groups/:id/basket/items/:dishId`

---

## 11. Future checkout & SSE strategy (P13-C contract)

**Do NOT implement a second weaker checkout engine and do NOT copy a group basket into the host's personal cart.**

Copying into the host's personal cart would corrupt the host's independent personal cart, lose per-member attribution and individual dietary validation, and break concurrent personal checkout.

Instead, P13-C will extract shared, pure checkout helpers from `server/commerce/checkout.ts` (snapshot hashing, catalogue `xmin` `FOR SHARE` locking, confirmation credential minting/window checks, high-value two-stage approval logic, and order creation with immutable `OrderItem` snapshots):

- Host-only checkout preview (`POST /api/groups/:id/preview`) and placement (`POST /api/groups/:id/checkout`).
- Snapshot digest binds: `host_id`, host `profile_revision` and delivery address, `group_id`, `group.revision`, active membership list, every contributor's `profile_revision` and dietary policy, group `budget`, line items with contributor IDs, current catalogue prices, and `xmin` row versions.
- Revalidates every contributor's current restrictions, membership status, restaurant open state, and combined total before issuing/consuming confirmation.
- Single host approval at or below ₹2,000; two distinct host approvals above ₹2,000 (5-minute expiry from original preview).
- Participants cannot preview or approve checkout.
- Any material group change (join/leave/remove/item edit/budget edit/contributor profile change) invalidates an outstanding preview.
- Atomic commit creates one `Order` with immutable `OrderItem` rows, marks `GroupOrderSession.status = 'PLACED'`, and leaves every member's personal cart untouched.
- **Group SSE (`GET /api/groups/:id/events`):** authenticated active-member stream reusing the existing order-events safety pattern (per-user and global stream caps, periodic auth/membership re-verification, `Cache-Control: no-store, no-transform`, `X-Accel-Buffering: no`, 10 s heartbeats, bounded lifetime). Emits `group_snapshot`, `member_changed`, `basket_updated`, `group_status`, and minimal order status without exposing the host's address or private profiles.

---

## 12. Threat model

| Threat | Mitigation |
|---|---|
| Invitation token leakage in logs / Referer | URL fragment transport (`/groups/join#<token>`), POST body redemption, SHA-256 digest storage only, never logged or returned in GETs. |
| Token brute-force / enumeration | 256-bit CSPRNG entropy, strict regex, generic `404` on unknown/revoked/expired/cancelled tokens, route rate limiting. |
| Privilege escalation (participant -> host) | Role derived from `GroupMembership` inside DB transaction; strict Zod rejects `role`/`host_id`/`user_id`; partial unique index enforces single `HOST`. |
| Removed participant rejoining via stale link | `REMOVED` status explicitly blocks redemption with `403` inside group lock. |
| Concurrent join overflow / duplicate rows | `withGroupWrite` advisory lock + PK `(group_id, user_id)` + capacity re-check under lock. |
| CSRF on cookie-authenticated mutations | Existing `X-Twiggy-CSRF: 1` + exact `Origin` check applied to all group writes. |
| Personal cart or profile data leak | Allowlisted DTOs omit email, address, diet, allergens, tokens; personal cart tables untouched. |
| Cross-restaurant / closed-restaurant poisoning | Group creation validates restaurant existence and `is_open = true`; `onDelete: Restrict` protects references. |
| Evaluation token abuse on group routes | Group routes require `authenticateAccount` (real accounts only). |

---

## 13. Explicit non-goals

- No real payment processing or payment splitting.
- No anonymous guest checkout.
- No cross-restaurant collaborative baskets.
- No automatic checkout.
- No transfer of host ownership in the MVP.
- No public group discovery/listing.
- No changes to mandatory competition MCP tool schemas.
- No collaborative basket mutations, group checkout, group SSE, or frontend in P13-A.


---

## 14. P13-B Collaborative Basket Implementation

Status: **Implemented and verified on `feat/group-ordering`** (pending owner review and commit).

### Schema (`20261222140000_group_ordering_basket`)

- Added unique index `GroupOrderSession_id_restaurant_id_key` on `(id, restaurant_id)`.
- Added `GroupCartItem`:
  - Composite PK `(group_id, user_id, dish_id)`.
  - `restaurant_id`, `quantity` (`CHECK (quantity >= 1 AND quantity <= 99)`), `created_at`, `updated_at`.
  - Composite FK `(group_id, restaurant_id) -> GroupOrderSession(id, restaurant_id)` (`ON DELETE CASCADE`, `ON UPDATE RESTRICT`) guarantees dish restaurant matches group restaurant.
  - Composite FK `(group_id, user_id) -> GroupMembership(group_id, user_id)` (`ON DELETE CASCADE`, `ON UPDATE RESTRICT`) guarantees contributor belongs to the group.
  - Composite FK `(dish_id, restaurant_id) -> Dish(id, restaurant_id)` (`ON DELETE RESTRICT`, `ON UPDATE RESTRICT`) guarantees valid dish belonging to that restaurant.
  - Current catalogue prices are never duplicated into mutable contribution records.

### Ownership, bounds and policy

- Multiple members may contribute the same dish independently; `GroupBasketSnapshot` exposes both individual `items[]` (with `user_id` ownership and `can_edit`) and `aggregated_items[]`.
- Hosts **cannot** edit another member's contributions; members manage only their own rows.
- Bounds: `MAX_GROUP_BASKET_ITEMS = 50`, `MAX_MEMBER_BASKET_ITEMS = 20`, `maxCartQuantity = 99`.
- Individual policy reuses `dietAllows`, `canonicalAllergen`, `isKnownAllergen`, and `reviewTotal` from `server/domain/policy.ts`. Does **not** apply `OUTSIDE_CITY` to participants because the host chooses the group delivery restaurant.
- Metadata-based allergen filtering cannot guarantee absence of cross-contact or undocumented ingredients.
- **Individual budget:** each member's saved `profile.budget` caps their combined group contributions (separate from their personal cart). Group budget never overrides an individual cap.
- **Combined group budget:** authoritative `GroupOrderSession.budget` caps total price across all active members using current catalogue prices and safe integer arithmetic.
- **Invalid selections & corrective edits:** removals, quantity reductions, and self-clears remain allowed even when the restaurant closes or another member has an invalid item. `checkout_ready` remains `false` until the group is `OPEN`, non-empty, restaurant open, within group budget, and zero member warnings exist.
- **Privacy masking:** callers see exact issue codes/messages only for their own contributions and their own `my_summary.budget`. Other members' invalid items show generic `NEEDS_ATTENTION` without exposing diets, allergens, or personal budgets.

### Locking, revision and retry semantics

- Basket mutations use `withUserAndGroupWrite(db, userId, groupId, ...)` in `server/group/transaction.ts` (**user lock first → group lock second → catalogue `FOR SHARE` locks in ascending `dish_id` order**), preventing races with `updateProfile`, concurrent budget updates, membership termination, and cancellation.
- Meaningful mutations increment `GroupOrderSession.revision`; no-op updates (`quantity === prior`, empty clear) preserve it.
- Optional `expected_revision` returns `409 REVISION_CONFLICT` with `details.current_revision` when stale.
- Prefer absolute `PATCH /api/groups/:id/basket/items/:dishId` for retry-sensitive frontend edits; `POST /api/groups/:id/basket/items` is an increment and is not inherently idempotent across blind retries.
- `leaveGroup` and `removeMember` atomically delete the departing/removed member's `GroupCartItem` rows before advancing `revision`. Rejoining (`LEFT -> ACTIVE`) does not restore deleted contributions.
- `assessGroupBasketForCheckout(tx, groupId, now)` in `server/group/basket.ts` provides the internal validated snapshot (including `participant_profile_revisions`) for P13-C without creating confirmations, orders, or modifying personal carts.


---

## 15. P13-C Secure Group Checkout, Shared Order Lifecycle & Authenticated SSE

Status: **In progress on `feat/group-ordering`**.

### Schema (`20261222150000_group_ordering_checkout`)

- `Order` gains optional unique `group_id` (`FK -> GroupOrderSession`, `RESTRICT`). Personal-order columns (`cart_id`, `cart_version`, `confirmation_digest`) become nullable with SQL check `Order_source_check`:
  - Personal order: `group_id IS NULL` and `cart_id`, `cart_version`, `confirmation_digest` all `NOT NULL`.
  - Group order: `group_id IS NOT NULL` and `cart_id`, `cart_version`, `confirmation_digest` all `NULL`.
- `GroupCheckoutConfirmation`: digest PK (`CHAR(64)`), `group_id`, `host_id`, `group_revision`, `snapshot` digest, `stage` (`1 | 2`), unique `parent_digest`, `created_at`, `expires_at`, `consumed_at`, unique `order_id`. Only SHA-256 digests are persisted.
- `GroupOrderContribution`: immutable attribution snapshot `(order_id, user_id, dish_id)` with `dish_name`, `quantity`, `unit_price`, and opaque `display_label` (zero PII). Protected by a PostgreSQL `BEFORE UPDATE` trigger blocking edits.
- Aggregate `OrderItem.quantity` equals the exact sum of `GroupOrderContribution.quantity` per `dish_id` (capped only by PostgreSQL `INTEGER`, so multiple members contributing the same dish can safely exceed the per-member limit of 99).
- After placement, pending `GroupCartItem` rows are cleared atomically; historical attribution lives exclusively in `GroupOrderContribution`.

### Multi-user deadlock-free locking protocol

Global lock order remains:
1. User locks (`withUserWrite`, seed `0`) sorted ascending by `user_id` text.
2. Group lock (`withGroupWrite`, seed `1`, `'group:'` prefix).
3. Catalogue row `FOR SHARE` locks ordered ascending by `dish_id`.

`withMultiUserAndGroupWrite(db, candidateUserIds, groupId, run)`:
1. Reads candidate active member IDs + `host_id` without holding the group lock.
2. Acquires user locks in sorted ascending order inside a `ReadCommitted` transaction.
3. Acquires the group lock.
4. Re-reads authoritative membership and `host_id`; if any required `user_id` is missing from the locked set, rolls back and retries with the refreshed candidate set (bounded at 5 attempts).
5. Acquires catalogue `FOR SHARE` locks and validates the complete snapshot.

### Snapshot binding & ABA protection

Canonical SHA-256 snapshot digest binds:
- `checkout_format: 'group_v1'`, `group_id`, `host_id`, `group_revision`, `group_budget`, `restaurant_id`, `restaurant_is_open`
- Host `profile_revision`, saved delivery context (`city`, `address`, `lat`, `lng`, `coordinate_source`)
- Active membership list sorted by `user_id` (`user_id`, `role`, `profile_revision`)
- Every contributor's `profile_revision`, `diet`, `allergens`, `budget`
- Every contribution (`user_id`, `dish_id`, `quantity`, `unit_price`) sorted by `(dish_id, user_id)`
- Catalogue row `xmin` version markers (`dish_version`, `restaurant_version`) sorted by `dish_id`

Because `profile_revision` increments monotonically and `xmin` changes on every PostgreSQL row update, restoring a price, restriction, quantity, or open-state still invalidates earlier previews.

### Approval thresholds, replay & tracking

- **≤ ₹2,000:** one explicit host confirmation places the order (`201`).
- **> ₹2,000:** stage 1 consumes step 1, creates zero orders, and returns `202 CONFIRMATION_REQUIRED` with a distinct step-2 credential sharing the original 5-minute expiry. Stage 2 creates the order (`201`).
- **Replay:** retrying a consumed final credential returns `409 PREVIEW_USED` with `details.order_id` (host-only). Retrying a consumed stage-1 credential returns `409 PREVIEW_USED` without `order_id`.
- **Host delivery privacy:** `GET /api/groups/:id/order` omits `address` for non-host participants. Only the host receives `address`.
- **Cancellation:** `POST /api/groups/:id/order/cancel` is host-only and reuses `cancelOrder`. Cancelled group orders keep `GroupOrderSession.status = 'PLACED'` and never reopen the group.
- **Preference memory:** `server/genie/preferences.ts` filters `group_id: null`, excluding group orders so other participants' dishes never pollute the host's personal recommendations.

### Authenticated group SSE (`GET /api/groups/:id/events`)

- Account session authentication + active membership + Origin check before opening stream headers.
- Synchronous pre-DB capacity reservation (per-user cap `4`, global cap `64`), idempotent release, 64 KiB write backpressure, 10 s heartbeats, 2 min lifetime, bounded ≤5 s revalidation for auth/membership/lifecycle changes, and graceful shutdown (`closeGroupStreams`).
- Emits minimal viewer-safe `group_event` frames (`{ id, group_id, revision, status, order_status?, event: { type, at } }`). Clients refresh full authorized state via `GET /api/groups/:id`, `/basket`, or `/order`. Never emits raw invitation tokens, confirmation credentials, addresses, or private profiles.


---

## 16. P13-D Frontend Integration & Production Notes

Status: **Implemented on `feat/group-ordering`** (awaiting P13-R independent review and P13-M merge).

### Components & files

- `web/src/styles/group.css` — Genie Street neo-brutalist styles reusing `tokens.css` (responsive at `1440×900`, `768×900`, `390×844`, and `320×700`).
- `web/src/utils/group-invite.ts` — URL fragment parser (`parseInvitationFragment`) and URL builder (`buildInvitationUrl`).
- `web/src/api/group-client.ts` — typed API client validating every group response against `shared/group.ts`.
- `web/src/api/group-stream.ts` — `GroupStreamManager` handling single active stream per open group, healthy 2-minute lifetime rollover, exponential backoff, auth expiry (`401`), and access revocation (`403`/`404`).
- `web/src/components/groups/GroupOrdersView.tsx` — landing view, create/join orchestration, workspace routing.
- `web/src/components/groups/GroupJoinCard.tsx` — deliberate in-memory invitation redemption (never auto-redeems without user click).
- `web/src/components/groups/GroupCreateForm.tsx` — open-restaurant picker reusing `exploreApi.searchRestaurants`, optional name and combined group budget.
- `web/src/components/groups/GroupWorkspace.tsx` — header, live SSE status pill, member chips, host invitation controls (copy/rotate/revoke with clipboard fallback), group-scoped menu (`GET /api/groups/:id/menu`), collaborative basket (desktop two-column / mobile tabbed, `PATCH` absolute quantities with `expected_revision` + `409 REVISION_CONFLICT` refresh), host-only preview + **separate two-stage approval above ₹2,000** + lost-response recovery, and placed order tracking (omitting host address for participants) + host-only cancel.
- `server/group/menu.ts` — minimal cross-city group-scoped menu endpoint (`GET /api/groups/:id/menu`) requiring active membership, applying caller's diet/allergens, and omitting `OUTSIDE_CITY`.

### Production SPA fallback requirement

Direct navigation to `/groups/join#<token>` must serve `web/dist/index.html` (SPA fallback) so the React app can extract the fragment token, immediately clear it via `history.replaceState(null, '', '/')`, preserve it in memory across login/signup, and redeem it via `POST /api/groups/join`.

### Key P13-R review targets

1. P13-C changes to `evals/evaluate.ts` and `evals/judge.ts` (null guards on `order.confirmation`).
2. `Order` nullable-field XOR constraint (`Order_source_check`) and aggregate `OrderItem.quantity` (`1–990`).
3. `GroupOrderContribution` immutability trigger and deletion behavior on `Order` cascade.
4. Combined personal (`OrderStreamManager`) and group (`GroupStreamManager`) SSE resource consumption.
5. Multi-user deadlock-free lock ordering (`withMultiUserAndGroupWrite`) and bounded retry coverage.
6. Snapshot binding & ABA invalidation across profile, budget, price, and availability changes.
7. Replay and uncertain checkout response recovery (stage-1 vs final).
8. Fragment invitation privacy & one-time display.
9. Participant data isolation (no host address, no emails, no private restrictions).
10. Frontend stale state, account switching, logout cleanup, and real-browser E2E across isolated sessions.

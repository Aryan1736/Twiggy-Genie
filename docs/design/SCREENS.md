# Genie Street — screen and layout specification
Read ../../DESIGN.md first. References: [desktop](mockups/desktop-chat.png), [mobile](mockups/mobile-journey.png). Sizes below are implementation defaults for a responsive web app, not pixel-perfect mandates.

## Desktop app shell
At 1440x900: header ~72px, left rail ~248px, right basket ~340px, remaining center fluid (min 0). At 1280: rail 220px, basket 300px. Header spans width; below it three columns with thin ink/neutral separators and warm cream background. Desktop reference composition: bold brand left; location/account right; strong New craving button in rail, nav, history, preferences; center conversation with preference strip, trace, food cards; right persistent basket with amount and review.
- Independently scroll long history and messages; cart scrolls if tall; avoid overall accidental horizontal scroll.
- Composer sticks to bottom of chat region but never covers latest message. Use flex/min-height:0 and padding below history.
- Sidebar decorative mascot optional once functional content fits; do not obstruct navigation. Right basket decorative sign may be used; avoid redundant motivational cards inside basket.
- Proposed breakpoints: >=1180 three panels; 768–1179 compact rail/drawer and cart drawer; <768 single-column chat and mobile header/drawers. Adapt based on content not fixed mockup dimensions.

## Welcome / empty conversation
Desktop: app shell with empty or collapsed basket, centered chef illustration, heading “What's cooking?” or approved “Hungry? Make a wish.”, one sentence explaining request, 2x2 tactile quick prompts (Something spicy, Under ₹300, Pure veg dinner, Surprise me). Prompts send or populate a real user request, not canned answers; if vague, let Genie clarify. Composer with no unsupported attachment/voice control. Preferences remain visible. New craving creates a conversation via server; do not clear a shared cart automatically.
Mobile: optional concise first-use welcome like the first phone mockup. Start a craving opens authenticated chat (or auth if signed out). Do not repeatedly force intro or build a marketing microsite.

## Active chat
At top: constraints strip with horizontal wrap or small screen overflow handled accessibly. Body: chronologically ordered messages, real traces, suggestions, cart/preview/order elements where events occurred. New user bubble right, Genie avatar/text left. Real tool rows grouped per turn; real timestamps only. Suggested dishes 2 columns if width allows, 1 column or accessible horizontal list on mobile, max returned suggestions. Real price and ETA visible above fold as cards permit. Add sends typed action; never auto-order. Keep composer standardized: accessible text input, submit, pending/recovery indicator, 2000-character limit; Enter submit and Shift+Enter newline if multiline.

## Cart and review
Desktop: persistent right basket, heading/icon, list of real items with quantity stepper and remove. Signed-in user has one cart shared across conversations. Restaurant conflict must explain one-restaurant rule and offer explicit clear/edit; do not silently replace. Display exact line total, subtotal/total (same in current fee-free backend), budget amount/bar with remaining based on server total and actual effective cart budget. If no budget, show none set; if zero, avoid divide-by-zero. Warnings visible and actionable. Button “Review order” requests preview; no placement yet. Empty basket shows a useful prompt to explore/ask, not fake line items.
Mobile: basket icon with real count, opens modal/drawer/bottom sheet with same content, keyboard-accessible close and focus return; overlay must not cover stale approval silently. Footer safely above device inset.

## Preview and approval
In conversation (and optionally mirror summary in basket): item names, quantity, units/line totals, total, delivery address, simulated label, expiry, stage and explicit Confirm/Reject. Review card remains visually calmer than welcome; never hide cost or address. Stage 2 above ₹2,000 requires a new visibly labelled card and new user action (“Second confirmation required”). Old cards historical/read-only. Expired/stale/used preview disables approvals, offers fresh review; edits invalidate old approval. If uncertain placement, show recovery, not another purchase button. See integration spec for exact references.

## Tracking / orders
On real order event: success title “Good food incoming!”, optional mascot illustration, actual status timeline PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED or CANCELLED; accurate recorded timestamps and simulated estimated delivery. No fake map/driver/contact info. Cancel uses explicit user intent, valid only before dispatch; server decision authoritative. Current API supports tracking a known owned ID, not global order-list endpoint; expose orders known from owned conversation history (clearly label scope) or current order / enter known order ID. No fictitious past orders. Use polling only if agreed and stop on terminal status/unmount.

## Explore food
A secondary page, not main landing. Approved style carried across search and results; exact restaurant/menu data, filters for implemented fields, pagination, clear loading/no matches/error. Dietary policies remain server-enforced; show no matches honestly instead of broadening silently. Restaurant menu includes name, cuisine, actual rating, available dishes and prices, allowed metadata, Add actions. Use same cart. No claim that category photos depict actual meals.

## Auth / preferences
Warm cream with restrained mascot, rice-white centered form and orange action. Signup/login email/password; no fake OAuth or social login. Signup password >=12 characters, city and diet required, allergens list required (may be empty). Address required before account checkout; collect in preferences with real validation. Saved profile shows editable supported city/diet/allergens/default budget/address, optional coordinates only via explicit valid inputs. Don't invent name/avatar fields; account initials can derive from email, no personal data in public traces. Show signout and handle session expiry.

## States across screens
Loading: simple stable skeleton or pending label; do not simulate tools. Empty: useful relevant action. Error: code-aware friendly label from safe response, recoverable action. No results: preserve constraints, ask about acceptable changes. Offline/disconnected: pending receipt recovery. Disabled: visually and semantically disabled, reason nearby. Auth expired: reauthenticate and reload owned state. Respect reduced motion, keyboard tab order, visible focus, aria-live for meaningful status and dialog focus confinement. No fake interaction on mobile; test keyboard, long text, Indian rupee amounts, 320px width, and 1440px desktop.

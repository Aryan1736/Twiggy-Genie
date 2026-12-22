# Genie Street — P5 acceptance and review gates
No code or production changes are authorized by this document itself. Use owner-approved task phases on one feature branch.

## Proposed execution sequence
1. P5-A Visual foundation: read approved references; inventory real asset/font availability; propose file tree, stack, and component/state mapping; build app shell, welcome and representative active-chat screenshot using explicitly labelled dev fixtures if needed. Stop for visual review before changing direction or implementing all screens.
2. P5-B Real account/profile + chat streaming integration; history/recovery and trace; real suggestions/cart; no silent fixtures.
3. P5-C Approval stages, warning/conflict/recovery, tracking, explore and responsive polish. Coordinate backend/root integration with Codex where required; no contract expansion without approval.
4. P5-R Review: run actual test/build checks and real disposable DB smoke; compare screenshot evidence to both PNGs. Fix defects on same branch, do not merge before Aryan approval.

## Visual acceptance
Capture actual browser screenshots at 1440x900 desktop, 390x844 mobile, and 768px tablet. Also inspect 320px and long history/long heading. Provide screenshots for welcome, active chat with suggestions/cart, stage 1 preview, stage 2 preview, expired preview, tracking, login/preference form and error/empty. Compare side-by-side with original approved references, not a text-only description.
- [ ] Cream/orange/yellow/mint/ink palette and type hierarchy match.
- [ ] Clear recognizable mascot/wordmark; tactile primary action, restrained outlines and shadows.
- [ ] Three-panel desktop workspace with readable chat and basket, responsive mobile drawer.
- [ ] Functional elements reachable; no clip, unintended overlap, overflow, dead controls, invisible focus or placeholder UI.
- [ ] Long messages/price amounts, no budget, empty/results/error, active trace and pending recovery render correctly.
- [ ] Actual assets/attribution recorded; no screenshots used as UI backgrounds; no flash of fake app data.
- [ ] Contrast at least WCAG AA for text, visible focus, keyboard dialogs, labelled inputs, reduced-motion, touch targets.

## Behavior acceptance (prove, don't claim)
Test actual flows with synthetic accounts and disposable DB; do not make hosted changes without approval.
- [ ] Signup/login/profile update/logout; two account isolation incl. conversation/cart/order. No secrets in build artifacts/browser.
- [ ] Search real dataset; dish IDs/prices/ETA from API; no invented results, labels or details.
- [ ] Chat sends real messages; stream tool records across chunk boundaries; one message UUID per request; dedup replay; history after reload; correct busy/error handling.
- [ ] Add/change/remove, one-restaurant conflict and budget rejection; diet/allergen warnings respected; no fake success or direct checkout bypass.
- [ ] Normal preview + explicit consent; no order without consent; reject/expire/stale → no placement.
- [ ] Above ₹2,000 separate second prompt and separate message UUID; first approval cannot place order; edits/new preview invalidate old approval.
- [ ] Disconnect before done, recovery replays original settled receipt without duplicate write; uncertain placement recovery follows backend.
- [ ] Order confirms real receipt, cart refresh, correct tracked lifecycle and cancellation before dispatch; simulator labelled.
- [ ] API lacks global order list/fees/photo/review-count fields; no invented UI claims.
- [ ] Re-run relevant existing backend tests if integration touches root/backend and report exact command results. Report unrun checks and blockers honestly.

## Review report
State branch, git status, changed files, screenshots with viewport, observed visual diffs, actual commands/results, backend/environment dependencies, test limitations, security implications and proposed commit message. Record decisions/AI usage/status only with owner coordination. No commits/push/PR/merge/deployment without approval. If screenshot differs materially, fix with targeted visual changes before proceeding; ask owner for design changes rather than redesigning silently.

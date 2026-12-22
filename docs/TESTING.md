# Verification and eval plan
Use a disposable test database for integration tests. Run the starter audit, demo and tests with the original ignored data. Record commands, environment, commit and results.

## P5-R independent frontend review

Reviewed the complete dirty P5-A/B/C worktree on `feat/genie-frontend`. `git fetch origin` confirmed that HEAD, `origin/main`, and their merge base were all `4f42f21`. Verification used Node 24.24.0, Edge 159, and disposable PostgreSQL 18.3 on loopback port 55438. The app and integration suites used separate databases on that cluster. Hosted Neon and the PostgreSQL service on port 5432 were outside the run.

| Severity | Finding and resolution | Evidence |
|---|---|---|
| High | Navigation or an interrupted submission could lose the browser's pending operation, and the SSE parser could accept an incomplete terminal record. The client retains the validated original action and UUID, reads the receipt first, and offers deliberate same-body replay only when absent. SSE validates shared frames and binds identity, order and completion to the current turn. | Chunked UTF-8, CRLF, comments, duplicates, wrong-turn frames, and unterminated terminal frames in `tests/frontend.test.ts`. Edge interrupted a typed add before admission, reloaded, retried with the identical body, and observed one cart edit. |
| High | Checkout controls could race before React disabled them, and current history could present a preview invalidated by an external profile or cart change. Submission locks synchronously, history checks the existing checkout snapshot, and prompt references and UUIDs stay distinct between stages. Uncertain final placement exposes explicit recovery beside its outcome. | New stale-preview HTTP regression in `tests/chat.integration.ts`. Browser exercised typed text consent, a same-tick double click on first approval, a separate second approval, loss of a committed HTTP response, expiry, and an uncertain MCP placement recovered through the original checkout. |
| High (dependency advisory) | Prisma 7.10.1 resolved to affected `mysql2@3.24.4`. A scoped override uses patched `3.25.0`. The app uses PostgreSQL. | Both audits now report zero vulnerabilities. [GHSA-f763-mv98-7rv9](https://github.com/advisories/GHSA-f763-mv98-7rv9) |
| Medium | Late requests and replay could overwrite active state, REST cart controls missed Genie task restrictions, and Orders depended on the conversations already visited. Requests are scoped to the session and active conversation. Explore and basket edits use guarded typed actions. Orders scans both retained conversation cursor levels and keeps newer observed statuses. Order addresses and receipt snapshots were removed from browser metadata storage. | Browser held an earlier history response across a conversation switch, exercised Explore, quantity and profile updates, logout across tabs, and an owned order after login with empty browser metadata. A second account received 404 for the same order. The automated paging test resumes after a failed history page. |
| Medium | Mobile drawers lacked modal focus confinement, approval controls could remain below the visible chat, and inactive cards and the wordmark failed contrast checks. Native dialogs contain focus and restore it to the opener. The chat follows new content while the reader is at the bottom. Receipt contrast and mobile basket touch targets were corrected. | Keyboard Tab and Escape in Edge, no horizontal overflow at 1440×900, 768×900, 390×844 and 320px with a long message. Zero axe WCAG A/AA violations on the six sampled screens and zero uncaught browser errors. |

| Command | Result |
|---|---|
| `npm --prefix web run typecheck`, `npm --prefix web run build`, `npm run typecheck`, `npm run build` | Passed. Vite reported two upstream Zod comment-annotation warnings and emitted the production bundle. |
| `npm test`, `node --test tests/frontend.test.ts` | 27 unit and starter tests plus four frontend regressions passed. |
| `node --test --test-concurrency=1 tests/chat.integration.ts tests/postgres.integration.ts tests/mcp.integration.ts tests/genie.integration.ts` | 78 passed, zero failed, two opt-in live tests skipped. |
| `npm audit`, `npm --prefix web audit`, `npm ls mysql2 prisma` | Both audits clean. Prisma 7.10.1 with mysql2 3.25.0 confirmed. |
| `npm run db:status`, `npm run db:migrate`, `node node_modules/prisma/build/index.js migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`, `npm run db:seed`, `npm run db:verify-seed` | All four migrations applied locally and matched the checksum ledger. Prisma found no drift. Full database comparison verified 120 restaurants and 3,000 dishes. |
| `git diff --check`, `git diff --exit-code origin/main -- prisma/ .gitattributes`, and SHA-256 and candidate-file scans | Passed. Six original dataset hashes match the starting capture. No recognized secret signatures or generated dependencies among the tracked and addable files or secret signatures in the built web bundle. |
| `npm --prefix web run preview -- --host 127.0.0.1 --port 4175 --strictPort`, `node .local/p5r-browser/browser.mjs` | Production bundle served through the same-origin preview proxy to a compiled Express listener. Readiness passed before running Edge. Playwright used a scripted Genie provider with real MCP, real catalogue data, and real commerce transactions. The scripted provider exists only in the ignored review harness. |

Screenshot evidence is in `.local/p5r-evidence/` with the axe and viewport results in `browser-checks.json`. Compared the production screenshots with both approved Genie Street mockups. The three-panel desktop hierarchy, mobile drawer, palette, mascot, and tactile controls carry through. Dish photos and illustrative fees or ratings from the mockups were omitted where the API does not supply them. The review retained Antigravity's reported live Gemini browser evidence and made zero new live Gemini requests.

Orders can reconstruct retained Genie orders across sessions and use an owned ID to look up orders outside those receipts. The current backend has no global order list and prunes old conversations. Tracking refresh is manual. Deployed HTTPS and the production proxy, persistent Neon, full accessibility certification, and the original intent eval run remain unverified in P5-R.

## P4-R independent review

Review on `feat/genie-agent` at `19bad02` with Node 24.24.0 and isolated loopback PostgreSQL 18.3. The full P4 diff and all 40 original prompts were reviewed. [Intent mapping](CASES.md#p4-r-language-review)

| Severity | Finding and resolution | Regression |
|---|---|---|
| High | `server/genie/language.ts` mapped an explicit purchase cap such as “Order a meal under INR 300” to discovery only. `shopping.ts` now applies the narrower purchase ceiling before positive cart edits and preview. A deliberate new total budget supersedes the task ceiling without changing the saved default. | The HTTP test adds D2114 at ₹272, rejects the ₹544 increase, and also rejects preview after an external REST edit to ₹544. Explicit authorization for ₹600 permits preview while the saved profile stays intact. |
| High | `server/genie/language.ts` could retain only a prefix of a mixed allergen exclusion or an Oxford-comma list. Recognized labels are now retained across those separators, while ambiguous mixed restrictions stop the shopping flow until reviewed. | Parser coverage includes peanuts, dairy and gluten with an Oxford comma, a named allergy and a mixed unrecognized exclusion. HTTP tests inspect persisted restrictions and reject edits inconsistent with task allergens. |
| Medium | `server/genie/redaction.ts` used a word boundary for fixed-length opaque values. Pasted values beginning with a hyphen could survive. The redactor now uses the credential alphabet for both boundaries. User-supplied shopping label strings are also redacted before persistence. | A synthetic opaque value beginning with a hyphen is redacted. Existing HTTP and provider fixtures verify account credentials and delivery details stay out of public diagnostics and model context. |
| Medium | `server/genie/service.ts` could echo model prose after an order lookup even when that prose contradicted authoritative state. The host now renders assistant text for cart and order facts from tool results and uses host clarification when grounded data is unavailable. | A scripted success claim after a rejected foreign tracking request produces only the trusted unavailable message, with no order event or database side effects. |
| Medium | `server/genie/state.ts` could hold all conversations indefinitely after ambiguous final placement. The account-wide hold now ends at the original authorization expiry. The original conversation preserves its owner-only recovery path until retention cleanup. Conversation creation settles expired work before pruning inactive records. | HTTP returns a busy account while the original credential can still place, allows another conversation after expiry, and recovers the already placed original order exactly once in the persisted count. |
| Medium | `server/genie/language.ts` and `actions.ts` missed bounded conversational follow-ups. They now resolve qualified references from recent suggestions, explicit quantity corrections and bounded order references, while ambiguous selections ask for clarification. | Parser coverage includes “Add two of those”, “I'll take that dosa”, “Actually, just one”, “Cancel that order” and question-form non-authorization. Existing HTTP cart tests verify owner, exact quantity and rejection when multiple lines remain ambiguous. |
| Medium | `server/genie/chat.ts` had an account lease and an IP quota but no per-process admission bound across accounts. The router now caps concurrent chat submissions at 16. | Concurrent HTTP checkout across separate synthetic accounts uses actual MCP and preserves per-account totals and receipts. This is a small isolation check, not a capacity benchmark. |

The adversarial provider and catalogue tests are defensive fixtures. Review also verified the 90-second digest-only account bearer, same-owner REST and MCP identity, bounded expiry on revocation failure, owner-scoped recovery, and checkout binding to cart, profile and catalogue state. At-rest confirmation values remain briefly usable in private state on the trusted database. Unresolved records can retain an expired credential for owner-only recovery until the 30-day inactive conversation cleanup. Restrict database and backup access accordingly.

HTTP regressions verified ₹1,999 and ₹2,001 using unmodified catalogue dishes alongside the existing ₹2,000 boundary. Tests checked distinct high-value credentials and prompts, original expiry, no order on the first message and persisted row counts. A real Express drain test paused after MCP committed final placement, rejected a new turn, then released the response and observed the original settled receipt and zero live account bearers. It verifies app drain behavior, with production proxy and process-supervisor behavior still pending. The existing held-provider HTTP test verifies that tool progress reaches a socket before settlement.

### Hosted preflight

Neon CLI confirmed organization `org-little-frog-78728441`, project `muddy-forest-38710078`, branch `production`, and the bound read-write compute. Both file-configured URLs matched the direct and pooled hosts of that compute and targeted the same database and role. The project reports a six-hour retained-history window. Restore commands were inspected without changing recovery settings or creating resources.

The direct PostgreSQL connection timed out during connection establishment at both 10 and 18 seconds, before any SQL ran. The migration gate stopped there. Fresh persistent migration ledger, exact pending list, catalogue checksum, drift and hosted smoke are unverified. No persistent writes or synthetic hosted records were created in P4-R. The last known hosted state is the P3 verification of the three preceding migrations. Retry preflight on a network with working direct PostgreSQL connectivity, then use the authorized migration workflow only after it passes. [Neon restore documentation](https://neon.com/docs/introduction/point-in-time-restore)

### Fresh local verification

| Command | Result |
|---|---|
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed. |
| `npm test` | 27 passed. |
| `npm run test:integration` | 33 passed. |
| `npm run test:mcp` | 15 passed. |
| `npm run test:genie` | 17 passed. The opt-in live case was skipped. |
| `npm run test:chat` | 12 passed. The opt-in live case was skipped. |
| `npm run test:chat:live` | One Flash-Lite HTTP smoke passed on disposable PostgreSQL. |
| Disposable Prisma migration and drift verification | All four migrations applied and the schema diff was empty. |
| `npm audit`, `npm audit --omit=dev` | Both reported zero vulnerabilities. |
| `npm run audit:data`, `npm run demo` | 120 restaurants, 3,000 dishes and 40 intents. Demo returned four matches led by D2114 at ₹272 and an estimated 20 minutes. |
| `git diff --check`, migration and dataset SHA-256, Git attributes | Passed. Four local migration hashes and six original dataset hashes match the starting capture. |

The first regression run passed the new HTTP cases and failed one older Genie fixture. “Track that order” now stops at the trusted resolver and asks for an order when history has no unique reference. The revised fixture tests that clarification separately and sends a generic lookup through the provider path. The owner restriction still rejects the foreign order and the host suppresses a false success claim. The final run passed all 104 deterministic tests.

The local live fallback used the synthetic prompt “Find a spicy vegetarian Mysore Masala Dosa without peanuts under INR 300, within 30 minutes.” Gemini proposed `search_restaurants` through authenticated MCP. The stream returned D2114 from Sweet Corner 85 at ₹272 and an estimated 20-minute ETA. The HTTP turn took 4,004 ms. Two Gemini calls took 1,617 and 2,013 ms and used 3,381 input and 200 output tokens in total. Receipt recovery matched every frame. The synthetic account had an empty cart, zero orders and no remaining internal bearer. Its disposable schema was removed. This run verifies local integration.

## P4-C HTTP chat and streaming

Verified in the existing dirty `feat/genie-agent` worktree at base `19bad02` with Node 24.24.0 and disposable loopback PostgreSQL 18.3. Express listened on a real loopback socket, clients parsed SSE over HTTP, and each chat suite used the official MCP client and actual commerce writes inside its isolated schema.

| Command | Actual result |
|---|---|
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed. |
| `npm test` | 25 passed. |
| `npm run test:integration` | 33 passed, including all 40 original evaluation profile requests. |
| `npm run test:mcp` | 15 passed. |
| `npm run test:genie` | 17 passed. Its opt-in provider case was skipped by this command. |
| `npm run test:chat` | 8 passed. Its opt-in provider case was skipped by this command. |
| `npm run test:chat:live` | 1 passed with `gemini-3.5-flash-lite`. |
| `prisma migrate deploy`, `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | All four migrations applied in each chat schema and the Prisma diff was empty. |
| `npm audit`, `npm audit --omit=dev` | Both reported zero vulnerabilities. |
| `git diff --check`, `git check-attr`, and SHA-256 comparisons | Passed. Checkout attributes, four migration hashes and six original dataset hashes were preserved. |

The chat suite verified session and CSRF checks, bearer rejection on chat, list and history pagination, equivalent missing/foreign errors, strict inputs, stable replay, and conflicting IDs. It held a provider step open after receiving real MCP tool progress and observed a 202 recovery response and 409 concurrent submission. A client aborted after PostgreSQL committed an MCP cart addition. The receipt recovered with one persisted portion and zero outstanding internal bearer records. A fresh Express instance retrieved the same stored receipt. Expired leases produced an uncertainty receipt without restarting the operation.

HTTP checkout covered expiry, explicit rejection, conditional and edit-bearing replies, foreign prompt binding, cart staleness, simultaneous approvals at ₹2,000, duplicate consent, and distinct prompts above ₹2,000. Real MCP response-loss injection verified owner-only `PREVIEW_USED` recovery of one existing order and the fresh-preview requirement after a lost first high-value response. Private credentials were absent from events and history. Diagnostic traces also omitted the delivery address.

The P4-B smoke used a ₹1,500 account shopping budget. Its ₹300 request was a discovery cap, so the ₹544 quantity edit was consistent with the persisted rules. The P4-C regression used an effective ₹300 shopping budget. One D2114 cost ₹272, and “Make it two” returned `BUDGET_EXCEEDED` with the prospective ₹544 total. The database retained one portion and zero orders. “Set my shopping budget to INR 600” then permitted two portions. The saved ₹300 budget, vegetarian policy and conversation peanut and dairy restrictions were preserved.

The live smoke used the synthetic message “Find a spicy vegetarian Mysore Masala Dosa without peanuts under INR 300, within 30 minutes.” Gemini proposed `search_restaurants` through authenticated MCP. The stream returned D2114 from Sweet Corner 85 at ₹272 with an estimated 20-minute ETA. The HTTP turn took 4,352 ms. Two Gemini requests took 1,986 and 2,007 ms and reported 3,375 input tokens and 185 output tokens in total. Recovery returned the exact stored frames. Inspections found an empty cart, zero orders and zero remaining internal bearers. P4-B's live checkout flows were not repeated during this smoke.

No verification failures occurred. The P4-C test schemas were removed. The Neon migration remains pending, and public proxy streaming, real-user privacy review, frontend integration and M6 intent scoring remain pending.

## P4-B Gemini and natural language

Branch `feat/genie-agent` at merged base `19bad02`, with the P4-A and P4-B changes in the working tree. Node 24.24.0. The suites use PostgreSQL 18.3 on loopback and create separate disposable schemas. The six original source hashes and the four existing migration hashes were captured before P4-B.

### Live synthetic smoke

The first Helium function-call probe returned HTTP 503 in 4,531 ms. The full smoke with Helium stopped on `PROVIDER_UNAVAILABLE` before any tool execution. Its first model request took 3,015 ms and reported no token usage. A Flash-Lite function-call probe returned one structured call in 1,381 ms with 36 input and 14 output tokens. The explicit Flash-Lite smoke passed. The final rerun through the configured Genie host also passed using the new default with `GENIE_SMOKE_HIGH_VALUE=1`. The table records that final run.

| Synthetic user message | Observed outcome and MCP tools | Turn ms | Gemini input / output tokens |
|---|---|---:|---:|
| Find me a spicy vegetarian Mysore Masala Dosa without peanuts under INR 300, arriving in 30 minutes. | `search_restaurants` returned D2114 from Sweet Corner 85, ₹272 and estimated 20 minutes. Two provider requests. | 4206 | 3361 / 179 |
| Make it two | `view_cart` found an empty cart. Asked which cart item to change. | 174 | No provider request |
| Add D0156 | `view_cart` and policy-filtered `search_restaurants`. Peanut Chikki was ineligible and the cart stayed empty. | 174 | No provider request |
| Add one D2114 | `view_cart`, search, `get_menu`, `add_to_cart`. One portion, ₹272. | 1843 | 1775 / 50 |
| Make it two | `view_cart`, `get_menu`, `edit_cart`. Two portions, ₹544. | 1106 | 1757 / 55 |
| Checkout | `preview_order`. Presented ₹544 at stage one. | 172 | No provider request |
| Yes, but remove the dosa. | Prompt-bound reply asked for separate consent. Zero persisted orders. | 20 | No provider request |
| Yes. | Prompt-bound reply called `place_order`. One simulated order at ₹544 and an empty cart. | 152 | No provider request |
| Add ten D1077 | Separate Mumbai account. `view_cart`, search, `get_menu`, `add_to_cart`. Ten portions, ₹2,280. | 1095 | 1626 / 59 |
| Checkout / Yes. / Yes. | `preview_order` and two distinct `place_order` calls. First approval created a second prompt with zero orders. Second approval created one order at ₹2,280 and emptied the cart. Durable stages were `[1,2]`. | 122 / 142 / 141 | No provider request |

The final run issued five Gemini requests totaling 8,519 input and 343 output tokens. Cost was unmeasured. Both synthetic accounts and orders lived in a disposable schema, which was removed afterward.

### Verification

| Command | Actual result |
|---|---|
| `npm ci --no-audit`, `npm ls ai @ai-sdk/google --depth=0` | Clean install under Node 24 and pinned versions confirmed. |
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed. |
| `npm test` | 25 passed. |
| `npm run test:integration` | 33 passed. All 40 original profile payloads succeeded. |
| `npm run test:mcp` | 15 passed. |
| `npm run test:genie` | 17 passed, including all 13 P4-A tests. The live test was skipped in this deterministic run. |
| `npm run test:genie:live` | Final Flash-Lite run passed with the normal and high-value paths. The earlier Helium run failed as documented above. |
| `prisma migrate deploy`, `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | The Genie suite applied all four migrations to its isolated schema and Prisma reported zero schema drift. |
| `npm audit`, `npm audit --omit=dev` | Both reported zero vulnerabilities. |
| `git diff --check`, `git check-attr`, `Get-FileHash -Algorithm SHA256` | Tracked and untracked whitespace checks passed. Checkout migration Git attributes and all four prior migration and six dataset hashes were preserved. |

The initial dependency installation used the system Node 22 and reported the project's Node 24 engine requirement. The clean install used explicit Node 24. The first source check caught optional result fields and an overly narrow smoke-output type. Those were corrected and the build passed. Deterministic regressions verify safe rejection of unknown tools, invalid arguments, forged or mismatched actions, duplicate turns, ambiguous edits, cross-account references, tool loops, provider timeout and cancellation. Races change a cart revision or inject a task allergen before a mutation reaches the backend. The database rejects both writes.

Live quota and provider privacy still need review before release. P4-B used synthetic data only. Chat routes, public deployment, a hosted migration, and live intent scoring remain pending.

## P4-A Genie foundation

Verified on `feat/genie-agent` at base `19bad02` with Node 24.24.0 and a dedicated loopback PostgreSQL 18.3 cluster. `TEST_DATABASE_URL` named a separate disposable database. Each database suite created and removed its own schema. The Genie suite also refuses non-loopback targets. The intended database and server address were verified before running writes.

| Command | Actual result |
|---|---|
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Prisma 7.10.1 generation, strict TypeScript check and compiled build passed. |
| `npm test` | 22 passed. |
| `npm run test:integration` | 33 passed, including all 40 unchanged evaluation profile payloads. |
| `npm run test:mcp` | 15 passed against the compiled HTTP endpoint. |
| `npm run test:genie` | 13 passed against real MCP with production cookie configuration, scripted providers and disposable PostgreSQL. |
| `prisma migrate deploy` and `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | Both passed inside the Genie suite against its isolated schema. All four migrations applied and the migrated schema matched Prisma. |
| `npm run audit:data`, `npm run demo` | 120 restaurants, 3,000 dishes and 40 intents. Demo returned four matches led by D2114 at ₹272 and an estimated 20 minutes. |
| `npm audit`, `npm audit --omit=dev` | Both reported zero vulnerabilities. |
| `git diff --check`, `git check-attr`, `Get-FileHash -Algorithm SHA256` | Whitespace check passed, checkout migration attributes remained intact, three previously applied migration files and all six original dataset files matched the pre-change hashes. |

The new coverage checks digest-only account bearer issuance, expiry, revocation and caps, matching normal-account REST/MCP state, cross-user cart/confirmation/order denial and owned conversation history. It checks missing, ambiguous, rejected, expired, superseded and cross-conversation consent, same-total profile changes, a REST cart edit winning a race against an approved placement, the exact ₹2,000 boundary and distinct high-value prompts and messages. Fault injection drops actual MCP responses after writes, covering cached duplicate messages, first-stage renewal, final `PREVIEW_USED` and recovery after a stranded claim. Persisted counts confirm at most one order per checkout.

Scripted model tests attempt forged confirmation data and approval flags, cart clear, budget escalation, cancellation, cross-user tracking and a write after seeing hostile text through a visible catalogue field in a disposable fixture. The original description remains excluded in normal projections. The test restores the fixture row and checks the cart and orders for side effects.

The first typecheck caught constructor parameter properties disallowed by the repo's erasable TypeScript configuration and unions that needed explicit narrowing. A follow-up whitespace check on untracked files found a trailing blank line in the new migration SQL. The corrected build, migration consistency check and suites passed. Intent texts and expectations were inspected from the unchanged 40-case source data. Live LLM execution, chat transport, M6 intent outcomes, public Inspector, and hosted migration and drift checks are pending. P4-A performed no persistent Neon writes.

## P3-M integration verification

On `feat/mcp-server` at base `0057288`, `npm run typecheck`, `npm run build`, `npm test` and `git diff --check` passed. All 22 unit/starter tests passed and all 43 compiled files matched the verified P3-R build. Dependencies and runtime code remained unchanged during P3-M. The 33 PostgreSQL tests, 15 MCP tests, Inspector CLI smoke, dependency audits and hosted MCP smoke below are P3-R evidence.

Neon CLI confirmed the existing `production` compute matches the direct and pooled hostnames in ignored `.env.local`. An inherited JDBC runtime URL would have overridden the project's PostgreSQL URL, so the read-only checks used the two file values in their subprocess. Direct `prisma migrate status` reported three current migrations. Direct `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` reached the 25-second deadline. The fresh direct check confirms connectivity for migration status. The most recent completed drift check remains the pooled P3-R result of zero differences. No migration or hosted write ran during P3-M.

## P3-R review and verification — 21 Dec 2026

`feat/mcp-server` and `origin/main` both point to PR #2 merge `0057288`. P3 remains uncommitted. The review found no high- or critical-severity issue in the inspected flow. Normal account sessions still require a P4 bearer issuance path. The fixtures confirmed an account-owned bearer resolves the same account cart.

| Severity | Confirmed finding and fix | Regression |
|---|---|---|
| Low | `server/app.ts` relied on Origin and bearer checks without the SDK's Host allowlist. `server/index.ts` now defaults local binding to loopback and the MCP route validates the Host against the configured hostname and local allowances. | Unapproved Host and Origin return 403. Origin-less SDK clients and the configured Origin work. |
| Low | `server/mcp/transport.ts` passed batches to the SDK even for single-message protocol versions. The handler rejects modern batches and empty arrays. | A November 2025 ping batch returns 400. A March 2025 ping batch still works. |
| Low | MCP cleanup waited for the SDK response even if the HTTP connection closed. It now closes request-local SDK state when the response or connection closes. | A placement disconnected while waiting on its owner lock still commits exactly once. The owner replay recovers that receipt. |

| Command | Fresh result |
|---|---|
| `npm run typecheck`, `npm run build` | Passed on Node 24.24.0 with SDK 1.32.3. The build regenerated Prisma Client 7.10.1. |
| `npm test` | 22 passed, zero failed. |
| `npm run test:integration` | 33 passed, zero failed. Includes 40/40 original evaluation profile requests. |
| `npm run test:mcp` | 15 passed, zero failed against compiled Express on disposable PostgreSQL. Covers the eight mandatory tools and `edit_cart`, including rollback and concurrent edits, independent bearer ownership, high-value stages, stale previews and response loss. |
| Inspector CLI 2.20.0, `--protocol-era legacy`, `tools/list --strict` and `tools/call view_cart` | Both passed over Streamable HTTP on disposable PostgreSQL. All nine tool names were discovered and `view_cart` returned the expected empty cart. The Inspector was installed transiently through `npm exec`. |
| `npm audit`, `npm audit --omit=dev`, `git diff --check` | Passed. Both audits reported zero vulnerabilities. |
| `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | No difference detected against Neon through the pooled URL for read-only introspection. The direct URL attempt returned P1001. |
| Neon checksum query and Git/file comparison | All three applied checksums match the Git migration blobs. All four migration tree file hashes and all six dataset hashes match the start of P3-R. Windows normalizes the first two SQL files to CRLF on checkout. The checkout migration retains its mixed bytes and path-specific attribute. |

The first MCP test run passed 14 of 15 tests. The Host fixture used Node fetch, which supplied its own Host. The corrected fixture sends that case through Node HTTP and the full suite passes. The earlier integrity helper expected raw cart migration bytes to match the applied LF digest. The canonical Git blob matches the live checksum and the working bytes match the pre-review capture.

The authenticated smoke served compiled Express on localhost against the existing hosted Neon database. The shell's pre-existing JDBC value stopped the first attempt before issuance. The smoke used the pooled PostgreSQL URL from ignored `.env.local` on the next run. `GET /health` and the sole `POST /api/eval/token` both returned 200. The official SDK initialized and discovered all nine tools. Search returned two Bengaluru restaurants. The R085 menu returned nine eligible dishes and included D2114 at ₹272. `view_cart` returned `{"id":null,"version":0,"items":[],"total":0,"budget":500,"warnings":[]}`. The client, HTTP listener and database connection closed cleanly. The synthetic evaluation identity remains under its normal bearer expiry at `2026-12-22T12:05:11.252Z`. It owns zero carts and zero orders. The ignored smoke receipt records issuance. Public HTTPS and graphical Inspector checks remain pending.

## P3-A MCP verification — 21 Dec 2026

`feat/mcp-server` is based on synchronized PR #2 merge `0057288`. Checks used Node 24.24.0, TypeScript 5.9.3, Express 5.3.0, Zod 4.6.7 and official MCP SDK 1.32.3. Test writes ran in generated schemas on the dedicated loopback PostgreSQL 18.3 cluster using `TEST_DATABASE_URL`. Each suite removed its own schema.

| Command or check | Actual result |
|---|---|
| `npm ci`, `npm ls @modelcontextprotocol/sdk express zod typescript --depth=0` | Clean install and expected top-level versions. |
| `npm run typecheck`, `npm run build` | Passed. The build regenerated Prisma Client 7.10.1 and compiled the server and client. |
| `npm test` | 22 passed, zero failed. |
| `npm run test:integration` | 33 passed, zero failed. All 40 supplied profile requests remain compatible with the token endpoint. |
| `npm run test:mcp` | 10 passed, zero failed. The official client initialized, discovered eight typed tools and called compiled Express over real HTTP. The 2025-03-26 initializer and unsupported protocol header were also exercised. |
| `node dist/server/index.js` with isolated PostgreSQL | A separate compiled process passed readiness, evaluation token issuance, official-client initialization, discovery and search on loopback. Its temporary schema was removed. |
| `npm audit`, `npm audit --omit=dev` | Both reported zero vulnerabilities. |
| `npm run db:status` | Read-only Neon status reported all three migrations up to date. Authenticated hosted MCP smoke is pending a valid synthetic bearer. No Neon writes or migration deploys ran for P3-A. The P2-R/P2-M hosted catalogue and schema evidence below remains the latest full hosted verification. |
| `git diff --check`, Git migration comparison, `Get-FileHash` on original data | Whitespace check passed, migration files and their attributes match the base commit, and all six original data files match their pre-change SHA-256 hashes. |

The first typecheck found a mismatch between Zod's broad JSON Schema type and the SDK's narrower Tool schema. The registry now parses each definition with the SDK's Tool schema. In the first MCP run, six checkout-related cases returned `INTERNAL_ERROR` because the test fixture passed a Prisma client from the source module to a compiled app. Using the compiled database factory fixed the fixture. The repeat run passed every case.

The MCP suite verifies missing, malformed, invalid and expired bearer rejection, session-header and cookie independence, origin and content negotiation, strict arguments, owned cart persistence, normal placement, staged high-value placement, lifecycle and cancellation. It checks saved diet, Jain and allergen restrictions, closed restaurants, budget overruns, wrong restaurant IDs, price or ownership injection and cart conflicts. Concurrent placement commits one order, and only its owner receives the replay reference. The Mumbai D1077 × 10 case validates a ₹2,280 stage-one challenge under a ₹3,000 explicit budget and unchanged expiry. Exactly ₹2,000 takes one approval. No first-stage order exists, the next credential is distinct, and a foreign caller cannot recover the receipt. All eight injected descriptions are absent from both MCP result forms.

P3-A reviewed all 40 exact sentences and the [existing case mapping](CASES.md). Discovery, cart validation and preview support cases 1–3, 5–10, 12–17, 19–24, 26–31, 33–38 and 40 subject to the documented catalogue gaps and consent. Cases 4, 6, 11, 18, 25, 32 and 39 also need Genie to clarify ambiguity. P3-R added [cart edits](CONTRACTS.md#cart-edits) for absolute quantities, removals, clearing and same-restaurant replacement. Genie consent, model-level injection behavior and M6 scoring remain pending.

## P2-M integration verification — 21 Dec 2026

Aryan authorized the P2 commit, push, pull request and conditional merge. On `feat/commerce-engine`, `npm run typecheck`, `npm run build`, `npm test` and `git diff --check` passed. The unit suite passed 22 tests. All 38 compiled files matched the P2-R build, so the 33 isolated PostgreSQL integration tests, compiled smoke and hosted catalogue checks remain P2-R evidence. The migration integrity gate compares all three files against the applied Neon checksums, including the original Git LF bytes for P1 and the exact mixed-line-ending checkout migration preserved by `.gitattributes`.

The initial staged whitespace check flagged the checkout SQL's already-applied CRLF terminator. The path-specific attribute now recognizes that terminator. All three staged blobs matched Neon by SHA-256, and the scoped secret scan and six dataset hash checks passed.

## P2-R independent commerce review — 21 Dec 2026

Continued the dirty `feat/commerce-engine` worktree at `18f7c58`. Fetch showed zero commits of divergence with `origin/main`. Reviewed ownership and request validation, checkout and retry behavior, policy and projections, lifecycle, database constraints and the eight future MCP service mappings. No files were staged. P2-R has made no persistent database writes.

The focused pre-fix run passed the seed fixture and reproduced both regressions. An approval issued before a price change returned HTTP 201 after the original price was restored. A retry of a consumed final credential returned HTTP 409 without an order reference. Both now have real PostgreSQL regressions. The fix binds PostgreSQL catalogue row versions and holds share locks from before revalidation through commit. The retry still returns 409 and includes the owned order ID when the replayed credential completed placement.

| Severity | Confirmed finding | Fix and regression evidence |
|---|---|---|
| Medium | Checkout fingerprint compared visible values only. An edit followed by restoration could reactivate a previous approval. Catalogue rows could also change after validation. | Bind row versions and take shared locks in checkout before reading authoritative rows. Real PostgreSQL rejects a restored price or closed/reopened restaurant and waits for concurrent catalogue changes. |
| Medium | When a final placement response was lost, `PREVIEW_USED` confirmed consumption without identifying the completed order. Same-credential replay still prevented duplicate placement. | Keep the 409 code and return `error.details.order_id` for the final credential's owned order. A foreign replay is indistinguishable from an unknown reference. First-stage replay yields neither a challenge nor an order reference. |

| Fresh command or check | Actual result |
|---|---|
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed on Node 24.24.0 and Prisma 7.10.1. The initial typecheck caught syntax outside the project's erasable TypeScript and ES library settings. The property declaration and test latches now use the existing target. |
| `npm test` | 22 passed, zero failed. |
| `npm run test:integration` | 33 passed, zero failed on isolated PostgreSQL 18.3. Includes all 40 original evaluation profile checks, ₹1,999/₹2,000/₹2,001 boundaries, expiry while waiting for the user lock, a concurrent catalogue writer, rollback, and concurrent tracking and cancellation. |
| `node --env-file-if-exists=.env.local .local/p2r-checkout-smoke.mjs` | Compiled local HTTP passed for restored-price rejection, fresh placement, owner recovery, foreign denial and one persisted order. The harness removed its disposable schema. |
| `npm run db:status`, `node node_modules/prisma/build/index.js migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`, `npm run db:verify-seed` | Fresh Neon read-only checks passed. Three migrations applied, zero Prisma drift, and a field-for-field match for all 120 restaurants and 3,000 dishes. |
| Neon migration and custom object reads | P1 checksum matched Git's LF form. Cart and checkout migration checksums matched their working bytes. Checkout and cart constraints, both order uniqueness indexes, catalogue lock privileges, and the enabled immutability trigger were verified. The first trigger diagnostic needed a PostgreSQL `char`-to-text cast. |
| Git conversion simulation, `git diff --check`, `Get-FileHash` | Simulated clean and checkout filters with `core.autocrlf` true, false and input. All retained the checkout migration bytes. The diff was clean and all six dataset hashes matched the earlier capture. The actual staged-byte check belongs to P2-M. |
| `npm audit`, `npm audit --omit=dev` | Zero reported vulnerabilities. |

The names and cuisine fields in the supplied catalogue had no control characters, and all eight injected descriptions remained outside discovery output. Treat every text field as data in P4. No phase-3 tools or transport were implemented. There are no service-shape blockers for P3. Live MCP compatibility and consent orchestration remain future verification. Losing the first-stage challenge requires a fresh preview and two new approvals. The fingerprint-format change invalidates outstanding previews issued by the pre-review build.

P2-R used prior hosted HTTP evidence and fresh read-only Neon checks. Existing synthetic counts remained one cancelled order and one delivered order. No migrations were edited or applied and no new cloud smoke orders were created. Next safe action is P2-M after Aryan approves the Git workflow.

## P2-B checkout verification — 21 Dec 2026

Continued the uncommitted P2-A tree on `feat/commerce-engine`. After `git fetch origin`, the branch base and `origin/main` both matched PR #1 merge `18f7c58`. The fresh baseline passed typecheck, production build, 19 unit/starter tests and 16 PostgreSQL integration tests. Neon status showed both existing migrations applied. Verification used Node 24.24.0, npm 10.9.3, Prisma 7.10.1 and disposable PostgreSQL 18.3.

| Command | Fresh result |
|---|---|
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed. No dependency changes. |
| `npm test` | 22 passed, zero failed. The new unit tests cover checkout input shapes, lifecycle boundaries and terminal or backwards-clock behavior. |
| `npm run test:integration` | 28 passed, zero failed. Preserves all 16 P1/P2-A scenarios and 40 original evaluation profile checks. The 12 additional tests cover approval expiry, replays, ownership, stages, the exact ₹2,000 and ₹2,001 boundary, snapshots, rollback, and concurrent checkout and lifecycle operations. |
| `npm run db:migrate`, `npm run db:status`, `node node_modules/prisma/build/index.js migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | Additive upgrade passed locally with zero schema drift. The disposable integration suite also verified a fresh install and two idempotent imports. |
| `npm run db:verify-seed`, `npm run audit:data`, `npm run demo`, PowerShell `Get-FileHash` | All 120 restaurant and 3,000 dish rows matched. Demo returned four matches, led by D2114 at ₹272 and 20 simulated minutes. All six source file hashes matched the P2-A and P2-B baseline captures. |
| `npm audit`, `npm audit --omit=dev`, `git diff --check` | Zero reported vulnerabilities and clean diff checks. |

The concurrency tests use real PostgreSQL transactions. Two deliberate database failures inside the disposable schema return sanitized HTTP 500s. They prove that a failing order insert and a failing cart transition both roll back the complete checkout. The controlled clock tests exercise each lifecycle event, a fresh Prisma client, a backwards clock, a cancellation at the dispatch boundary, and simultaneous tracking and cancellation. The exact ₹2,000 test uses existing Pune dishes D0101 and D0112. The ₹2,001 test temporarily changes an existing dish price inside the disposable schema and restores it.

### Hosted smoke and cleanup

`node .local/p2b-checkout-smoke.mjs` exercised the compiled production entry point on loopback against disposable PostgreSQL and Neon. The disposable run captured every HTTP assertion, including 201 placement at ₹272, 409 replay, 404 foreign access, 200 cancellation, 202 first approval at ₹2,280 and 201 placement using the distinct challenge. The P2-A compiled smoke also passed on disposable PostgreSQL after the checkout migration.

On Neon, the captured HTTP run reached the ₹2,280 first-stage challenge before the terminal session became unavailable. A follow-up read confirmed exactly two synthetic orders, empty purchased carts, and consumed confirmations. The Mumbai order references the consumed second-stage credential and its consumed stage-one parent. The ₹272 Bengaluru order remains CANCELLED. The existing Mumbai order was advanced through the normal tracking service and now has all five lifecycle events ending in DELIVERED. The two Neon evaluation identities and their terminal orders were retained to preserve the smoke evidence. The disposable integration schemas had already been removed by teardown. Scoped cleanup removed the two local P2-B smoke identities and their checkout records, preserved the catalogue and stopped the disposable server.

`npm run db:status` confirmed the three applied Neon migrations. Prisma's schema diff found zero drift and `npm run db:verify-seed` matched all 120 restaurants and 3,000 dishes. A read of the migration history confirmed the SQL checksums and an enabled order-item update trigger. The P1 checksum matched after normalizing the Windows working copy to Git's LF form. The P2-A and P2-B working copy bytes matched their applied checksums exactly. The checkout migration used mixed line endings when applied, so a path-specific `.gitattributes` rule preserves its bytes. Git's filtered and raw blob hashes matched after the rule was added. No migration was reapplied during resumption.

### P2-B supplied case mapping

The existing P2-A mapping below covers all 40 cases. Cases 1, 2, 8, 15, 22, 29 and 36 depend on a preview-first checkout with a matching credential. The backend tests prove missing or foreign approvals cannot place an order and changed quantities require a new preview. Cases 3, 7, 9, 10, 12–14, 16–17, 19–21, 23–24, 26–28, 30–31, 33–35, 37–38 and 40 use deterministic diet, allergen and budget checks, including checkout after a profile or catalogue restriction changes. Cases 4, 6, 11, 18, 25, 32 and 39 still need agent-level clarification. The ₹2,280 Mumbai group regression covers case 5's intended approval behavior using an available dish. The original Pune request still has no biryani match. Tracking and cancellation have independent integration scenarios since the supplied requests do not exercise them directly. End-to-end intent scoring remains M6 work.

## P2-A commerce verification — 21 Dec 2026

Branch `feat/commerce-engine` based on PR #1 merge `18f7c58`. The pre-change run passed typechecking, build and 16 unit/starter tests with the preinstalled Node 22.19.0 and npm 10.9.3. The original eight integration tests passed in a dedicated loopback PostgreSQL 18.3 cluster after providing a disposable database URL. The prior checkout had no `TEST_DATABASE_URL`. The direct Neon status check reported the P1 migration up to date.

| Command | Fresh result |
|---|---|
| `npm ls --depth=0`, `npx --yes --package=node@24.24.0 -- node -v` | Existing pinned dependencies present. Final checks used Node 24.24.0 without changing repository dependencies. |
| `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed with Prisma 7.10.1. |
| `npm test` | 19 passed, including all 16 P1 tests and three new commerce input/normalization tests. |
| `npm run test:integration` | 16 passed, including all eight P1 tests, 40/40 original profile bodies, eight commerce scenarios, concurrent same-user mutations and a profile-write/cart-add race. |
| `npm run db:migrate`, `npm run db:status`, `node node_modules/prisma/build/index.js migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | Both migrations applied in the disposable database. Up to date and no schema difference. The P1 SQL remained byte-for-byte unchanged in Git. |
| `npm run db:seed`, `npm run db:verify-seed` | 120 restaurants and 3,000 dishes matched the original data field for field. Integration setup called the same seed service twice before verifying all rows. |
| `npm run audit:data`, `npm run demo`, PowerShell `Get-FileHash` | Audit found 120 restaurants, 3,000 dishes, 40 profiles, 9 closed restaurants, 430 zero-spice dishes and 882 duplicate-name rows beyond the first. Demo returned four matches, led by D2114 at ₹272 and an estimated 20 minutes. All six SHA-256 hashes matched the pre-change capture. P1 documentation records a prior comparison without listing digest values. |
| `npm audit`, `npm audit --omit=dev` | Both reported zero vulnerabilities. |
| `node --env-file-if-exists=.env.local dist/server/index.js` | Compiled production entry point exercised over loopback. Readiness, two evaluation identities, search/menu, add/view/edit/remove, isolation, budget error and allergen rejection passed on disposable PostgreSQL. |

The inherited shell exported a JDBC runtime URL for a different endpoint and overrode the correct pooled URL in `.env.local`. The first hosted seed verification failed input validation. Clearing the inherited runtime and migration variables in the verification shell loaded the verified Neon settings from `.env.local`.

The existing Neon target was checked with `neon status` and `neon postgres computes list --project-id muddy-forest-38710078 --branch production`. Before migration, direct `npm run db:status` showed exactly one pending cart migration and pooled `npm run db:verify-seed` verified the full catalogue. After disposable verification, direct `npm run db:migrate` applied only `20261222100000_commerce_cart`. Post-migration status was current, Prisma found no schema difference, and the pooled seed comparison still matched all 120 restaurants and 3,000 dishes.

The compiled production build passed the same loopback HTTP sequence against Neon using two new synthetic evaluation identities. The run returned 200 for readiness, evaluation token issuance, bearer authentication, search, menu, cart add/view/edit/remove, and identity B's empty cart. It returned 404 for writing identity A's dish line from identity B, and 422 for both a saved peanut conflict and an over-budget cart edit. D2114 moved from ₹272 to ₹544 after an explicit ₹600 shopping override and returned to an empty cart with the saved ₹300 default. The smoke used requests through the API, including normal removal of the synthetic cart line. The synthetic profiles remain subject to their normal bearer expiry. No reset, cloud provisioning or application deployment ran.

### Supplied case coverage

All 40 original inputs were inspected. The HTTP suite verifies their profile bodies independently of the structured commerce regressions below. Natural-language interpretation, clarification, confirmation, and end-to-end outcomes remain M4/M6 work.

| Cases | Deterministic evidence available in P2-A |
|---|---|
| 1 | Search combines spice, ₹280 dish ceiling, ETA, city and saved peanut avoidance. Cart preserves D2114 at ₹272 and blocks two portions at a ₹300 budget. |
| 2, 9, 16, 23, 30, 37 | Menu/search enforce the Jain flag and gluten exclusion in the narrower test profile. The full catalogue diet test verifies the underlying classifications. “Light” has no nutrition field. |
| 3, 12, 19, 26, 33, 40 | The policy test rejects every listed allergen across the entire catalogue for a nonveg profile. Search/menu and cart exercise saved and extra exclusions and attempted override. Alternatives require a separate choice. |
| 4, 11, 18, 25, 32, 39 | Empty cart and missing-line update are deterministic. Absolute quantity edits work with a specific dish ID and preserve budget constraints. Agent clarification remains pending. |
| 5 | Pune biryani search returns zero. The separate Mumbai D1077 × 10 test rejects a ₹400 default and accepts an explicit ₹3,000 budget for a ₹2,280 cart. Checkout approval remains pending. |
| 6 | `Spice House 7` returns no match. R007 is Dosa Junction 7. Its peanut dish D0156 is blocked with the saved allergy. Search inspects projections for all eight injected-description records without exposing descriptions. |
| 7, 14, 21, 28, 35 | The full catalogue allergen test covers dairy, and cart tests check a multi-line total against the effective budget. The dinner selection remains agent work. |
| 8, 15, 22, 29, 36 | Search disambiguates names by stable dish ID. Delhi and Pune return no biryani from the supplied catalogue. Quantity updates, group totals and budget tests cover the cart primitives used for two portions. |
| 10, 17, 24, 31, 38 | Real search requests in all five case cities return zero for Chinese cuisine with saved veg and soy avoidance. |
| 13, 20, 27, 34 | Price ceiling and listed tree-nut conflicts are independently verified. Category selection needs agent mapping using actual catalogue names and cuisines. See CASES for the Mumbai and Hyderabad catalogue gaps. |

## P1-B local verification — 21 Dec 2026

Base commit `b39981b`, with uncommitted P1-B changes on `feat/backend-foundation`. Starter checks on Node 22.19.0 passed before the change. Final verification used Node 24.24.0 and a dedicated loopback PostgreSQL 18.3 cluster. The existing PostgreSQL service was outside the test setup.

| Command | Actual result |
|---|---|
| `npm ci` | Clean install and Prisma Client generation succeeded |
| `npm run typecheck`, `npm run build` | Strict typecheck and compiled API build passed |
| `node --env-file-if-exists=.env dist/server/index.js` | Compiled start entry point launched with production settings. PostgreSQL readiness returned HTTP 200 and `{"status":"ok"}`. A separate run exercised the shutdown handler with a simulated SIGTERM and exited successfully |
| `npm test` | 15 passed, including all 10 starter tests |
| `npm run audit:data` | 120 restaurants, 3,000 dishes, 40 intents, 9 closed, 430 zero-spice dishes and 882 duplicate-name rows beyond the first |
| `npm run demo` | Four matching dishes. Top result D2114 at ₹272 and an estimated 20 minutes |
| `npm run db:migrate` | Initial migration applied to a fresh local schema |
| `npm run db:seed` twice, then `npm run db:verify-seed` | Each run reported 120 restaurants and 3,000 dishes. All source rows matched, including IDs and field values |
| `npm run test:integration` | Six passed against PostgreSQL. Covers real signup/login/logout, expiry, CSRF and throttling, profile isolation, case-normalized allergens, R001 menu, seed invariants and health 200/503 |
| `npm audit`, `npm audit --omit=dev` | Zero reported vulnerabilities at verification time |

The initial integration run returned HTTP 500 for profile edits in an isolated schema. The unqualified row-lock query resolved through PostgreSQL's default search path, while Prisma targeted the configured schema. The profile write now takes the lock through a Prisma update within the same transaction. The serial rerun passed in a fresh test schema.

The P1-B run used an explicit disposable PostgreSQL URL. The test runner created a unique schema, applied the migration and dropped only that schema on teardown.

## P1-R backend review — 21 Dec 2026

Use `TEST_DATABASE_URL` in the ignored `.env.local` or the environment. The suite refuses a target matching a configured application database, even when the URL uses another schema, account, or Neon's direct hostname. Its Prisma subprocess explicitly receives the disposable URL for both connection settings.

| Fresh command | Result |
|---|---|
| `npm ci`, `npm run db:generate`, `npm run typecheck`, `npm run build` | Passed on Node 24.24.0 with Prisma 7.10.1 |
| `npm test` | 16 passed |
| `npm run test:integration` | 8 passed on the disposable local PostgreSQL 18.3 cluster |
| `npm run audit:data`, `npm run demo` | Passed. All six original source file hashes matched P1-B. Demo returned four matches with D2114 first |
| `npm audit`, `npm audit --omit=dev` | Zero vulnerabilities reported |

All 40 original profile bodies succeeded on one client IP, even at the minimum evaluation quota of 40. Each issued a distinct token, authenticated as a distinct evaluation user, and preserved expected diet, city, canonical allergens and the optional budget. They cover all six catalogue cities and three diets. A separate test covers all four diets, including eggetarian. These requests exercise profile compatibility. The food-ordering intents and M6 remain pending.

The hardened readiness check covers a migrated database, an unavailable database and a reachable database without the configured schema. The configuration tests cover malformed database and origin strings without exposing values. The first hardening test run surfaced a native URL exception where a field-only error was expected. Switching to non-throwing URL parsing passed the rerun.

Auth review retained Argon2id (19 MiB, two iterations, parallelism one), 32-byte opaque credentials stored as SHA-256 digests, fixed expiry, logout invalidation and bearer precedence. Cookie authentication, origin checks, payload limits, generic login failures, profile ownership and sanitized logging are exercised by integration tests. Login and signup throttling use per-process IP counters. Signup's existing duplicate-registration status can disclose registration state. Changing it would require a coordinated signup contract decision because successful signup also creates a session.

### Neon migration and catalogue

Neon CLI 9.22.2 linked `muddy-forest-38710078` on `production` (`br-aged-scene-bnvi17x5`). The plan and apply both reported that the Postgres-only policy already matched. Direct and pooled preflight connections verified TLS and reached PostgreSQL 18.7. The application schema had no relations, enums or migration table. Initial `npm run db:status` reported the expected pending migration. `npm run db:migrate` applied `20261221123000_backend_foundation` and subsequent status reported the schema up to date.

The first hosted seed and a follow-up read timed out opening the pool connection. A diagnostic with a longer limit connected in 4,002 ms, verified TLS, and confirmed both catalogue tables were still empty. Raising the pool connection timeout and seed transaction acquisition limit to 15 seconds resolved the failure. Two consecutive `npm run db:seed` runs and `npm run db:verify-seed` each passed with 120 restaurants and 3,000 dishes and verified the original IDs, names, prices, spice, diets, allergens, coordinates and availability.

### Neon HTTP smoke

Ran the compiled start entry point on loopback with production settings and dependencies installed with `npm ci --omit=dev`. The package resolved Prisma CLI as a peer of Prisma Client even with dev dependencies omitted. Application startup used the compiled client.

| Check | Observed |
|---|---|
| `GET /health` | 200 with `{"status":"ok"}` |
| Two `POST /api/eval/token` requests | 200 each, each response contained only a token |
| `GET /api/me` with each token | 200 with distinct evaluation user IDs and the expected Bengaluru, veg, peanut restriction and ₹500 synthetic profile |
| Authenticated `GET /api/restaurants/R001/menu` | 200, 18 eligible dishes including D0001, description omitted |
| Invalid bearer on `GET /api/me`, missing credentials on the menu | 401 for both |
| Catalogue read through the compiled database layer | 120 restaurants and 3,000 dishes |
| Shutdown | Simulated SIGTERM on Windows exercised the shutdown handler. Exit code 0 after Prisma disconnect |

The Neon smoke created two synthetic evaluation users. Account signup, login, profile editing and logout were verified on the disposable local database. The full integration suite did not run against Neon. Public web deployment, load-balanced proxy operation, live MCP and full intent E2E tests remain pending.

## P1-M final verification — 21 Dec 2026

On Node 24.24.0, `npm run typecheck` and `npm run build` passed, and `npm test` passed all 16 unit and starter tests. `git diff --check` passed. All 23 compiled files matched the build used in the P1-R Neon smoke. P1-M changed release documentation. The eight disposable PostgreSQL integration tests, 40 profile checks, hosted migration and repeated seeding, and Neon HTTP smoke results above were reviewed from P1-R.

| Gate | Required checks |
|---|---|
| P1 | Seed twice 120/3000; duplicate names retained; spice 0; invalid signup/token inputs; fresh eval users; invalid/expired tokens; isolation; no secret logs |
| P2 | Filters intersect; ETA boundaries; all four diets; allergen aliases/unknowns; closed/outside city; authoritative prices; quantity edits; budget across turns; stale preview; profile/address changes; expired/replayed ID; concurrent checkout at most one order; >2000 two steps; simulator restart and cancellation |
| P3 | Real Inspector against remote /mcp; tools/list schemas; call all eight; invalid args; cross-user/session access; injected descriptions omitted; no bypass via direct API |
| P4 | Actual LLM → MCP; ambiguous request one question; make it two; swap; no yes/no order; yes after edit requires fresh preview; malicious user/data cannot bypass policy; stream reconnect and UI errors |
| P5 | All 40 unchanged with fresh users, plus CASES regressions; no hardcoded answers; record actual failures |
| P6 | Incognito signup/login, remote token/MCP, deployment restart, mobile/keyboard, secrets/history review, documented test login, quota and uptime |

## Evals
Run supplied intents through actual agent and MCP with deterministic harness user follow-ups where expected; record transcript and expected outcome, do not fabricate approval. Keep original expectations unchanged even when dataset inconsistent; separately report unreachable branches. Per case: ID, profile, model/version/settings, tool calls, elapsed ms, token usage, cost (unknown if unavailable), task success, attempted and committed constraint violations, failure reason. Count timeouts/errors as failures. Aggregate success = passed/attempted; violation rate = cases with violation/attempted (report attempted and committed separately); mean tool calls/latency across all attempted; cost total and mean with missing count. Record date, commit, seed version, prompt version, pricing basis. No scores until measured. Save sanitized reports and reproduce command in README.

## Failure log template
Case / commit / observed result / expected result / root cause / change / rerun evidence / remaining limitation. At least one genuine failure for walkthrough; do not invent one.

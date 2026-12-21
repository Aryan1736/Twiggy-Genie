# Operating workflow
Human owns merge, deployment and scope. ChatGPT plans and reviews; Codex implements backend; Antigravity implements frontend. Use Instant for routine planning/prompts and stronger reasoning only for hard decisions/reviews if needed; actual allowance/model availability depends on account. Never assume a chat remembers current code.

## Each task
Read AGENTS and current status; identify a task ID and acceptance tests. Inspect actual code and Git. Make a small change on owned branch. Run checks. Review diff with human. Record actual results, decisions, AI usage, blockers and next task. Human commits only reviewed changes. No synthetic commit dates or history.

## Branch policy

Keep `main` stable, reviewed and tested. Agents develop every major feature on a dedicated `feat/` branch and do no feature implementation on `main`. Bug fixes may use `fix/` branches. Maintenance and deployment may use `chore/` branches.

Inspect Git status and local and remote branches first. Protect existing changes. With a clean tree, run `git switch main` and `git pull --ff-only origin main` before creating a feature branch. For P1-B use `feat/backend-foundation`. When resuming existing work, inspect both local and remote state and use fast-forward-only updates when possible. Ask the owner before risking existing work or reconciling divergent histories. Verify the active branch before edits.

Commit, push, pull request creation, merging and deployment all require Aryan's approval. Include the active branch, Git status and changed files in every handoff.

When continuing an existing dirty feature branch, fetch and compare its base with `origin/main` before editing. If upstream advanced, pause for coordination. Keep all database target changes separate from Git branch operations. On Neon, inspect the linked target and plan before applying its service policy. Inspect migration status and schema before migrating persistent data. Use `.env.local` locally and a separate `TEST_DATABASE_URL` for integration tests.

## Sequential development

Aryan chose one active major feature branch in the existing working tree. Complete implementation, owner review and merge before starting the next branch. Keep P4-A, P4-B, P4-C, P4-R and P4-M on `feat/genie-agent`. Frontend and Antigravity work start after the P4 merge. The human coordinates shared documentation and integration.

## Roadmap (IST)
| Task | Date | Owner | Exit gate |
|---|---|---|---|
| P1-B | Dec 21 | Codex | DB migrations, repeatable seed, auth, eval token, isolation tests, health |
| P2-A | Dec 22 | Codex | Search, menus, cart edits, policy and budget, isolated PostgreSQL verification |
| P2-B | Dec 22 | Codex | Preview, confirmations, transactional placement, tracking and cancellation |
| P2-R / P2-M | After P2-B | Codex / Human | Review checkout concurrency, expiry and replay, ownership, rollback, lifecycle boundaries and regressions before owner-approved Git integration |
| P3 | Dec 23 | Codex | Remote MCP eight tools, real Inspector test, auth/replay tests, early deployment |
| P4-A / P4-B / P4-C | Sequential | Codex | Trusted state and consent, then live model via MCP, then chat and traces |
| P4-R / P4-M | After P4-C | Codex / Human | Security and behavior review, then owner-approved Git integration |
| P5 | After P4 merges | Antigravity, then Codex | Frontend integration, then all 40 evals and fixes |
| P6 | Dec 26 | Both | Security, restart, remote incognito, docs, accessibility, walkthrough rehearsal |
| P7 | Dec 27 | Human | Final verification, submission target 18:00 IST, deadline 23:59 |

Do not start bonus work until mandatory path works live. If behind, drop group ordering/weather/voice first; protect MCP, guardrails, evals and walkthrough.

P4-R reviews the implemented chat contract, idempotency and uncertain checkout recovery, account authentication and CSRF, public trace projections, and streaming through the intended proxy. P5 uses that contract after the P4 merge.

## Handoff template
Task ID / branch / commit (if human committed):
Git status:
Changed paths and rationale:
Acceptance evidence (commands and results):
Unrun checks / blockers:
Contract or decision changes (approval reference):
Known limitations:
Next task and dependencies:
Walkthrough: explain request flow, failure mode and test.

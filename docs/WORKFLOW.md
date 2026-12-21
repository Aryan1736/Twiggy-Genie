# Operating workflow
Human owns merge, deployment and scope. ChatGPT plans and reviews; Codex implements backend; Antigravity implements frontend. Use Instant for routine planning/prompts and stronger reasoning only for hard decisions/reviews if needed; actual allowance/model availability depends on account. Never assume a chat remembers current code.

## Each task
Read AGENTS and current status; identify a task ID and acceptance tests. Inspect actual code and Git. Make a small change on owned branch. Run checks. Review diff with human. Record actual results, decisions, AI usage, blockers and next task. Human commits only reviewed changes. No synthetic commit dates or history.

## Branch policy

Keep `main` stable, reviewed and tested. Agents develop every major feature on a dedicated `feat/` branch and do no feature implementation on `main`. Bug fixes may use `fix/` branches. Maintenance and deployment may use `chore/` branches.

Inspect Git status and local and remote branches first. Protect existing changes. With a clean tree, run `git switch main` and `git pull --ff-only origin main` before creating a feature branch. For P1-B use `feat/backend-foundation`. When resuming existing work, inspect both local and remote state and use fast-forward-only updates when possible. Ask the owner before risking existing work or reconciling divergent histories. Verify the active branch before edits.

Commit, push, pull request creation, merging and deployment all require Aryan's approval. Include the active branch, Git status and changed files in every handoff.

When continuing an existing dirty feature branch, fetch and compare its base with `origin/main` before editing. If upstream advanced, pause for coordination. Keep all database target changes separate from Git branch operations. On Neon, inspect the linked target and plan before applying its service policy. Inspect migration status and schema before migrating persistent data. Use `.env.local` locally and a separate `TEST_DATABASE_URL` for integration tests.

## Parallel work
Parallel agents must use separate branches and preferably separate Git worktrees. From synchronized main, for example, use `git worktree add -b feat/web-foundation ../Twiggy-Genie-web main` for a new frontend branch. For an existing backend branch, use `git worktree add ../Twiggy-Genie-backend feat/backend-foundation` only when it is not checked out elsewhere. Ignored data and `.env.local` must be configured locally in each worktree that needs them. Each agent edits owned paths. The human coordinates shared docs and reviews integration. Run concurrent work only in separate working trees.

## Roadmap (IST)
| Task | Date | Owner | Exit gate |
|---|---|---|---|
| P1-B | Dec 21 | Codex | DB migrations, repeatable seed, auth, eval token, isolation tests, health |
| P1-W | Dec 21 | Anti | Responsive mock workspace, typed adapter, build passes |
| P2-A | Dec 22 | Codex | Search, menus, cart edits, policy and budget, isolated PostgreSQL verification |
| P2-B | Dec 22 | Codex | Preview, confirmations, transactional placement, tracking and cancellation |
| P2-R / P2-M | After P2-B | Codex / Human | Review checkout concurrency, expiry and replay, ownership, rollback, lifecycle boundaries and regressions before owner-approved Git integration |
| P3 | Dec 23 | Codex | Remote MCP eight tools, real Inspector test, auth/replay tests, early deployment |
| P4 | Dec 24 | Both | Real agent via MCP, consent state, frozen web contract, streaming UI, multi-turn tests |
| P5 | Dec 25 | Both | All 40 evals, fixes, live tracking, optional low-risk bonus |
| P6 | Dec 26 | Both | Security, restart, remote incognito, docs, accessibility, walkthrough rehearsal |
| P7 | Dec 27 | Human | Final verification, submission target 18:00 IST, deadline 23:59 |

Do not start bonus work until mandatory path works live. If behind, drop group ordering/weather/voice first; protect MCP, guardrails, evals and walkthrough.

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

# Operating workflow
Human owns merge, deployment and scope. ChatGPT plans and reviews; Codex implements backend; Antigravity implements frontend. Use Instant for routine planning/prompts and stronger reasoning only for hard decisions/reviews if needed; actual allowance/model availability depends on account. Never assume a chat remembers current code.

## Each task
Read AGENTS and current status; identify a task ID and acceptance tests. Inspect actual code and Git. Make a small change on owned branch. Run checks. Review diff with human. Record actual results, decisions, AI usage, blockers and next task. Human commits only reviewed changes. No synthetic commit dates or history.

## Parallel work
From clean main in Git Bash, human may create separate worktrees: `git worktree add -b codex/phase1 ../Twiggy-Genie-backend main` and `git worktree add -b anti/phase1 ../Twiggy-Genie-web main`. Open respective folders in agents. Ignored data and .env do not copy automatically; copy locally only where needed. Each agent edits owned paths; shared docs coordinated by human. Merge backend then web after review, resolve conflicts deliberately, run integration tests. Alternatively use one folder sequentially, never concurrent edits/install. Do not merge uncommitted changes; do not force push.

## Roadmap (IST)
| Task | Date | Owner | Exit gate |
|---|---|---|---|
| P1-B | Dec 21 | Codex | DB migrations, repeatable seed, auth, eval token, isolation tests, health |
| P1-W | Dec 21 | Anti | Responsive mock workspace, typed adapter, build passes |
| P2 | Dec 22 | Codex | Commerce filters, cart edits, guardrails, preview/checkout transaction, simulator tests |
| P3 | Dec 23 | Codex | Remote MCP eight tools, real Inspector test, auth/replay tests, early deployment |
| P4 | Dec 24 | Both | Real agent via MCP, consent state, frozen web contract, streaming UI, multi-turn tests |
| P5 | Dec 25 | Both | All 40 evals, fixes, live tracking, optional low-risk bonus |
| P6 | Dec 26 | Both | Security, restart, remote incognito, docs, accessibility, walkthrough rehearsal |
| P7 | Dec 27 | Human | Final verification, submission target 18:00 IST, deadline 23:59 |

Do not start bonus work until mandatory path works live. If behind, drop group ordering/weather/voice first; protect MCP, guardrails, evals and walkthrough.

## Handoff template
Task ID / branch / commit (if human committed):
Changed paths and rationale:
Acceptance evidence (commands and results):
Unrun checks / blockers:
Contract or decision changes (approval reference):
Known limitations:
Next task and dependencies:
Walkthrough: explain request flow, failure mode and test.

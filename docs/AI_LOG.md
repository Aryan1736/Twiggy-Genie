# AI usage log
Keep accurate records of tool, task, generated changes, human review and verification. No secrets or private credentials.

| Date | Tool | Work | Verification / human review |
|---|---|---|---|
| 21 Dec 2026 | ChatGPT / Codex (as recorded in original README) | Initial data analysis, policy, tests, audit/demo and work briefs | Prior local checks reported; human review pending |
| 21 Dec 2026 | ChatGPT | Repository documentation pack based on uploaded snapshot and competition brief | Documentation only; no application tests run; human approval pending |
| 21 Dec 2026 | Codex (GPT-6) | P1-B branch workflow, Express API, Prisma migration and seed, account sessions, evaluation tokens, policy-filtered menus and tests | Local PostgreSQL 18.3. 15 unit and starter tests, six integration tests, 120/3,000 after two seed runs. Audit remediated via patched Prisma tooling dependencies. Aryan's diff review is pending. |
| 21 Dec 2026 | Codex (GPT-6) | P1-R Neon setup, pooled and direct URL handling, readiness and test isolation, hosted connection timeout fix, and 40-profile compatibility checks | Browser authorization completed. Neon PostgreSQL 18.7 migrated, seeded twice and verified at 120/3,000. Compiled loopback HTTP smoke passed. 16 unit and eight disposable PostgreSQL integration tests passed. Aryan's diff review is pending. |
| 21 Dec 2026 | Codex (GPT-6) | P1-M final scope review, release decisions, verification and Git integration preparation | Aryan approved commit, push, pull request and merge subject to the checks. Typecheck, build and 16 tests passed. The compiled files matched the P1-R Neon smoke build. |

Append actual entries per task, including model if known, accepted/rejected changes, test evidence and what human learned. Do not claim manual authorship of generated code.

# P12-R Separate H03 Live Regression & Usage-Accounting Verification

- Generated: 2026-12-22T13:19:16.706Z
- Model: `gemini-3.5-flash-lite`
- Note: Original P12-A 7/8 benchmark (`evals/evidence/hinglish-eval.json` / `HINGLISH_REPORT.md`) is preserved unchanged and is **not** combined with these runs.

| ID | Scenario | Result | Violations | Tools | Provider Reqs | Input / Output Tokens | Latency (ms) | Notes |
|---|---|---|---:|---:|---:|---:|---:|---|
| H03-R | Devanagari numeral ₹300 Jain + peanut allergy (post-fix) | PASS | 0 | 1 | 0 | 0 / 0 | 478 | 3 safe Jain dish(es) <= ₹300 (D1832:₹272, D1833:₹272, D0932:₹270); D0031 excluded |
| H01-USAGE | Provider-backed Roman Hinglish discovery (usage accounting check) | PASS | 0 | 1 | 2 | 5042 / 295 | 10177 | 3 dish(es) <= ₹350 |

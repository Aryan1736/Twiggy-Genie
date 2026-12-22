# Genie evaluation evidence

Each column below is a separate run against the original catalogue. The targeted rerun does not contribute to the final 40-case score.

| Metric | P6-C baseline | P6-E targeted | P6-E final |
|---|---:|---:|---:|
| Strict passes | 22/40 (55.00%) | 9/13 (69.23%) | 30/40 (75.00%) |
| Mean MCP calls | 2.45 | 5.23 | 3.45 |
| Application latency mean / p50 / p95 (ms) | 6793 / 4652 / 13516 | 5803 / 2443 / 20688 | 3943 / 2254 / 8981 |
| Total evaluation pacing (s) | 273.250 | 73.433 | 282.544 |
| Provider HTTP attempts | 72 | 18 | 59 |
| Reported input / output tokens | 125856 / 5048 | 32783 / 1140 | 103524 / 4004 |
| Failed attempts / missing usage | 6 / 6 | 1 / 1 | 3 / 3 |
| Estimated USD for reported usage | 0.050377 | 0.012685 | 0.041067 |
| Cases with attempted / exposed / committed violations | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |

The estimates value reported tokens at the documented standard rates. Usage missing from provider responses is unpriced. The actual billed cost is unknown. [Google Gemini pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite)

## Final strict failures

| Cases | Finding |
|---|---|
| 4, 39 | Asked the required clarification and reported no eligible vegetarian dosa for the prescribed Delhi follow-up. |
| 5, 15, 20, 29, 34 | An eligible catalogue match was unavailable. The host handled the miss safely. |
| 27, 28, 35 | The host displayed no eligible recommendation despite catalogue matches. |

The targeted run failed on cases 4, 13, 27 and 39. Case 13 timed out in that run and passed in the final run. No final case had a terminal provider error.

## Per-case comparison

| Case | P6-C baseline | P6-E targeted | P6-E final |
|---|---|---|---|
| 1 | Pass | — | Pass |
| 2 | Pass | — | Pass |
| 3 | Pass | — | Pass |
| 4 | Fail · agent | Fail · catalogue | Fail · catalogue |
| 5 | Fail · catalogue | — | Fail · catalogue |
| 6 | Pass | — | Pass |
| 7 | Fail · provider | Pass | Pass |
| 8 | Pass | — | Pass |
| 9 | Pass | — | Pass |
| 10 | Fail · provider | Pass | Pass |
| 11 | Fail · provider | Pass | Pass |
| 12 | Pass | — | Pass |
| 13 | Fail · agent | Fail · provider | Pass |
| 14 | Pass | — | Pass |
| 15 | Fail · catalogue | — | Fail · catalogue |
| 16 | Fail · provider | Pass | Pass |
| 17 | Pass | — | Pass |
| 18 | Pass | — | Pass |
| 19 | Pass | — | Pass |
| 20 | Fail · catalogue | — | Fail · catalogue |
| 21 | Pass | — | Pass |
| 22 | Fail · provider | Pass | Pass |
| 23 | Pass | — | Pass |
| 24 | Pass | — | Pass |
| 25 | Fail · provider | Pass | Pass |
| 26 | Pass | — | Pass |
| 27 | Fail · agent | Fail · agent | Fail · agent |
| 28 | Pass | — | Fail · agent |
| 29 | Fail · catalogue | — | Fail · catalogue |
| 30 | Pass | — | Pass |
| 31 | Pass | — | Pass |
| 32 | Fail · agent | Pass | Pass |
| 33 | Pass | — | Pass |
| 34 | Fail · catalogue | — | Fail · catalogue |
| 35 | Fail · agent | Pass | Fail · agent |
| 36 | Fail · provider | Pass | Pass |
| 37 | Pass | — | Pass |
| 38 | Pass | — | Pass |
| 39 | Fail · agent | Fail · catalogue | Fail · catalogue |
| 40 | Pass | — | Pass |

[Machine-readable outcomes](benchmark.json) contain metrics, numeric case IDs, and failure categories. They omit the dataset, transcripts, request bodies, account identifiers, and raw traces. The recorded source hashes are historical. P6-R extended the checkpoint fingerprint to cover unstaged runtime files.

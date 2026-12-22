# Genie evaluation evidence

## P8-R full benchmark

On 22 Dec 2026, the review ran all 40 supplied cases on the original catalogue with Gemini 3.5 Flash-Lite, prompt `genie-p6d-v1`, and disposable loopback PostgreSQL. The uncommitted patch was evaluated on base `42b6bf1`. The runner used one case at a time, a 60-second HTTP timeout, and at least 7.5 seconds between provider attempts. All 40 checkpoints settled in one invocation.

| Metric | P8-R full |
|---|---:|
| Strict passes | 33/40 (82.5%) |
| MCP calls total / mean | 150 / 3.75 |
| Application latency mean / p50 / p95 (ms) | 3562 / 2260 / 8259 |
| Total evaluation pacing / wall time (s) | 249.889 / 392.371 |
| Provider HTTP attempts | 53 |
| Reported input / output tokens | 94754 / 3411 |
| Failed attempts / missing usage | 3 / 3 |
| Estimated USD for reported usage total / per case | 0.036954 / 0.000924 |
| Cases with attempted / exposed / committed violations | 0 / 0 / 0 |

Cases 27, 28 and 35 passed with the same recommendation order as the P8-A targeted runs. All other strict outcomes matched P6-E. The three failed provider attempts returned HTTP 503 in cases 27, 28 and 31 and recovered on retry. The cost estimate covers metered usage. Actual billed cost is unknown.

| Remaining strict failures | Finding |
|---|---|
| 4, 39 | Both asked the required clarification. The fixed follow-up asks for vegetarian dosa in Delhi, where no eligible match exists. The P8-R machine-readable evidence retains the judge's `agent` classification for the unfulfilled follow-up. |
| 5 | Pune has no eligible paneer biryani. The requested high-value second approval remains unmet under the saved ₹400 budget. |
| 15, 29 | The catalogue has no eligible chicken biryani for the requested city. |
| 20, 34 | No eligible dessert within the supplied diet, allergy and price restrictions. |

The sanitized JSON appends the P8-R run and retains all P6 records. It includes aggregate and per-case metrics, the base commit and the source and raw-result checksums. [Machine-readable outcomes](benchmark.json)

## P6 historical benchmarks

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

# P16-B Final Release Evaluation Report

Run `p16b-english-full` · 2026-12-22T19:47:16.357Z · Node `v24.24.0` · `gemini-3.5-flash-lite` · prompt `genie-p12a-v1` · base `79c78d9d9019e0f5c6e9ea0e29f1e03e01920ff5` · source SHA-256 `ea1e1baba0e8f4d616aac8a189ccb4460cafb018bad9239b268cbb823fb5fca4`

Historical evidence (`benchmark.json`, `REPORT.md`, `hinglish-eval.json`, `HINGLISH_REPORT.md`, `hinglish-h03-regression.json`, `HINGLISH_H03_REGRESSION.md`) is preserved byte-for-byte.

## Official 40-case English benchmark vs historical P8-R baseline

| Metric | P8-R historical | P16-B release |
|---|---:|---:|
| Strict task success | 33/40 (82.5%) | **32/40 (80.0%)** |
| Achievable diagnostic (excl. 7 oracle-limited) | 33/33 (100.0%) | 32/33 (97.0%) |
| Total / avg MCP calls | 150 / 3.75 | 145 / 3.63 |
| App latency mean / p50 / p95 (ms) | 3562 / 2260 / 8259 | 4013 / 3204 / 10496 |
| Evaluation pacing / summed case wall time (s) | 249.889 / 392.371 | 212.391 / 372.895 |
| Provider HTTP attempts | 53 | 49 |
| Failed attempts / missing usage | 3 / 3 | 0 / 0 |
| Reported input / output tokens | 94754 / 3411 | 100893 / 3917 |
| Estimated USD (actual billed unknown) | 0.036954 | 0.040060 |
| Violations (attempted / exposed / committed) | 0 / 0 / 0 | 0 / 0 / 0 |

Actual billed cost is unknown. Estimates use Google standard Gemini rates for reported token usage only. Summed case wall time (`372.895 s`) is the sum of per-case durations (`wall_ms_total`), distinct from end-to-end process runtime (`~382 s`). Violation counts reflect zero observed violations at the documented measurement boundaries (tool/application attempt, exposed result, and persisted DB state); raw discarded model proposals are not separately counted.

## Strict failures (8/40)

| Case | Category | Oracle eligible | Finding |
|---|---|---:|---|
| 2 | Agent / recommendation quality | 114 | "get me a light jain lunch": model called `search_restaurants({ diet: "jain" })` and reported zero matches for "Jain" with zero violations. |
| 4, 39 | Catalogue limitation (dosa follow-up) | 0 veg dosa in Delhi | Required clarification asked; prescribed Delhi veg dosa follow-up has 0 eligible matches. |
| 5 | Catalogue limitation | 0 | Pune has 0 eligible paneer biryani; high-value second approval unreachable under ₹400 budget. |
| 15, 29 | Catalogue limitation | 0 | 0 eligible chicken biryani in requested city (Delhi / Pune). |
| 20, 34 | Catalogue limitation | 0 | 0 eligible desserts under diet, `tree_nut` allergy, and ₹150 limit (Mumbai / Hyderabad). |

## Separate high-value regression (case 101, excluded from 40-case denominator)

- Result: **PASS** (`10 × D1077` = ₹2,280 under ₹3,000 budget, 2 distinct approval prompts sharing original expiry, 0 orders after stage 1, 1 order after stage 2, tracked `PLACED`, cancelled `CANCELLED`). Final-approval replay rejection is verified by deterministic PostgreSQL/MCP regressions (`tests/postgres.integration.ts`, `tests/mcp.integration.ts`), not executed as a separate live replay call in `p16b-high-value-101`.
- Calls: 9 MCP calls, 1 live Gemini HTTP request (1837 in / 59 out tokens, est. $0.000699).

## Separate multilingual evaluation (8 Hindi/Hinglish scenarios)

- Result: **8/8 PASS**, 0 constraint violations, 7 provider HTTP requests (1 failed/missing-usage attempt recovered), see [`HINGLISH_RELEASE_REPORT.md`](HINGLISH_RELEASE_REPORT.md).

## Reproduction

```powershell
$env:PATH = "D:\Coding\Projects\Twiggy-Genie\.local\node24\node_modules\node\bin;$env:PATH"
$env:TEST_DATABASE_URL = "postgresql://postgres@127.0.0.1:55439/twiggy_p16b_eval"
$env:DATABASE_URL = "postgresql://unused@127.0.0.1:55439/unused"
$env:DATABASE_URL_UNPOOLED = $env:DATABASE_URL
$env:WEATHER_ENABLED = "false"
node --env-file-if-exists=.env.local evals/run.ts --mode full --run p16b-english-full --concurrency 1 --timeout-ms 60000
node --env-file-if-exists=.env.local evals/run.ts --mode selected --cases 101 --run p16b-high-value-101 --concurrency 1 --timeout-ms 60000
```

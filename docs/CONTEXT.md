# Time and weather-aware contextual recommendations (P14)

Twiggy Genie supports deterministic time- and weather-aware contextual recommendations integrated into the existing authenticated Genie agent and Genie Street welcome experience.

## 1. Architecture

| Module | Responsibility |
|---|---|
| `shared/context.ts` | Shared strict Zod schemas and DTOs for `GET /api/genie/context`, meal periods, weather summary, attribution, and contextual quick prompts. |
| `server/context/time.ts` | Explicit `Asia/Kolkata` meal-period resolver with injectable clock (`resolveTimeContext`). |
| `server/context/weather.ts` | Bounded Open-Meteo HTTPS client, WMO weather classifier, strict schema/freshness validation, in-memory cache, deduplication, and failure cooldown. |
| `server/context/recommendations.ts` | Catalogue-grounded dish classification, deterministic contextual ranking, welcome prompt builder, and truthful English/Hinglish/Hindi intro text. |
| `server/genie/language.ts` | Conservative `contextualRequest` intent parser for English, Roman Hinglish, and Devanagari Hindi. |
| `server/genie/service.ts` | Handles `GET /api/genie/context` and contextual chat turns using a single authenticated MCP `search_restaurants` call. |
| `web/src/components/chat/WelcomeView.tsx` | Compact Genie Street contextual greeting/city/weather strip, Open-Meteo attribution link, and contextual quick-craving cards. |

No database migrations, new LLM providers, extra LLM calls, or new MCP tools are introduced.

## 2. Meal period boundaries (`Asia/Kolkata`)

Resolved explicitly using `Intl.DateTimeFormat` with `timeZone: 'Asia/Kolkata'` and an injectable clock (never depends on OS timezone):

| Period | IST hours | Greeting |
|---|---|---|
| `breakfast` | 05:00–10:59 | Good morning |
| `lunch` | 11:00–14:59 | Good afternoon |
| `afternoon_snack` | 15:00–17:59 | Good afternoon |
| `dinner` | 18:00–22:59 | Good evening |
| `late_night` | 23:00–04:59 | Late-night cravings |

These are recommendation heuristics only and never imply restaurant operating hours. Restaurant availability comes strictly from the actual catalogue. An explicit meal request (e.g., breakfast at 8 PM) overrides the inferred current meal period.

## 3. Weather provider, terms & attribution

- **Provider:** [Open-Meteo Weather Forecast API](https://open-meteo.com/en/docs) (`https://api.open-meteo.com/v1/forecast`).
- **Requested fields:** `temperature_2m`, `apparent_temperature`, `precipitation`, `weather_code`, `is_day` with explicit `temperature_unit=celsius`, `precipitation_unit=mm`, `timezone=Asia/Kolkata`, and `timeformat=unixtime`.
- **Terms & license:** Free tier is offered for non-commercial use under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). See [Open-Meteo terms](https://open-meteo.com/en/terms) and [source repository](https://github.com/open-meteo/open-meteo).
- **Eligibility caveat:** Prototype/educational hackathon usage is typically non-commercial, but prize-bearing hackathons or public commercial demonstrations should verify current Open-Meteo eligibility before public deployment. No subscription is purchased or required.
- **Configuration:** `WEATHER_ENABLED` defaults to `false` so deterministic tests, CI, and unreviewed deployments make zero unexpected outbound calls. Set `WEATHER_ENABLED=true` explicitly in ignored `.env.local` or hosting environment to enable live weather lookups.
- **Attribution:** When valid weather is displayed, the UI shows a visible `Weather by Open-Meteo · CC BY 4.0` link next to the weather badge.

## 4. City mapping & privacy boundary

Weather coordinates come exclusively from the fixed six-city allowlist in `shared/http.ts` (`cityPoints`):

- Bengaluru (`12.9716, 77.5946`)
- Mumbai (`19.0760, 72.8777`)
- Delhi (`28.6139, 77.2090`)
- Hyderabad (`17.3850, 78.4867`)
- Pune (`18.5204, 73.8567`)
- Chennai (`13.0827, 80.2707`)

Never sent externally: user ID, email, name, full delivery address, exact delivery coordinates, diet, allergens, order history, chat messages, or credentials. No browser GPS, IP geolocation, or user-supplied URLs/geocoding are used.

## 5. Weather classification, validation & caching

- **Classification precedence** (recommendation heuristics only, not meteorological warnings):
  1. `RAINY`: recognized rain/drizzle/shower/thunderstorm WMO code (`51–57`, `61–67`, `80–82`, `95–99`) or `precipitation_mm > 0`. Cloud cover (`0–3`, `45`, `48`) and snow codes (`71–77`, `85–86`) without positive liquid rain never imply `RAINY`.
  2. `HOT`: `temperature_c >= 32`.
  3. `COOL`: `temperature_c <= 18`.
  4. `NEUTRAL`: otherwise.
- **Response validation:** Fixed HTTPS endpoint, `redirect: 'error'`, JSON content-type check, strict `content-length` check, streaming 16 KiB max body cap, `AbortSignal` racing during body consumption, Zod schema validation, finite numeric bounds (`[-60, 65]` °C), recognized WMO code allowlist, and observation freshness (≤ 2 hours old, ≤ 10 minutes future skew) enforced both on ingestion and on cache reads.
- **Cache & resilience:** Bounded in-memory cache (max 6 entries per process, one per supported city), 15-minute TTL, 2.5-second `AbortController` timeout, concurrent in-flight deduplication per city, 60-second failure cooldown, and zero automatic retries. Multi-instance deployments maintain separate per-process caches.

## 6. Contextual ranking precedence & MCP integration

Contextual discovery executes **at most 1 authenticated MCP `search_restaurants` call** (`limit: 20` covers all 20 restaurants in the saved city) and never bypasses MCP or modifies cart/checkout state.

Ranking precedence:
1. Hard policy & explicit user constraints (enforced upstream by authenticated MCP: city, open status, diet, allergens, budget, ETA, spice).
2. Explicit dish, cuisine, or meal intent (named dishes/cuisines are not hijacked by contextual routing).
3. Requested contextual relevance (meal-period and weather-condition word-boundary matches grounded in actual catalogue dish names).
4. Eligible completed personal-order preferences (`group_id: null` only).
5. Existing deterministic MCP ordering (rating desc, ETA asc, ID asc).

## 7. User-stated vs. provider-observed weather

- Provider-observed weather claims (e.g., `"It's rainy in Mumbai (24°C)..."`) are emitted only when validated current provider data supports them.
- User-stated weather (e.g., `"Baarish mein kuch garam chahiye"` without provider rain observation) is phrased as an expressed craving (`"For rainy-day cravings..."`) without claiming independent weather verification.
- If live weather is disabled or unavailable, time-aware suggestions remain fully usable and weather-specific queries provide a truthful fallback message.

## 8. `GET /api/genie/context`

Authenticated account-session endpoint (`Cache-Control: no-store`, shared `/api/genie` rate limit of 240/15m). Returns `{ city, timezone, meal_period, meal_label, greeting, weather_status, weather, attribution, prompts, generated_at }`. Never exposes exact delivery coordinates, private profile fields, raw provider payloads, internal errors, or credentials.

## 9. Frontend behavior

- Preserves the approved Genie Street visual system (`#FFF6E5`, `#FF6326`, `#FFD447`, `#BDE8A1`, `#24201C`, `#FFFDFA`, Bricolage Grotesque, DM Sans, IBM Plex Mono, Lucide icons).
- Refreshes context on initial authenticated bootstrap, profile city change, and returning to a stale (> 10 min) welcome screen. No continuous polling.
- Ignores stale responses after account/city changes and clears contextual state on logout.
- Quick-craving buttons use the normal chat submission flow and never auto-submit on load, add to cart, or place an order.
- Hides temperature, weather icon, and attribution link completely when weather is disabled or unavailable (no fake weather values or intrusive error banners).

## 10. Remaining P15/P17 verification considerations

- Whether a completely idle welcome screen refreshes or hides expired weather without an unrelated React render.
- Combined personal and group SSE process capacity under concurrent load.
- Existing chat bubble newline formatting (`.msg-genie-bubble` uses `white-space: normal`, so line breaks in text render inline alongside the structured dish cards).
- Real microphone input and audible speech playback acceptance (P17).
- Hosted Neon migration application for the three pending P13 group ordering migrations and final live English/multilingual benchmark rerun (P16).
- Open-Meteo hosted API eligibility for prize-bearing public hackathon demos before enabling `WEATHER_ENABLED=true`.

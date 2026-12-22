import { z } from 'zod';
import {
  OPEN_METEO_ATTRIBUTION,
  weatherSummary,
  type ContextAttribution,
  type WeatherCondition,
  type WeatherSummary,
} from '../../shared/context.ts';
import { cityPoints } from '../../shared/http.ts';

export const OPEN_METEO_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
export const WEATHER_CACHE_TTL_MS = 15 * 60 * 1000;
export const WEATHER_TIMEOUT_MS = 2_500;
export const WEATHER_FAILURE_COOLDOWN_MS = 60 * 1000;
export const WEATHER_MAX_RESPONSE_BYTES = 16 * 1024;
export const WEATHER_MAX_OBSERVATION_AGE_MS = 2 * 60 * 60 * 1000;
export const WEATHER_MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;
export const WEATHER_HOT_THRESHOLD_C = 32;
export const WEATHER_COOL_THRESHOLD_C = 18;

const SUPPORTED_CITIES = new Map<string, { name: keyof typeof cityPoints; lat: number; lng: number }>(
  (Object.entries(cityPoints) as [keyof typeof cityPoints, { lat: number; lng: number }][])
    .map(([name, point]) => [name.toLowerCase(), { name, lat: point.lat, lng: point.lng }])
);

/**
 * Recognized WMO weather interpretation codes published by Open-Meteo.
 * Rain classification only uses precipitation-related codes (never cloud cover).
 */
export const RECOGNIZED_WMO_CODES = new Set<number>([
  0, 1, 2, 3,
  45, 48,
  51, 53, 55, 56, 57,
  61, 63, 65, 66, 67,
  71, 73, 75, 77,
  80, 81, 82, 85, 86,
  95, 96, 99,
]);

const RAIN_WMO_CODES = new Set<number>([
  51, 53, 55, 56, 57,
  61, 63, 65, 66, 67,
  80, 81, 82,
  95, 96, 99,
]);

const openMeteoPayload = z.object({
  current_units: z.object({
    temperature_2m: z.literal('°C'),
    precipitation: z.literal('mm').optional(),
  }),
  current: z.object({
    time: z.number().int().positive(),
    temperature_2m: z.number().finite().min(-60).max(65),
    apparent_temperature: z.number().finite().min(-70).max(75).optional(),
    precipitation: z.number().finite().min(0).max(500).optional(),
    weather_code: z.number().int().refine(code => RECOGNIZED_WMO_CODES.has(code), {
      message: 'Unrecognized WMO weather code.',
    }),
    is_day: z.union([z.literal(0), z.literal(1)]).optional(),
  }),
});

/**
 * Deterministic weather classification heuristics for food recommendations.
 * Not meteorological or medical warnings.
 * Precedence:
 * 1. RAINY — recognized rain/drizzle/shower/thunderstorm WMO code OR precipitation_mm > 0 (never cloud cover or snow code alone)
 * 2. HOT   — temperature_c >= 32
 * 3. COOL  — temperature_c <= 18
 * 4. NEUTRAL otherwise
 */
export function classifyWeather(input: {
  temperature_c: number;
  weather_code: number;
  precipitation_mm?: number;
}): WeatherCondition {
  if (
    RAIN_WMO_CODES.has(input.weather_code) ||
    (input.precipitation_mm !== undefined && input.precipitation_mm > 0)
  ) {
    return 'RAINY';
  }
  if (input.temperature_c >= WEATHER_HOT_THRESHOLD_C) return 'HOT';
  if (input.temperature_c <= WEATHER_COOL_THRESHOLD_C) return 'COOL';
  return 'NEUTRAL';
}

export function buildOpenMeteoUrl(lat: number, lng: number): string {
  const url = new URL(OPEN_METEO_ENDPOINT);
  url.searchParams.set('latitude', String(lat));
  url.searchParams.set('longitude', String(lng));
  url.searchParams.set('current', 'temperature_2m,apparent_temperature,precipitation,weather_code,is_day');
  url.searchParams.set('temperature_unit', 'celsius');
  url.searchParams.set('precipitation_unit', 'mm');
  url.searchParams.set('timezone', 'Asia/Kolkata');
  url.searchParams.set('timeformat', 'unixtime');
  return url.toString();
}

export function parseOpenMeteoResponse(raw: unknown, now: Date): WeatherSummary | null {
  const parsed = openMeteoPayload.safeParse(raw);
  if (!parsed.success) return null;
  const current = parsed.data.current;
  const observedMs = current.time * 1000;
  const nowMs = now.getTime();
  if (!Number.isFinite(observedMs)) return null;
  if (nowMs - observedMs > WEATHER_MAX_OBSERVATION_AGE_MS) return null;
  if (observedMs - nowMs > WEATHER_MAX_FUTURE_SKEW_MS) return null;
  const summary = weatherSummary.safeParse({
    condition: classifyWeather({
      temperature_c: current.temperature_2m,
      weather_code: current.weather_code,
      precipitation_mm: current.precipitation,
    }),
    temperature_c: Math.round(current.temperature_2m * 10) / 10,
    ...(current.apparent_temperature !== undefined
      ? { apparent_temperature_c: Math.round(current.apparent_temperature * 10) / 10 }
      : {}),
    ...(current.precipitation !== undefined ? { precipitation_mm: current.precipitation } : {}),
    weather_code: current.weather_code,
    ...(current.is_day !== undefined ? { is_day: current.is_day === 1 } : {}),
    observed_at: new Date(observedMs).toISOString(),
    source: 'open_meteo',
  });
  return summary.success ? summary.data : null;
}

export type WeatherLookupResult =
  | { status: 'available'; weather: WeatherSummary; attribution: ContextAttribution; cached: boolean }
  | { status: 'disabled'; weather: null; attribution: null; cached: false }
  | { status: 'unavailable'; weather: null; attribution: null; cached: false };

export interface WeatherProvider {
  readonly enabled: boolean;
  readonly attribution: ContextAttribution;
  getCurrent(city: string): Promise<WeatherLookupResult>;
}

export interface WeatherProviderOptions {
  enabled: boolean;
  fetchImpl?: typeof fetch;
  clock?: () => Date;
  timeoutMs?: number;
  cacheTtlMs?: number;
  failureCooldownMs?: number;
}

interface CacheEntry {
  weather: WeatherSummary;
  expiresAtMs: number;
}

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) return null;
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared < 0 || declared > WEATHER_MAX_RESPONSE_BYTES) return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException('Weather response aborted', 'AbortError'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > WEATHER_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (signal.aborted) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const buffer = Buffer.concat(chunks, total);
  try {
    return JSON.parse(buffer.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

export function createWeatherProvider(options: WeatherProviderOptions): WeatherProvider {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const clock = options.clock ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? WEATHER_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? WEATHER_CACHE_TTL_MS;
  const failureCooldownMs = options.failureCooldownMs ?? WEATHER_FAILURE_COOLDOWN_MS;

  const cache = new Map<string, CacheEntry>();
  const cooldownUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<WeatherLookupResult>>();

  function isObservationFresh(weather: WeatherSummary, nowMs: number): boolean {
    const observedMs = Date.parse(weather.observed_at);
    return Number.isFinite(observedMs) &&
      nowMs - observedMs <= WEATHER_MAX_OBSERVATION_AGE_MS &&
      observedMs - nowMs <= WEATHER_MAX_FUTURE_SKEW_MS;
  }

  async function fetchCityWeather(key: string, lat: number, lng: number): Promise<WeatherLookupResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(buildOpenMeteoUrl(lat, lng), {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        cooldownUntil.set(key, clock().getTime() + failureCooldownMs);
        return { status: 'unavailable', weather: null, attribution: null, cached: false };
      }
      const raw = await readBoundedJson(response, controller.signal);
      const now = clock();
      const summary = raw === null ? null : parseOpenMeteoResponse(raw, now);
      if (!summary) {
        cooldownUntil.set(key, now.getTime() + failureCooldownMs);
        return { status: 'unavailable', weather: null, attribution: null, cached: false };
      }
      if (cache.size >= SUPPORTED_CITIES.size && !cache.has(key)) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(key, { weather: summary, expiresAtMs: now.getTime() + cacheTtlMs });
      cooldownUntil.delete(key);
      return {
        status: 'available',
        weather: summary,
        attribution: OPEN_METEO_ATTRIBUTION,
        cached: false,
      };
    } catch {
      cooldownUntil.set(key, clock().getTime() + failureCooldownMs);
      return { status: 'unavailable', weather: null, attribution: null, cached: false };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled: options.enabled,
    attribution: OPEN_METEO_ATTRIBUTION,
    async getCurrent(city: string): Promise<WeatherLookupResult> {
      if (!options.enabled) {
        return { status: 'disabled', weather: null, attribution: null, cached: false };
      }
      const key = city.trim().toLowerCase();
      const supported = SUPPORTED_CITIES.get(key);
      if (!supported) {
        return { status: 'unavailable', weather: null, attribution: null, cached: false };
      }
      const nowMs = clock().getTime();
      const cached = cache.get(key);
      if (cached && cached.expiresAtMs > nowMs && isObservationFresh(cached.weather, nowMs)) {
        return {
          status: 'available',
          weather: cached.weather,
          attribution: OPEN_METEO_ATTRIBUTION,
          cached: true,
        };
      }
      if (cached) cache.delete(key);

      const blockedUntil = cooldownUntil.get(key);
      if (blockedUntil !== undefined && blockedUntil > nowMs) {
        return { status: 'unavailable', weather: null, attribution: null, cached: false };
      }

      const existing = inFlight.get(key);
      if (existing) return existing;

      const work = fetchCityWeather(key, supported.lat, supported.lng).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, work);
      return work;
    },
  };
}

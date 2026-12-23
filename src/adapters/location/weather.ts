import type { Env } from "../../env.js";
import type { CivilTimeInfo } from "../../core/localtime.js";
import { log } from "../logging/worker-logs.js";

const OPEN_METEO_BASE = "https://api.open-meteo.com/v1/forecast";
const CACHE_TTL_SECONDS = 3600;
/** What the weather lookup returns when it has no reading. */
export const WEATHER_FALLBACK = "weather unavailable";

interface OpenMeteoResponse {
  utc_offset_seconds?: number;
  daily?: { sunrise?: string[]; sunset?: string[] };
  current?: {
    temperature_2m?: number;
    wind_speed_10m?: number;
    wind_direction_10m?: number;
    weather_code?: number;
  };
}

/**
 * Short current-weather string for `(lat, lon)` via Open-Meteo. Returns ≤30
 * characters like `"42°F, 8mph, clear"`. KV-cached at the 2-decimal-degree
 * (~1km) grid for 1 hour — weather doesn't change second-by-second, and
 * tight clustering of repeat positions never re-fetches. The request carries
 * the same rounded coordinates as the cache key.
 *
 * Imperial units (PRD personas span US/Iceland/Patagonia; default imperial,
 * future preference toggle). WMO weather_code is mapped via a compact lookup
 * to a single short label.
 *
 * Errors non-fatal — Open-Meteo downtime returns `"weather unavailable"`
 * rather than throwing.
 *
 * Caller responsibility: never invoke when lat/lon are absent (orchestrator
 * strips them in P1-01).
 */
export async function currentWeather(lat: number, lon: number, env: Env): Promise<string> {
  return (await currentWeatherDetail(lat, lon, env)).text;
}

/**
 * Weather with the raw WMO code preserved alongside the display string.
 *
 * `!postimg` needs the code, not the label: the image prompt renders light
 * quality ("crisp, well-defined shadows") rather than data ("74°F, 8mph"),
 * and regex-parsing the display string back into a code is exactly the kind
 * of round-trip that rots (#235). `code` is undefined when the upstream call
 * failed or when a pre-#235 cache entry is read back.
 */
export interface WeatherDetail {
  text: string;
  code?: number;
  /**
   * The position's civil UTC offset and that day's sunrise/sunset (#274), from
   * `timezone=auto` on the same call. Undefined on failure and on cache entries
   * written before #274 — callers then state no clock time.
   */
  civil?: CivilTimeInfo;
}

/** The ~1 km grid cell one cached reading covers. */
export function weatherCell(lat: number, lon: number): string {
  return `${lat.toFixed(2)}:${lon.toFixed(2)}`;
}

export async function currentWeatherDetail(
  lat: number,
  lon: number,
  env: Env,
): Promise<WeatherDetail> {
  // Versioned key (#235 review). The value shape changed from a bare display
  // string to JSON. Sharing one key across both shapes is not rollback-safe:
  // pre-#235 code reading a v2 entry would hand raw JSON straight to the
  // device as the weather string. Old code reads `wx:` and never sees these,
  // so a rollback misses cleanly and re-fetches.
  const cell = weatherCell(lat, lon);
  const key = `wx:v2:${cell}`;
  const cached = await env.TS_CACHE.get(key);
  if (cached !== null) return parseCached(cached);

  const [cellLat, cellLon] = cell.split(":");
  const url =
    `${OPEN_METEO_BASE}?latitude=${cellLat}&longitude=${cellLon}` +
    `&current=temperature_2m,wind_speed_10m,weather_code` +
    `&daily=sunrise,sunset&forecast_days=1&timezone=auto` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph`;

  let res: Response;
  try {
    res = await fetch(url);
  } catch (e) {
    log({
      event: "weather_failed",
      level: "warn",
      reason: "network",
      error: e instanceof Error ? e.message : String(e),
    });
    return { text: WEATHER_FALLBACK };
  }

  if (!res.ok) {
    log({ event: "weather_failed", level: "warn", reason: "http", status: res.status });
    return { text: WEATHER_FALLBACK };
  }

  let data: OpenMeteoResponse;
  try {
    data = (await res.json()) as OpenMeteoResponse;
  } catch {
    log({ event: "weather_failed", level: "warn", reason: "bad_json" });
    return { text: WEATHER_FALLBACK };
  }

  const formatted = formatWeather(data);
  if (formatted === WEATHER_FALLBACK) {
    log({ event: "weather_failed", level: "warn", reason: "missing_fields" });
    return { text: WEATHER_FALLBACK };
  }
  const detail: WeatherDetail = { text: formatted, code: data.current?.weather_code };
  const civil = civilTime(data);
  if (civil !== undefined) detail.civil = civil;
  await env.TS_CACHE.put(key, JSON.stringify(detail), { expirationTtl: CACHE_TTL_SECONDS });
  return detail;
}

/**
 * Read a cache entry written by either shape.
 *
 * Before #235 this cache held a bare display string; those entries live for
 * up to an hour after deploy, so a naive `JSON.parse` would throw on every
 * one of them. Anything that isn't a well-formed detail object is treated as
 * legacy text with no code.
 */
function parseCached(raw: string): WeatherDetail {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as WeatherDetail).text === "string"
    ) {
      const d = parsed as WeatherDetail;
      const detail: WeatherDetail = {
        text: d.text,
        code: typeof d.code === "number" ? d.code : undefined,
      };
      if (typeof d.civil?.utcOffsetSeconds === "number") detail.civil = d.civil;
      return detail;
    }
  } catch {
    // legacy bare-string entry — fall through
  }
  return { text: raw };
}

/**
 * Offset and sunrise/sunset from a `timezone=auto` response. Open-Meteo gives
 * the daily times as local ISO (`"2026-10-02T06:50"`); keep the `HH:MM`. An
 * offset of 0 (Iceland) is real — test the type, never truthiness.
 */
function civilTime(data: OpenMeteoResponse): CivilTimeInfo | undefined {
  if (typeof data.utc_offset_seconds !== "number") return undefined;
  const civil: CivilTimeInfo = { utcOffsetSeconds: data.utc_offset_seconds };
  const sunrise = hhmm(data.daily?.sunrise?.[0]);
  const sunset = hhmm(data.daily?.sunset?.[0]);
  if (sunrise !== undefined && sunset !== undefined) {
    civil.sunrise = sunrise;
    civil.sunset = sunset;
  }
  return civil;
}

function hhmm(iso: string | undefined): string | undefined {
  return iso === undefined ? undefined : /T(\d{2}:\d{2})/.exec(iso)?.[1];
}

function formatWeather(data: OpenMeteoResponse): string {
  const c = data.current;
  if (!c || c.temperature_2m === undefined || c.weather_code === undefined) {
    return WEATHER_FALLBACK;
  }
  const temp = `${Math.round(c.temperature_2m)}°F`;
  const wind = c.wind_speed_10m !== undefined ? `${Math.round(c.wind_speed_10m)}mph` : "";
  const label = wmoLabel(c.weather_code);
  return [temp, wind, label].filter(Boolean).join(", ");
}

/**
 * Compact WMO weather-code → label table per Open-Meteo docs.
 * https://open-meteo.com/en/docs §Weather Variable Documentation
 */
function wmoLabel(code: number): string {
  if (code === 0) return "clear";
  if (code >= 1 && code <= 3) return "partly cloudy";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if (code >= 61 && code <= 67) return "rain";
  if (code >= 71 && code <= 77) return "snow";
  if (code >= 80 && code <= 82) return "showers";
  if (code >= 95 && code <= 99) return "thunderstorm";
  return "unknown";
}

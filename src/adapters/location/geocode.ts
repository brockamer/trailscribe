import type { Env } from "../../env.js";
import { log } from "../logging/worker-logs.js";

const NOMINATIM_BASE = "https://nominatim.openstreetmap.org/reverse";
const USER_AGENT = "trailscribe (https://github.com/brockamer/trailscribe)";
const CACHE_TTL_SECONDS = 86400;
const MAX_NAME_LENGTH = 60;
/** What `reverseGeocode` returns when it cannot name a place. */
export const GEOCODE_FALLBACK = "unknown location";

interface NominatimAddress {
  peak?: string;
  locality?: string;
  town?: string;
  village?: string;
  city?: string;
  county?: string;
  state?: string;
}

interface NominatimResponse {
  display_name?: string;
  address?: NominatimAddress;
}

/** The ~11 m grid cell one cached place name covers. */
export function geocodeCell(lat: number, lon: number): string {
  return `${lat.toFixed(4)}:${lon.toFixed(4)}`;
}

/**
 * Reverse-geocode `(lat, lon)` to a short human-readable place name suitable
 * for embedding in a 320-char SMS reply. KV-cached at the rounded
 * 4-decimal-degree (~11m) grid for 24 hours so repeat positions don't re-hit
 * Nominatim, which has a 1-req/sec polite-use policy. The request carries the
 * same rounded coordinates as the cache key.
 *
 * Caller responsibility: never invoke when lat/lon are absent or both zero
 * (orchestrator strips them in P1-01).
 *
 * Errors are non-fatal — Nominatim downtime returns `"unknown location"`
 * instead of throwing, since geocoding is enrichment, not core functionality.
 */
export async function reverseGeocode(lat: number, lon: number, env: Env): Promise<string> {
  const cell = geocodeCell(lat, lon);
  const key = `geo:${cell}`;
  const cached = await env.TS_CACHE.get(key);
  if (cached !== null) return cached;

  const [cellLat, cellLon] = cell.split(":");
  const url = `${NOMINATIM_BASE}?format=jsonv2&lat=${cellLat}&lon=${cellLon}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  } catch (e) {
    log({
      event: "geocode_failed",
      level: "warn",
      reason: "network",
      error: e instanceof Error ? e.message : String(e),
    });
    return GEOCODE_FALLBACK;
  }

  if (!res.ok) {
    log({ event: "geocode_failed", level: "warn", reason: "http", status: res.status });
    return GEOCODE_FALLBACK;
  }

  let data: NominatimResponse;
  try {
    data = (await res.json()) as NominatimResponse;
  } catch {
    log({ event: "geocode_failed", level: "warn", reason: "bad_json" });
    return GEOCODE_FALLBACK;
  }

  const name = shortenName(data);
  await env.TS_CACHE.put(key, name, { expirationTtl: CACHE_TTL_SECONDS });
  return name;
}

function shortenName(data: NominatimResponse): string {
  const a = data.address ?? {};
  const place = a.peak ?? a.locality ?? a.town ?? a.village ?? a.city ?? a.county;
  const parts = [place, a.state].filter((p): p is string => Boolean(p));
  if (parts.length === 0) return GEOCODE_FALLBACK;
  const joined = parts.join(", ");
  return joined.length > MAX_NAME_LENGTH ? joined.slice(0, MAX_NAME_LENGTH) : joined;
}

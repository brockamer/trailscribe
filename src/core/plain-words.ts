import { GEOCODE_FALLBACK } from "../adapters/location/geocode.js";
import { WEATHER_FALLBACK } from "../adapters/location/weather.js";

/**
 * Figures and weather the way people say them, for the journal writer's facts
 * and the exact-figures line under a track post (#393). Pure; no Intl.
 */

/** "7 minutes" under 10 min, else to the nearest 5 min, from 6 h to the nearest hour. */
export function spokenDuration(sec: number): string {
  const minutes = Math.round(sec / 60);
  if (minutes < 10) return plural(minutes, "minute");
  if (sec >= 6 * 3600) return `about ${plural(Math.round(sec / 3600), "hour")}`;
  const rounded = Math.round(sec / 300) * 5;
  const h = Math.floor(rounded / 60);
  const min = rounded % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(plural(h, "hour"));
  if (min > 0) parts.push(plural(min, "minute"));
  return `about ${parts.join(" ")}`;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** A rounded distance in miles, coarser as it grows. */
export function spokenMiles(mi: number): string {
  if (mi < 0.25) return "less than a quarter mile";
  if (mi < 0.75) return "about half a mile";
  if (mi < 1.5) return "about a mile";
  if (mi < 10) {
    const halves = Math.round(mi * 2);
    const whole = Math.floor(halves / 2);
    return `about ${whole}${halves % 2 === 1 ? " and a half" : ""} miles`;
  }
  if (mi < 100) return `about ${Math.round(mi)} miles`;
  return `about ${withThousands(Math.round(mi / 10) * 10)} miles`;
}

/** A rounded height in feet, or undefined when too small to mention. */
export function spokenFeet(ft: number): string | undefined {
  if (ft < 50) return undefined;
  const step = ft < 1000 ? 10 : 100;
  return `about ${withThousands(Math.round(ft / step) * step)} feet`;
}

function withThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * The weather adapter's string (`"73°F, 4mph, clear"`) with the wind in words
 * and an "unknown" label dropped. Undefined when there is no weather; any other
 * shape is returned unchanged.
 */
export function plainWeather(text: string | undefined): string | undefined {
  const reading = knownWeather(text);
  if (reading === undefined) return undefined;
  const known = reading.replace(/, unknown$/, "");
  const m = /^(-?\d+°F), (\d+)mph(, .+)?$/.exec(known);
  if (m === null) return known;
  return `${m[1]}, ${windWords(Number(m[2]))}${m[3] ?? ""}`;
}

function windWords(mph: number): string {
  if (mph <= 2) return "hardly any wind";
  if (mph <= 7) return "light wind";
  if (mph <= 14) return "steady wind";
  if (mph <= 24) return "strong wind";
  return "very strong wind";
}

/** Exact time to the minute: "37 min", "2 h 15 min", "2 h". */
export function exactDuration(sec: number): string {
  const minutes = Math.round(sec / 60);
  const h = Math.floor(minutes / 60);
  const min = minutes % 60;
  if (h === 0) return `${min} min`;
  return min === 0 ? `${h} h` : `${h} h ${min} min`;
}

/** A usable weather reading: undefined when blank or the lookup's failure text. */
export function knownWeather(text: string | undefined): string | undefined {
  return text === undefined || text === "" || text === WEATHER_FALLBACK ? undefined : text;
}

/** A usable place name: undefined when blank or the geocoder's failure text. */
export function knownPlace(place: string | undefined): string | undefined {
  const p = place?.trim();
  return p === undefined || p === "" || p === GEOCODE_FALLBACK ? undefined : p;
}

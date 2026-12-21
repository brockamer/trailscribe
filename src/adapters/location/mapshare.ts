import type { Env } from "../../env.js";
import { log } from "../logging/worker-logs.js";

/**
 * One breadcrumb position parsed out of a Garmin MapShare KML feed.
 *
 * Sourced from Placemark elements with a TimeStamp (the trailing LineString
 * Placemark has no TimeStamp and is filtered out by the parser).
 */
export interface KmlPing {
  /** Milliseconds since epoch. */
  t: number;
  lat: number;
  lon: number;
  /** Meters above mean sea level. */
  alt: number;
  /** Over-ground speed in km/h, as Garmin reports it. */
  velocityKmh: number;
  /** True bearing in degrees (0-360). */
  courseDeg: number;
  /** True if Garmin marked the GPS fix as valid for this point. */
  validFix: boolean;
}

export class MapShareError extends Error {
  public readonly status: number;
  constructor(opts: { status: number; message: string }) {
    super(opts.message);
    this.name = "MapShareError";
    this.status = opts.status;
  }
}

/**
 * Regex-based KML parser for Garmin MapShare share-page feeds.
 *
 * Garmin's KML schema is tightly constrained — a single XML namespace, fixed
 * ExtendedData field names, no embedded HTML. So we extract Placemark blocks
 * and per-field values via regex rather than pulling a full XML parser into
 * the Workers bundle.
 *
 * The trailing Placemark in a Garmin share KML has no TimeStamp — it's the
 * route LineString summarizing the whole session. We filter it by requiring
 * a TimeStamp/when block per ping.
 *
 * Returned pings are sorted oldest-first by timestamp.
 */
export function parsePings(kml: string): KmlPing[] {
  const pings: KmlPing[] = [];
  const placemarkRe = /<Placemark>([\s\S]*?)<\/Placemark>/g;
  let match: RegExpExecArray | null;
  while ((match = placemarkRe.exec(kml)) !== null) {
    const block = match[1];
    const whenMatch = /<TimeStamp>\s*<when>([^<]+)<\/when>/.exec(block);
    if (!whenMatch) continue;
    const t = Date.parse(whenMatch[1]);
    if (!Number.isFinite(t)) continue;

    const lat = readNumberField(block, "Latitude");
    const lon = readNumberField(block, "Longitude");
    const alt = readNumberField(block, "Elevation");
    const velocityKmh = readNumberField(block, "Velocity");
    const courseDeg = readNumberField(block, "Course");
    const validFixRaw = readStringField(block, "Valid GPS Fix");

    if (lat === null || lon === null) continue;

    pings.push({
      t,
      lat,
      lon,
      alt: alt ?? 0,
      velocityKmh: velocityKmh ?? 0,
      courseDeg: courseDeg ?? 0,
      validFix: validFixRaw === "True",
    });
  }
  pings.sort((a, b) => a.t - b.t);
  return pings;
}

function readStringField(block: string, name: string): string | null {
  const re = new RegExp(`<Data name="${name}">\\s*<value>([\\s\\S]*?)<\\/value>\\s*<\\/Data>`);
  const m = re.exec(block);
  return m ? m[1].trim() : null;
}

function readNumberField(block: string, name: string): number | null {
  const raw = readStringField(block, name);
  if (raw === null) return null;
  const m = /^(-?\d+(?:\.\d+)?)/.exec(raw);
  if (!m) return null;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** URL and headers of the MapShare KML feed for a session window (d1/d2 inclusive, UTC). */
function feedRequest(
  env: Env,
  startedAtMs: number,
  closedAtMs: number,
): { url: string; headers: Record<string, string> } {
  const d1 = new Date(startedAtMs).toISOString();
  const d2 = new Date(closedAtMs).toISOString();
  const url = `${env.MAPSHARE_BASE}/Feed/Share/${env.MAPSHARE_KEY}?d1=${d1}&d2=${d2}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.google-earth.kml+xml",
  };
  if (env.MAPSHARE_PASSWORD.length > 0) {
    // Garmin MapShare access codes use HTTP Basic Auth with the access code as
    // the password — username is ignored (empty works). Verified 2026-05-04
    // against the production trailscribe MapShare with access code set:
    // `curl -u ":<code>"` returns 200 + KML; no auth returns 401.
    headers.Authorization = `Basic ${btoa(`:${env.MAPSHARE_PASSWORD}`)}`;
  }
  return { url, headers };
}

/** Result of `streamMapShareTrack` when the feed is over the byte ceiling. */
export interface TooLongTrack {
  tooLong: true;
  /** Raw bytes read before the reader was cancelled (over `maxBytes`). */
  bytes: number;
  /** Fixes seen in the window before the stop. */
  placemarks: number;
}

/**
 * Stream the operator's MapShare KML feed for a session window into a collector (#361).
 *
 * URL: MAPSHARE_BASE (host root, no slug) + /Feed/Share/<MAPSHARE_KEY> + d1/d2.
 * One request; the body is read in chunks, raw bytes are counted, and text is decoded with a
 * single streaming `TextDecoder` (so a multi-byte character split across chunks decodes right)
 * and pushed to `createPingCollector`. No whole-body string exists.
 *
 * Past `maxBytes` of raw body the reader is cancelled and `{ tooLong: true, bytes, placemarks }`
 * is returned. A null body is an empty feed. No retry: failures bubble up (MapShareError with the
 * HTTP status on non-200) so a Garmin webhook retry can re-attempt.
 */
export async function streamMapShareTrack(
  env: Env,
  startedAtMs: number,
  closedAtMs: number,
  maxBytes: number,
): Promise<CollectedTrack | TooLongTrack> {
  const { url, headers } = feedRequest(env, startedAtMs, closedAtMs);
  const res = await fetch(url, { headers });
  if (!res.ok) {
    log({
      event: "mapshare_fetch_failed",
      level: "warn",
      status: res.status,
      url,
    });
    throw new MapShareError({
      status: res.status,
      message: `MapShare fetch returned HTTP ${res.status}`,
    });
  }
  const collector = createPingCollector({ startedAtMs, closedAtMs });
  let bytes = 0;
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        reader.cancel().catch(() => {});
        return { tooLong: true, bytes, placemarks: collector.finish().seen };
      }
      collector.push(decoder.decode(value, { stream: true }));
    }
    collector.push(decoder.decode());
  }
  const out = collector.finish();
  return { ...out, bytes };
}

/** Most fixes a collected track keeps; beyond this the collector thins by stride doubling. */
export const TRACK_MAX_POINTS = 2000;

/** The routine event text; any other `Event` value is a device event worth keeping. */
const ROUTINE_EVENT = "Tracking message received.";

/** Result of an incremental MapShare scan. */
export interface CollectedTrack {
  /** Kept fixes, de-duplicated by time and sorted oldest-first. */
  pings: KmlPing[];
  /** Device events `[t, text]`, sorted oldest-first, capped. */
  events: [number, string][];
  /** In-window fixes with a valid time and coordinates, distinct by time (before thinning); equals `parsePings` after de-dup by time and the window filter. */
  seen: number;
  /** Number of fixes in `pings`. */
  kept: number;
  /** Total UTF-16 units pushed (not raw bytes; the caller counts bytes). */
  bytes: number;
}

/** Incremental collector: feed decoded text chunks, then call `finish()`. */
export interface PingCollector {
  push(textChunk: string): void;
  finish(): CollectedTrack;
}

/** Value of `<Data name="name"><value>…</value></Data>` (trimmed), or null; same rules as the regex reader. */
function fieldValue(block: string, name: string): string | null {
  const open = `<Data name="${name}">`;
  let from = 0;
  for (;;) {
    const s = block.indexOf(open, from);
    if (s < 0) return null;
    let i = s + open.length;
    while (i < block.length && /\s/.test(block[i])) i++;
    if (block.startsWith("<value>", i)) {
      const vStart = i + 7;
      let vEnd = block.indexOf("</value>", vStart);
      while (vEnd >= 0) {
        let j = vEnd + 8;
        while (j < block.length && /\s/.test(block[j])) j++;
        if (block.startsWith("</Data>", j)) return block.slice(vStart, vEnd).trim();
        vEnd = block.indexOf("</value>", vEnd + 1);
      }
    }
    from = s + open.length;
  }
}

function numberValue(block: string, name: string): number | null {
  const raw = fieldValue(block, name);
  if (raw === null) return null;
  const m = /^(-?\d+(?:\.\d+)?)/.exec(raw);
  if (!m) return null;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Time of a placemark's first usable `<TimeStamp><when>`, or null; tries later TimeStamps like the regex does. */
function placemarkTime(block: string): number | null {
  let from = 0;
  for (;;) {
    const ts = block.indexOf("<TimeStamp>", from);
    if (ts < 0) return null;
    from = ts + 11;
    let i = from;
    while (i < block.length && /\s/.test(block[i])) i++;
    if (!block.startsWith("<when>", i)) continue;
    const end = block.indexOf("<", i + 6);
    if (end < 0 || !block.startsWith("</when>", end)) continue;
    const raw = block.slice(i + 6, end);
    if (raw.length === 0) continue;
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) return null;
    return t;
  }
}

/** Fully parse one placemark into a ping; null when latitude or longitude is missing. */
function parsePlacemark(block: string, t: number): KmlPing | null {
  const lat = numberValue(block, "Latitude");
  const lon = numberValue(block, "Longitude");
  if (lat === null || lon === null) return null;
  return {
    t,
    lat,
    lon,
    alt: numberValue(block, "Elevation") ?? 0,
    velocityKmh: numberValue(block, "Velocity") ?? 0,
    courseDeg: numberValue(block, "Course") ?? 0,
    validFix: fieldValue(block, "Valid GPS Fix") === "True",
  };
}

/**
 * Create an incremental, bounded-memory collector over a MapShare KML feed.
 *
 * Chunks may split a placemark anywhere; only the unfinished tail is buffered. Fixes outside
 * `[startedAtMs, closedAtMs]` (inclusive) are dropped. Up to `maxPoints` fixes are kept; past that
 * every other kept fix is dropped and the stride doubles, so later off-stride placemarks get only the time,
 * Event, Latitude and Longitude reads, except that device events (non-empty, not routine) are always recorded (the first
 * `maxEvents` in arrival order) and the latest in-window fix with coordinates is always kept. The
 * result never exceeds `maxPoints`. Within the cap the result equals `parsePings` after de-dup by time and the window filter.
 * `bytes` counts UTF-16 units pushed, not raw bytes; the caller counts raw bytes.
 */
export function createPingCollector(opts: {
  startedAtMs: number;
  closedAtMs: number;
  maxPoints?: number;
  maxEvents?: number;
}): PingCollector {
  const maxPoints = opts.maxPoints ?? TRACK_MAX_POINTS;
  const maxEvents = opts.maxEvents ?? 200;
  let buffer = "";
  let open = false; // buffer starts at an unfinished "<Placemark>"
  let searchFrom = 0; // where to resume looking for "</Placemark>"
  let bytes = 0;
  let seen = 0;
  let stride = 1;
  let kept: KmlPing[] = [];
  const events: [number, string][] = [];
  const seenTimes = new Set<number>();
  const eventKeys = new Set<string>();
  let lastPing: KmlPing | null = null;
  let candidate: { block: string; t: number } | null = null;
  // Earliest in-window fix, tracked like the latest so a thinned, not-oldest-first feed keeps both ends.
  let firstPing: KmlPing | null = null;
  let firstCandidate: { block: string; t: number } | null = null;

  function handle(block: string): void {
    const t = placemarkTime(block);
    if (t === null || t < opts.startedAtMs || t > opts.closedAtMs) return;
    const ev = fieldValue(block, "Event");
    if (ev && ev !== ROUTINE_EVENT && events.length < maxEvents) {
      // Copy the text so the event does not keep the (sliced) placemark buffer alive.
      const text = ev.split("").join("");
      const evKey = `${t}|${text}`;
      if (!eventKeys.has(evKey)) {
        eventKeys.add(evKey);
        events.push([t, text]);
      }
    }
    // Only a placemark with coordinates is a fix; a repeated time counts once (first wins).
    if (numberValue(block, "Latitude") === null || numberValue(block, "Longitude") === null) return;
    if (seenTimes.has(t)) return;
    seenTimes.add(t);
    const n = seen++;
    const lastT = candidate?.t ?? lastPing?.t ?? -Infinity;
    if (t >= lastT) candidate = { block, t };
    if (t < (firstCandidate?.t ?? firstPing?.t ?? Infinity)) firstCandidate = { block, t };
    if (n % stride !== 0) return;
    const ping = parsePlacemark(block, t);
    if (!ping) return;
    kept.push(ping);
    if (kept.length > maxPoints) {
      kept = kept.filter((_, i) => i % 2 === 0);
      stride *= 2;
    }
  }

  function push(textChunk: string): void {
    bytes += textChunk.length;
    buffer += textChunk;
    let pos = 0;
    for (;;) {
      if (!open) {
        const s = buffer.indexOf("<Placemark>", pos);
        if (s < 0) {
          // Keep a short tail in case "<Placemark>" is split across chunks.
          pos = Math.max(pos, buffer.length - 10);
          break;
        }
        pos = s;
        open = true;
        searchFrom = s + 11;
      }
      const e = buffer.indexOf("</Placemark>", searchFrom);
      if (e < 0) break;
      handle(buffer.slice(pos + 11, e));
      pos = e + 12;
      open = false;
    }
    if (open) searchFrom = Math.max(pos + 11, buffer.length - 11);
    buffer = buffer.slice(pos);
    if (open) searchFrom -= pos;
    if (candidate) {
      const p = parsePlacemark(candidate.block, candidate.t);
      if (p) lastPing = p;
      candidate = null;
    }
    if (firstCandidate) {
      const p = parsePlacemark(firstCandidate.block, firstCandidate.t);
      if (p) firstPing = p;
      firstCandidate = null;
    }
  }

  function finish(): CollectedTrack {
    const byT = new Map<number, KmlPing>();
    for (const p of kept) if (!byT.has(p.t)) byT.set(p.t, p);
    if (firstPing && !byT.has(firstPing.t)) byT.set(firstPing.t, firstPing);
    if (lastPing && !byT.has(lastPing.t)) byT.set(lastPing.t, lastPing);
    const pings = [...byT.values()].sort((a, b) => a.t - b.t);
    // Over the cap by the extra earliest/latest fixes: drop interior fixes, never the two ends.
    while (pings.length > maxPoints && pings.length > 2)
      pings.splice(Math.floor(pings.length / 2), 1);
    const evs = [...events].sort((a, b) => a[0] - b[0]);
    return { pings, events: evs, seen, kept: pings.length, bytes };
  }

  return { push, finish };
}

/** Compact checkpoint form of a ping: `[t, lat, lon, alt, velocityKmh, courseDeg, validFix ? 1 : 0]`. */
export type PingTuple = [number, number, number, number, number, number, number];

/** Convert pings to compact tuples. */
export function pingsToTuples(pings: KmlPing[]): PingTuple[] {
  return pings.map((p) => [
    p.t,
    p.lat,
    p.lon,
    p.alt,
    p.velocityKmh,
    p.courseDeg,
    p.validFix ? 1 : 0,
  ]);
}

/** Inverse of `pingsToTuples`. */
export function tuplesToPings(tuples: PingTuple[]): KmlPing[] {
  return tuples.map(([t, lat, lon, alt, velocityKmh, courseDeg, v]) => ({
    t,
    lat,
    lon,
    alt,
    velocityKmh,
    courseDeg,
    validFix: v === 1,
  }));
}

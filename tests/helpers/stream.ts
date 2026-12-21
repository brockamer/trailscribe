import { createPingCollector } from "../../src/adapters/location/mapshare.js";
import type {
  KmlPing,
  CollectedTrack,
  TooLongTrack,
} from "../../src/adapters/location/mapshare.js";
import type { Env } from "../../src/env.js";

/**
 * Stand-in for `streamMapShareTrack` that runs a KML string through the real collector
 * (same thinning; window filter widened), applying the byte ceiling by UTF-8 length.
 */
export function streamStub(
  kml: string,
  opts: { realWindow?: boolean } = {},
): (
  env: Env,
  startedAtMs: number,
  closedAtMs: number,
  maxBytes: number,
) => Promise<CollectedTrack | TooLongTrack> {
  return async (_env, startedAtMs, closedAtMs, maxBytes) => {
    // Wide window: the old fixtures were never filtered by the session window.
    const c = createPingCollector(
      opts.realWindow
        ? { startedAtMs, closedAtMs }
        : { startedAtMs: 0, closedAtMs: Number.MAX_SAFE_INTEGER },
    );
    const bytes = new TextEncoder().encode(kml).length;
    c.push(kml);
    const out = c.finish();
    if (bytes > maxBytes) return { tooLong: true, bytes, placemarks: out.seen };
    return { ...out, bytes };
  };
}

/** Stand-in for `streamMapShareTrack` that returns the given pings as a collected track. */
export function streamPings(
  pings: KmlPing[],
  seen: number = pings.length,
): () => Promise<CollectedTrack> {
  return async () => ({ pings, events: [], seen, kept: pings.length, bytes: 1000 });
}

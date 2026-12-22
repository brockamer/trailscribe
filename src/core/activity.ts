import type { KmlPing } from "../adapters/location/mapshare.js";
import { elevationProfile, haversineKm, isAtRest, MOVING_KMH } from "./track-metrics.js";

/**
 * What the outing was, read from the track alone (#393). Garmin sends no
 * activity type, so every outing is inferred. A name is given only where the
 * track clearly fits it; lookalikes keep the wider word:
 *
 *   "on foot" - a walk, or a hike with little climbing
 *   "vehicle" - moved fast, but a bike, a train or a small plane would fit too
 */
export type ActivityKind = "drive" | "flight" | "vehicle" | "run" | "hike" | "on foot";

export interface ActivityPart {
  kind: ActivityKind;
  /** The part's own figures, on foot only: other parts may hold gaps and stops. */
  seconds?: number;
  distanceKm?: number;
  gainM?: number;
}

/** Faster than anyone keeps up on foot. */
const FAST_KMH = 20;
/** A drive has two readings this fast, and half its readings above {@link DRIVE_MEDIAN_KMH}: a bike has not. */
const DRIVE_KMH = 55;
const DRIVE_MEDIAN_KMH = 35;
/** Faster than people drive: a train or a small plane fits as well. */
const DRIVE_MAX_KMH = 160;
/** Faster than any road or rail vehicle this device rides in. */
const FLIGHT_KMH = 250;
/** Above this, moving on foot is unlikely and a slow ride fits as well. */
const FOOT_MAX_KMH = 16;
/** Median moving speed of a run; faster than this fits a slow ride too. */
const RUN_MIN_KMH = 7.5;
const RUN_MAX_KMH = 12;
/** Climb that makes time on foot a hike: about 500 ft, and 15 m in every km. */
const HIKE_GAIN_M = 150;
const HIKE_GAIN_PER_KM = 15;
/** Fixes at most this far apart describe the ground between them. */
const DENSE_GAP_MS = 6 * 60_000;
/** Evidence needed to name time on foot, alone and beside a faster part (slow traffic). */
const FOOT_MIN_MOVING_FIXES = 5;
const FOOT_MIN_MS = 8 * 60_000;
const FOOT_MIN_KM = 0.4;
const FOOT_MIN_MS_IN_MIXED = 20 * 60_000;
const FOOT_MIN_MOVING_SHARE = 0.6;
/** This long without moving ends a stretch on foot. */
const REST_MS = 30 * 60_000;

/**
 * The parts of an outing in order, neighbours of one kind joined. Empty when
 * the device stayed put or the track does not say.
 */
export function outingParts(pings: KmlPing[]): ActivityPart[] {
  if (pings.length < 2 || isAtRest(pings)) return [];
  const speeds = legSpeeds(pings);
  const fast = speeds.map((s) => s > FAST_KMH);
  const parts: ActivityPart[] = [];
  let i = 0;
  while (i < fast.length) {
    let j = i;
    while (j < fast.length && fast[j] === fast[i]) j++;
    if (!fast[i]) {
      parts.push(...footParts(pings.slice(i, j + 1), fast.includes(true)));
      i = j;
      continue;
    }
    // A fast part runs until a clear part on foot: stops and slow traffic belong to it.
    const readings: number[] = [];
    let k = i;
    while (k < fast.length) {
      let e = k;
      while (e < fast.length && fast[e] === fast[k]) e++;
      if (fast[k]) readings.push(...speeds.slice(k, e));
      else if (footParts(pings.slice(k, e + 1), true).length > 0) break;
      k = e;
    }
    parts.push(...fastParts(readings));
    i = k;
  }
  return parts.filter((p, n) => n === 0 || p.kind !== parts[n - 1].kind || p.seconds !== undefined);
}

/**
 * Speed over each gap between fixes: distance over time, or the device's own
 * reading at the later fix when that is higher. A reading the ground on both
 * sides contradicts is a GPS glitch and is ignored.
 */
function legSpeeds(pings: KmlPing[]): number[] {
  const ground = pings.slice(1).map((b, i) => {
    const a = pings[i];
    const ms = b.t - a.t;
    const km = haversineKm(a.lat, a.lon, b.lat, b.lon);
    // Two fixes seconds apart: GPS noise reads as speed.
    return { kmh: ms >= 30_000 ? (km * 3_600_000) / ms : 0, dense: ms <= DENSE_GAP_MS };
  });
  return ground.map((g, i) => {
    const reading = pings[i + 1].velocityKmh;
    const next = ground[i + 1];
    const contradicted =
      g.dense && g.kmh < FOOT_MAX_KMH && (!next || (next.dense && next.kmh < FOOT_MAX_KMH));
    return contradicted && reading > FAST_KMH ? g.kmh : Math.max(g.kmh, reading);
  });
}

/** Names fast readings, splitting off flights. A single reading below {@link DRIVE_KMH} names nothing. */
function fastParts(readings: number[]): ActivityPart[] {
  const parts: ActivityPart[] = [];
  let i = 0;
  while (i < readings.length) {
    const flying = readings[i] > FLIGHT_KMH;
    let j = i;
    while (j < readings.length && readings[j] > FLIGHT_KMH === flying) j++;
    const run = readings.slice(i, j);
    const quick = run.filter((s) => s >= DRIVE_KMH).length;
    const tooQuick = run.filter((s) => s > DRIVE_MAX_KMH).length;
    const median = [...run].sort((a, b) => a - b)[Math.floor(run.length / 2)];
    if (flying) parts.push({ kind: "flight" });
    else if (quick >= 2 && tooQuick === 0 && median >= DRIVE_MEDIAN_KMH) {
      parts.push({ kind: "drive" });
    } else if (run.length >= 2 || quick > 0) parts.push({ kind: "vehicle" });
    i = j;
  }
  return parts;
}

/**
 * Names the time on foot in a stretch with no fast reading; empty when it is
 * not clearly on foot. Parked time does not count: the stretch is split where
 * nothing moved for {@link REST_MS}, and each piece must qualify by itself.
 */
function footParts(pings: KmlPing[], besideFast: boolean): ActivityPart[] {
  const isMoving = (p: KmlPing) => p.velocityKmh > MOVING_KMH;
  const pieces: KmlPing[][] = [];
  let lastMoving = -1;
  let from = 0;
  for (let i = 0; i <= pings.length; i++) {
    const ended = i === pings.length;
    if (!ended && !isMoving(pings[i])) continue;
    if (lastMoving >= 0 && (ended || pings[i].t - pings[lastMoving].t >= REST_MS)) {
      pieces.push(pings.slice(from, lastMoving + 1));
      from = i;
    } else if (lastMoving < 0) {
      from = i;
    }
    lastMoving = i;
  }

  const parts: ActivityPart[] = [];
  for (const piece of pieces) {
    const part = footPart(piece, besideFast);
    const last = parts[parts.length - 1];
    if (!part) continue;
    if (last?.kind === part.kind) {
      last.seconds! += part.seconds!;
      last.distanceKm! += part.distanceKm!;
      last.gainM! += part.gainM!;
    } else {
      parts.push(part);
    }
  }
  return parts;
}

function footPart(pings: KmlPing[], besideFast: boolean): ActivityPart | undefined {
  const moving = pings.map((p) => p.velocityKmh).filter((v) => v > MOVING_KMH && v <= FAST_KMH);
  let km = 0;
  for (let i = 1; i < pings.length; i++) {
    km += haversineKm(pings[i - 1].lat, pings[i - 1].lon, pings[i].lat, pings[i].lon);
  }
  const ms = pings[pings.length - 1].t - pings[0].t;
  if (
    moving.length < FOOT_MIN_MOVING_FIXES ||
    moving.length / pings.length < FOOT_MIN_MOVING_SHARE ||
    ms < (besideFast ? FOOT_MIN_MS_IN_MIXED : FOOT_MIN_MS) ||
    km < FOOT_MIN_KM ||
    Math.max(...moving) > FOOT_MAX_KMH
  ) {
    return undefined;
  }
  const sorted = [...moving].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (median > RUN_MAX_KMH) return undefined;
  const { gainM } = elevationProfile(pings);
  const kind: ActivityKind =
    median >= RUN_MIN_KMH
      ? "run"
      : gainM >= HIKE_GAIN_M && gainM / km >= HIKE_GAIN_PER_KM
        ? "hike"
        : "on foot";
  return { kind, seconds: Math.round(ms / 1000), distanceKm: km, gainM };
}

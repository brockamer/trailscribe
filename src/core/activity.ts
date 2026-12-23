import type { KmlPing } from "../adapters/location/mapshare.js";
import {
  elevationProfile,
  haversineKm,
  isAtRest,
  movingSeconds,
  MOVING_KMH,
} from "./track-metrics.js";

/**
 * What the outing was, read from the track alone (#393). Garmin sends no
 * activity type, so every outing is inferred. A name is given only where the
 * track fits it; the rest keeps a wider word, and no stretch is folded into a
 * neighbour it does not belong to:
 *
 *   "on foot" - a walk, or a hike with little climbing
 *   "vehicle" - moved fast, but not clearly by car
 *   "unknown" - moved, and the track does not say how
 *
 * Speed alone cannot tell a car from a train or a ferry, or a run from a small
 * boat; the words sent from the field settle those.
 */
export type ActivityKind = "drive" | "flight" | "vehicle" | "run" | "hike" | "on foot" | "unknown";

export interface ActivityPart {
  kind: ActivityKind;
  /** The part's own figures, for time on foot only. */
  seconds?: number;
  distanceKm?: number;
  gainM?: number;
}

/** Faster than anyone keeps up on foot. */
const FAST_KMH = 20;
/** A drive has two speeds this high and a median above {@link DRIVE_MEDIAN_KMH}; a bike rarely has. */
const DRIVE_KMH = 55;
const DRIVE_MEDIAN_KMH = 35;
/** Faster than people drive: a train or a small plane fits as well. */
const DRIVE_MAX_KMH = 160;
/** Faster than any road or rail vehicle this device rides in. */
const FLIGHT_KMH = 250;
/** Above this, moving on foot is unlikely. */
const FOOT_MAX_KMH = 16;
/** Median moving speed of a run; faster than this fits a slow ride too. */
const RUN_MIN_KMH = 7.5;
const RUN_MAX_KMH = 12;
/** Climb that makes time on foot a hike: about 500 ft, and 15 m in every km. */
const HIKE_GAIN_M = 150;
const HIKE_GAIN_PER_KM = 15;
/** Fixes at most this far apart describe the ground between them. */
const DENSE_GAP_MS = 6 * 60_000;
/** Evidence needed to name time on foot; more is needed beside a faster part. */
const FOOT_MIN_MOVING_FIXES = 5;
const FOOT_MIN_MS = 8 * 60_000;
const FOOT_MIN_MS_IN_MIXED = 20 * 60_000;
const FOOT_MIN_KM = 0.4;
const FOOT_MIN_MOVING_SHARE = 0.6;
const GLITCH_SHARE = 0.05;
/** Ground a piece must reach from its first fix; a parked device's jitter does not. */
const FOOT_MIN_REACH_KM = 0.1;
/** This long without moving ends a stretch on foot. */
const REST_MS = 30 * 60_000;
/** Getting out of a car takes this long; a red light or a queue rarely does. */
const STOP_MS = 5 * 60_000;
/** Slow moving this long inside a drive is more than a stop or a red light. */
const SLOW_STRETCH_MS = 20 * 60_000;

/** The way between two fixes. */
interface Leg {
  ms: number;
  ground: number;
  /** Ground speed or the device's reading, whichever is higher and not a glitch. */
  speed: number;
}

/**
 * The parts of an outing in order. Empty when the device stayed put or the
 * track says nothing about any of it. Pass the fixes through
 * {@link dropStrays} first.
 */
export function outingParts(pings: KmlPing[]): ActivityPart[] {
  if (pings.length < 2 || isAtRest(pings)) return [];
  const legs = measure(pings);
  const isFast = (i: number) => legs[i].speed > FAST_KMH;
  const anyFast = legs.some((_, i) => isFast(i));

  const parts: ActivityPart[] = [];
  let fast: Leg[] = [];
  const closeFast = () => {
    parts.push(...fastParts(fast));
    fast = [];
  };
  for (let i = 0; i < legs.length; ) {
    let j = i;
    while (j < legs.length && isFast(j) === isFast(i)) j++;
    if (isFast(i)) {
      fast.push(...legs.slice(i, j));
    } else {
      const slow = slowParts(pings.slice(i, j + 1), anyFast, legs[i - 1], legs[j]);
      // Nothing worth telling apart: a stop or slow traffic belongs to the drive around it.
      if (slow.length > 0) {
        closeFast();
        parts.push(...slow);
      }
    }
    i = j;
  }
  closeFast();
  return settle(parts);
}

/**
 * Joins neighbours of one kind and drops names the rest of the outing
 * contradicts: two "runs" with something fast between them that is not clearly
 * a car are more likely the slow halves of a ride.
 */
function settle(parts: ActivityPart[]): ActivityPart[] {
  const riding =
    parts.some((p) => p.kind === "vehicle") && parts.filter((p) => p.kind === "run").length > 1;
  const joined: ActivityPart[] = [];
  for (const p of parts) {
    const part: ActivityPart = riding && p.kind === "run" ? { kind: "unknown" } : { ...p };
    const last = joined[joined.length - 1];
    if (last?.kind !== part.kind) {
      joined.push(part);
    } else if (last.seconds !== undefined) {
      add(last, part);
    }
  }
  if (joined.every((p) => p.kind === "unknown")) return [];
  if (joined.every((p) => p.kind === "unknown" || p.kind === "vehicle"))
    return [{ kind: "vehicle" }];
  return joined;
}

/**
 * Removes positions that cannot be right: a fix far off a path that is slow on
 * both sides and by the device's own readings, and a stale first fix from
 * somewhere else. The last fix always stays. A short drive to a stop and back
 * is not a stray: its neighbours are parked, not moving slowly.
 */
export function dropStrays(pings: KmlPing[]): KmlPing[] {
  const kept = pings.filter((p, i) => {
    const a = pings[i - 1];
    const b = pings[i + 1];
    const slow = (q: KmlPing) => q.velocityKmh > MOVING_KMH && q.velocityKmh <= FOOT_MAX_KMH;
    if (!a || !b || p.t - a.t > DENSE_GAP_MS || b.t - p.t > DENSE_GAP_MS) return true;
    if (!slow(a) || !slow(b) || p.velocityKmh > FOOT_MAX_KMH) return true;
    const strayed = groundKmh(a, p) > FAST_KMH && groundKmh(p, b) > FAST_KMH;
    return !(strayed && groundKmh(a, b) <= FOOT_MAX_KMH);
  });
  const [first, second] = kept;
  const stale =
    kept.length > 2 &&
    second.t - first.t <= DENSE_GAP_MS &&
    groundKmh(first, second) > DRIVE_MAX_KMH &&
    Math.max(first.velocityKmh, second.velocityKmh) <= FAST_KMH;
  return stale ? kept.slice(1) : kept;
}

/** Straight-line speed between two fixes; 0 for fixes seconds apart, where GPS noise reads as speed. */
function groundKmh(a: KmlPing, b: KmlPing): number {
  const ms = b.t - a.t;
  return ms >= 30_000 ? (haversineKm(a.lat, a.lon, b.lat, b.lon) * 3_600_000) / ms : 0;
}

/** A reading that slow ground on both sides contradicts is a glitch and does not count as speed. */
function measure(pings: KmlPing[]): Leg[] {
  const legs = pings.slice(1).map((b, i) => {
    const ground = groundKmh(pings[i], b);
    return { ms: b.t - pings[i].t, ground, speed: Math.max(ground, b.velocityKmh) };
  });
  const slowGround = (l: Leg | undefined) =>
    l === undefined || (l.ms <= DENSE_GAP_MS && l.ground < FOOT_MAX_KMH);
  return legs.map((l, i) =>
    l.speed > FAST_KMH && slowGround(l) && slowGround(legs[i + 1]) ? { ...l, speed: l.ground } : l,
  );
}

/** Names fast legs, splitting off flights. One fast leg alone does not say what it was. */
function fastParts(legs: Leg[]): ActivityPart[] {
  const parts: ActivityPart[] = [];
  const flying = (l: Leg) => l.speed > FLIGHT_KMH;
  for (let i = 0; i < legs.length; ) {
    let j = i;
    while (j < legs.length && flying(legs[j]) === flying(legs[i])) j++;
    const group = legs.slice(i, j);
    const speeds = group.map((l) => l.speed).sort((a, b) => a - b);
    const quick = speeds.filter((s) => s >= DRIVE_KMH).length;
    const median = speeds[Math.floor(speeds.length / 2)];
    let kind: ActivityKind = "vehicle";
    if (flying(legs[i])) {
      const crossed = group.some((l) => l.ground > FLIGHT_KMH);
      kind = crossed || group.length >= 2 ? "flight" : "unknown";
    } else if (group.length === 1) {
      kind = "unknown";
    } else if (
      quick >= 2 &&
      speeds[speeds.length - 1] <= DRIVE_MAX_KMH &&
      median >= DRIVE_MEDIAN_KMH
    ) {
      kind = "drive";
    }
    parts.push({ kind });
    i = j;
  }
  return parts;
}

/** A run of moving fixes; `lead` is the fix before it, where the movement began. */
interface Piece {
  from: number;
  to: number;
  lead: number;
}

/**
 * Names a stretch with no fast leg. Parked time does not count: the stretch is
 * split where nothing moved for {@link REST_MS} or where the ground between two
 * fixes went by faster than on foot, and each piece must qualify by itself.
 * Beside a faster part a piece must also be set apart from it by a stop, or it
 * may be traffic or a rough road. A piece that moved but does not qualify is
 * "unknown"; a short one beside a faster part is left to that part.
 */
function slowParts(
  pings: KmlPing[],
  anyFast: boolean,
  before: Leg | undefined,
  after: Leg | undefined,
): ActivityPart[] {
  const end = pings.length - 1;
  const gap = (a: number, b: number) => pings[b].t - pings[a].t;
  const pieces: Piece[] = [];
  pings.forEach((p, i) => {
    // The first fix closes the faster leg before it.
    if (p.velocityKmh <= MOVING_KMH || (i === 0 && before)) return;
    const last = pieces[pieces.length - 1];
    const tooFast = i > 0 && groundKmh(pings[i - 1], p) > FOOT_MAX_KMH;
    if (last && gap(last.to, i) < REST_MS && !tooFast) last.to = i;
    else
      pieces.push({
        from: i,
        to: i,
        lead: i > 0 && !tooFast && gap(i - 1, i) < REST_MS ? i - 1 : i,
      });
  });

  const hidesStop = (l: Leg) => l.ms >= STOP_MS && l.ground < FAST_KMH;
  // Between the faster leg and the first or last moving fix nothing moved, or
  // the fixes are too far apart to show the stop.
  const stopFirst = (p: Piece) => gap(0, p.from) >= STOP_MS;
  const stopLast = (p: Piece) =>
    gap(p.to, end) >= STOP_MS || (p.to > p.from && gap(p.to - 1, p.to) >= STOP_MS);

  // Pieces split by speed, not by a stop, may be one queue.
  const stopAfter = (n: number) => !anyFast || gap(pieces[n].to, pieces[n + 1].from) >= STOP_MS;

  const parts: ActivityPart[] = [];
  let loose: (ActivityPart & { pace: number }) | undefined;
  pieces.forEach((p, n) => {
    const apart =
      (n > 0 ? stopAfter(n - 1) : !before || hidesStop(before) || stopFirst(p)) &&
      (n < pieces.length - 1 ? stopAfter(n) : !after || hidesStop(after) || stopLast(p));
    const whole = pings.slice(p.lead, p.to + 1);
    const named = apart ? footPart(whole, p.from - p.lead, anyFast) : undefined;
    const last = parts[parts.length - 1];
    if (named) {
      // With nothing fast in the outing, a short piece belongs to the time on foot beside it.
      if (loose && belongsTo(named, loose)) {
        parts.pop();
        add(named, loose);
      }
      loose = undefined;
      parts.push(named);
      return;
    }
    const km = pathKm(whole);
    if (km < FOOT_MIN_KM || (anyFast && gap(p.lead, p.to) < SLOW_STRETCH_MS)) return;
    const own = {
      seconds: movingSeconds(whole),
      distanceKm: km,
      gainM: elevationProfile(whole).gainM,
      pace: medianOf(
        pings
          .slice(p.from, p.to + 1)
          .flatMap((q) => (q.velocityKmh > MOVING_KMH ? [q.velocityKmh] : [])),
      ),
    };
    if (!anyFast && last && last.kind !== "unknown" && belongsTo(last, own)) {
      add(last, own);
      return;
    }
    loose = anyFast ? undefined : { kind: "unknown", ...own };
    parts.push({ kind: "unknown" });
  });
  return parts;
}

type Figures = Pick<ActivityPart, "seconds" | "distanceKm" | "gainM">;

/** A shorter piece at the pace of the time on foot beside it. A faster one may be a ride. */
const belongsTo = (foot: ActivityPart, piece: Figures & { pace: number }) =>
  (piece.seconds ?? 0) < (foot.seconds ?? 0) &&
  piece.pace <= (foot.kind === "run" ? RUN_MAX_KMH : RUN_MIN_KMH);

function medianOf(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

function add(to: ActivityPart, more: Figures): void {
  to.seconds = (to.seconds ?? 0) + (more.seconds ?? 0);
  to.distanceKm = (to.distanceKm ?? 0) + (more.distanceKm ?? 0);
  to.gainM = (to.gainM ?? 0) + (more.gainM ?? 0);
}

/** `skip` leading fixes give the way its start; their readings belong to what came before. */
function footPart(pings: KmlPing[], skip: number, besideFast: boolean): ActivityPart | undefined {
  const readings = pings.slice(skip).map((p) => p.velocityKmh);
  const moving = readings.filter((v) => v > MOVING_KMH);
  // A rare reading above any pace on foot is a glitch. More are not.
  const onFoot = moving.filter((v) => v <= FOOT_MAX_KMH).sort((a, b) => a - b);
  const km = pathKm(pings);
  const ms = pings[pings.length - 1].t - pings[0].t;
  const reach = Math.max(
    ...pings.map((p) => haversineKm(pings[0].lat, pings[0].lon, p.lat, p.lon)),
  );
  if (
    moving.length - onFoot.length > Math.max(1, moving.length * GLITCH_SHARE) ||
    onFoot.length < FOOT_MIN_MOVING_FIXES ||
    onFoot.length / readings.length < FOOT_MIN_MOVING_SHARE ||
    ms < (besideFast ? FOOT_MIN_MS_IN_MIXED : FOOT_MIN_MS) ||
    km < FOOT_MIN_KM ||
    reach < FOOT_MIN_REACH_KM
  ) {
    return undefined;
  }
  const median = onFoot[Math.floor(onFoot.length / 2)];
  if (median > RUN_MAX_KMH) return undefined;
  const { gainM } = elevationProfile(pings);
  const climbs = gainM >= HIKE_GAIN_M && gainM / km >= HIKE_GAIN_PER_KM;
  const kind: ActivityKind = median >= RUN_MIN_KMH ? "run" : climbs ? "hike" : "on foot";
  // The part's own time leaves out parked gaps, as the outing's does (#344).
  return { kind, seconds: movingSeconds(pings), distanceKm: km, gainM };
}

function pathKm(pings: KmlPing[]): number {
  let km = 0;
  for (let i = 1; i < pings.length; i++) {
    km += haversineKm(pings[i - 1].lat, pings[i - 1].lon, pings[i].lat, pings[i].lon);
  }
  return km;
}

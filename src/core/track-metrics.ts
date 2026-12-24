import type { KmlPing } from "../adapters/location/mapshare.js";

const EARTH_RADIUS_KM = 6371;

/**
 * Great-circle distance between two lat/lon points in kilometers, using the
 * Haversine formula. Sufficient accuracy for trail-distance work — within
 * ~0.5% of geodesic methods over the < 1000 km ranges we care about.
 */
export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/** Cumulative Haversine distance across all consecutive ping pairs. */
export function totalDistanceKm(pings: KmlPing[]): number {
  if (pings.length < 2) return 0;
  let km = 0;
  for (let i = 1; i < pings.length; i++) {
    km += haversineKm(pings[i - 1].lat, pings[i - 1].lon, pings[i].lat, pings[i].lon);
  }
  return km;
}

export interface ElevationProfile {
  gainM: number;
  lossM: number;
  minM: number;
  maxM: number;
}

/**
 * Elevation aggregates over a smoothed altitude series.
 *
 * Handheld GPS altitude is noisy (10-15 m even with a fix). Without smoothing,
 * a single bad sample can inflate gain by 50+ meters. We apply a 5-point
 * median filter before differencing.
 */
export function elevationProfile(pings: KmlPing[]): ElevationProfile {
  if (pings.length === 0) return { gainM: 0, lossM: 0, minM: 0, maxM: 0 };
  const smoothed = medianSmooth(
    pings.map((p) => p.alt),
    5,
  );

  let gainM = 0;
  let lossM = 0;
  let minM = smoothed[0];
  let maxM = smoothed[0];
  for (let i = 1; i < smoothed.length; i++) {
    const delta = smoothed[i] - smoothed[i - 1];
    if (delta > 0) gainM += delta;
    else lossM += -delta;
    if (smoothed[i] < minM) minM = smoothed[i];
    if (smoothed[i] > maxM) maxM = smoothed[i];
  }
  return { gainM, lossM, minM, maxM };
}

function medianSmooth(values: number[], window: number): number[] {
  const half = Math.floor(window / 2);
  return values.map((_, i) => {
    const lo = Math.max(0, i - half);
    const hi = Math.min(values.length, i + half + 1);
    const slice = values.slice(lo, hi).sort((a, b) => a - b);
    return slice[Math.floor(slice.length / 2)];
  });
}

export interface PaceStats {
  avgKmh: number;
  p50Kmh: number;
  p95Kmh: number;
}

/** Speed quantiles using the per-ping velocityKmh that Garmin already populates. */
export function paceStats(pings: KmlPing[]): PaceStats {
  if (pings.length === 0) return { avgKmh: 0, p50Kmh: 0, p95Kmh: 0 };
  const speeds = pings.map((p) => p.velocityKmh).sort((a, b) => a - b);
  const avg = speeds.reduce((s, v) => s + v, 0) / speeds.length;
  return {
    avgKmh: avg,
    p50Kmh: percentile(speeds, 0.5),
    p95Kmh: percentile(speeds, 0.95),
  };
}

function percentile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const idx = q * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

/**
 * Total path length below which a session never went anywhere. Sized for the
 * sparse fixes of the device's stationary saver: dense fixes on a parked device
 * can accumulate GPS jitter past it, and the session then reads as moving.
 */
export const STATIONARY_KM = 0.2;

/**
 * True when the session covered less ground than {@link STATIONARY_KM}.
 * Geometry only, on purpose: it gates coordinate omission (PRD §8 D11), and a
 * small footprint pinpoints a location whether or not anyone moved inside it.
 * Classification uses {@link isAtRest}, which also weighs the device's speeds.
 */
export function isStationary(m: Pick<TrackMetrics, "distanceKm">): boolean {
  return m.distanceKm < STATIONARY_KM;
}

/** Device-reported speed above which a ping counts as moving. */
export const MOVING_KMH = 1;

/**
 * Share of pings that must report movement before a short session counts as
 * an outing. A short walk (#230: 2 of 3 moving) clears it; a parked device
 * whose only moving ping is the pickup to stop tracking (#222: 1 of 4) does not.
 */
export const MIN_MOVING_SHARE = 0.5;

/**
 * Moving pings needed before {@link activityHint} names a speed band, so one
 * incidental sample cannot decide a multi-hour session.
 */
export const MIN_MOVING_PINGS = 2;

/**
 * True when the session never went anywhere: its path is shorter than
 * {@link STATIONARY_KM} and fewer than {@link MIN_MOVING_SHARE} of its pings
 * report movement. Geometry alone cannot tell a parked device from a sparse
 * short walk (#222); both recorded 2026-09-12 sessions are under 0.2 km.
 */
export function isAtRest(pings: KmlPing[]): boolean {
  if (pings.length < 2) return false;
  const moving = pings.filter((p) => p.velocityKmh > MOVING_KMH).length;
  return totalDistanceKm(pings) < STATIONARY_KM && moving / pings.length < MIN_MOVING_SHARE;
}

export type RouteShape = "out-and-back" | "loop" | "point-to-point" | "stationary";

/**
 * Heuristic classifier from start/end/midpoint geometry.
 *
 *   session at rest (see isAtRest)           -> "stationary"
 *   start ~ end AND midpoint far from start  -> "out-and-back"
 *   start ~ end (no clear far midpoint)      -> "loop"
 *   start far from end                       -> "point-to-point"
 */
export function routeShape(pings: KmlPing[]): RouteShape {
  if (pings.length < 2) return "point-to-point";
  if (isAtRest(pings)) return "stationary";
  const start = pings[0];
  const end = pings[pings.length - 1];
  const mid = pings[Math.floor(pings.length / 2)];

  const startEndKm = haversineKm(start.lat, start.lon, end.lat, end.lon);
  const startMidKm = haversineKm(start.lat, start.lon, mid.lat, mid.lon);

  const LOOP_CLOSURE_KM = 0.1;
  const FAR_KM = 1.0;

  if (startEndKm < LOOP_CLOSURE_KM) {
    return startMidKm >= FAR_KM ? "out-and-back" : "loop";
  }
  return "point-to-point";
}

export type ActivityHint = "walk" | "hike" | "run" | "bike" | "drive" | "mixed" | "stationary";

type SpeedBand = Exclude<ActivityHint, "mixed" | "stationary">;

/**
 * Classify activity by the band that holds the most moving pings.
 *
 *   walk:  0-5 km/h
 *   hike:  5-9 km/h
 *   run:   9-15 km/h
 *   bike:  15-35 km/h
 *   drive: 35+ km/h
 *
 * Returns "stationary" for a session at rest (see {@link isAtRest}), and
 * "mixed" when fewer than {@link MIN_MOVING_PINGS} pings move or no band gets
 * a clear majority (>=40% of moving pings).
 */
export function activityHint(pings: KmlPing[]): ActivityHint {
  if (pings.length === 0) return "mixed";
  if (isAtRest(pings)) return "stationary";
  const moving = pings.filter((p) => p.velocityKmh > MOVING_KMH);
  if (moving.length < MIN_MOVING_PINGS) return "mixed";

  const counts: Record<SpeedBand, number> = {
    walk: 0,
    hike: 0,
    run: 0,
    bike: 0,
    drive: 0,
  };
  for (const p of moving) {
    if (p.velocityKmh < 5) counts.walk++;
    else if (p.velocityKmh < 9) counts.hike++;
    else if (p.velocityKmh < 15) counts.run++;
    else if (p.velocityKmh < 35) counts.bike++;
    else counts.drive++;
  }

  const sorted = (Object.entries(counts) as Array<[SpeedBand, number]>).sort(
    ([, a], [, b]) => b - a,
  );
  const [topName, topCount] = sorted[0];
  if (topCount / moving.length >= 0.4) return topName;
  return "mixed";
}

/**
 * Shortest gap between consecutive fixes that can count as parked time (#344).
 * The device's own intervals while moving stay well below it; its stationary
 * saver stretches the interval to hours (14400 s seen on the Mini 3 Plus).
 */
export const PARKED_GAP_S = 900;

/**
 * Straight-line distance between the two fixes of a gap below which that gap
 * can count as parked time (#344).
 */
export const PARKED_GAP_KM = 0.5;

/**
 * Moving time below which the track does not show how long the movement took
 * (#344): parked gaps left next to nothing, so the whole span is used instead.
 */
export const MIN_MOVING_S = 60;

/**
 * Time spent moving: the sum of the gaps between consecutive fixes, without the
 * gaps where the device sat parked (#344).
 *
 * See {@link isParkedGap} for which gaps are parked.
 */
export function movingSeconds(pings: KmlPing[]): number {
  let ms = 0;
  for (let i = 1; i < pings.length; i++) {
    if (!isParkedGap(pings[i - 1], pings[i])) ms += pings[i].t - pings[i - 1].t;
  }
  return Math.round(ms / 1000);
}

/**
 * True when the device sat parked between two consecutive fixes (#344): the gap
 * lasts at least {@link PARKED_GAP_S}, the fixes are less than
 * {@link PARKED_GAP_KM} apart, and at least one of them reports less than
 * {@link MOVING_KMH}.
 *
 * Either end at rest is enough: a stop often ends on the fix sent as the car
 * moves off, already at speed. Accepted cost: on a sparse interval, a loop or a
 * slow climb that has one end at rest and ends within 0.5 km of where it began
 * counts as parked. Parked fixes closer together than the floor, and a gap
 * moving at both ends, still count as moving. Thinned fixes
 * (#361) are about 2 min apart at the 16 MiB ceiling, so they never reach the
 * gap floor.
 */
export function isParkedGap(a: KmlPing, b: KmlPing): boolean {
  return (
    b.t - a.t >= PARKED_GAP_S * 1000 &&
    haversineKm(a.lat, a.lon, b.lat, b.lon) < PARKED_GAP_KM &&
    (a.velocityKmh < MOVING_KMH || b.velocityKmh < MOVING_KMH)
  );
}

export interface TrackMetrics {
  pingCount: number;
  startedAt: number;
  closedAt: number;
  /** Wall-clock span from the first fix to the last, parked time included. */
  durationSeconds: number;
  /** {@link durationSeconds} without parked gaps (#344); the time a post shows. */
  movingSeconds: number;
  distanceKm: number;
  pace: PaceStats;
  elevation: ElevationProfile;
  routeShape: RouteShape;
  activityHint: ActivityHint;
}

/** Faster than any road or rail vehicle this device rides in, in km/h (155 mph). */
export const AIRBORNE_KMH = 250;

/** True when the speeds show that part of the outing was flown (#393). */
export function flewPartWay(m: SpeedFacts): boolean {
  return topKmh(m) > AIRBORNE_KMH;
}

type SpeedFacts = Pick<TrackMetrics, "pace" | "distanceKm" | "movingSeconds">;

/**
 * The fastest the outing is known to have gone: the 95th-percentile fix speed,
 * or distance over moving time when that is higher because the fast part has no
 * fixes. Moving time, so a night parked cannot dilute a flight (#344).
 */
export function topKmh(m: SpeedFacts): number {
  const overall = m.movingSeconds >= MIN_MOVING_S ? (m.distanceKm * 3600) / m.movingSeconds : 0;
  return Math.max(m.pace.p95Kmh, overall);
}

/** True when the outing never left one place (see {@link isAtRest}). */
export function stayedPut(m: Pick<TrackMetrics, "routeShape" | "activityHint">): boolean {
  return m.routeShape === "stationary" || m.activityHint === "stationary";
}

/**
 * The outing's seconds as the device reply, the narrative and the published
 * figures line state them (#393): moving time, without parked gaps (#344). An
 * outing that stayed in one place keeps the whole span, since the time there is
 * what it is about. So does one with under {@link MIN_MOVING_S} of moving time.
 */
export function outingSeconds(
  m: Pick<TrackMetrics, "durationSeconds" | "movingSeconds" | "routeShape" | "activityHint">,
): number {
  return stayedPut(m) || m.movingSeconds < MIN_MOVING_S ? m.durationSeconds : m.movingSeconds;
}

/** Aggregate every metric the narrative pipeline needs into one record. */
export function computeMetrics(pings: KmlPing[]): TrackMetrics {
  if (pings.length === 0) {
    return {
      pingCount: 0,
      startedAt: 0,
      closedAt: 0,
      durationSeconds: 0,
      movingSeconds: 0,
      distanceKm: 0,
      pace: { avgKmh: 0, p50Kmh: 0, p95Kmh: 0 },
      elevation: { gainM: 0, lossM: 0, minM: 0, maxM: 0 },
      routeShape: "point-to-point",
      activityHint: "mixed",
    };
  }
  const startedAt = pings[0].t;
  const closedAt = pings[pings.length - 1].t;
  return {
    pingCount: pings.length,
    startedAt,
    closedAt,
    durationSeconds: Math.round((closedAt - startedAt) / 1000),
    movingSeconds: movingSeconds(pings),
    distanceKm: totalDistanceKm(pings),
    pace: paceStats(pings),
    elevation: elevationProfile(pings),
    routeShape: routeShape(pings),
    activityHint: activityHint(pings),
  };
}

/**
 * Smallest ratio of velocity-derived distance to Haversine distance that reads
 * as under-sampling. GPS speed noise and corner-cutting between dense fixes
 * stay well under 2x; the 2026-09-12 field test that motivated this (#230) hit
 * 8.8x.
 */
export const UNDERSAMPLED_SPEED_RATIO = 2;

/**
 * Longest gap between consecutive fixes below which a track is never called
 * under-sampled, whatever the speed ratio. Dense fixes with a large ratio point
 * at noisy device velocities, not at movement nobody recorded.
 */
export const UNDERSAMPLED_MIN_GAP_S = 300;

export interface SamplingAssessment {
  /** True when the Haversine distance is likely far below the path actually walked. */
  undersampled: boolean;
  /** Velocity-derived distance ÷ Haversine distance; Infinity when the polyline has no length. */
  speedRatio: number;
  /** Distance implied by the device's reported speeds over {@link outingSeconds} (#344). */
  estimatedDistanceKm: number;
  /** Longest gap between consecutive fixes, in seconds; parked gaps left out of the time (#344) are not counted. */
  maxGapSeconds: number;
}

/**
 * Decide whether the polyline under-measures the real path (#230).
 *
 * The device's own per-ping velocities (via {@link paceStats}) and the
 * Haversine distance across the pings are computed independently. When the
 * first implies much more ground than the second, and the fixes are far apart
 * in time, the device moved between fixes that were never recorded. Both
 * conditions must hold, and the implied distance must clear
 * {@link STATIONARY_KM}, so a parked device with jittery velocities is not
 * flagged. A session at rest ({@link isAtRest}) is never flagged either: one
 * pickup ping on a parked device otherwise implies kilometres (#222).
 */
export function samplingAssessment(
  pings: KmlPing[],
  metrics: TrackMetrics,
  thinned = false,
): SamplingAssessment {
  const seconds = outingSeconds(metrics);
  const leavesOutParked = seconds !== metrics.durationSeconds;
  let maxGapSeconds = 0;
  for (let i = 1; i < pings.length; i++) {
    // A parked gap is a stop, not a recording gap (#344), unless it is nearly all there is.
    if (leavesOutParked && isParkedGap(pings[i - 1], pings[i])) continue;
    maxGapSeconds = Math.max(maxGapSeconds, Math.round((pings[i].t - pings[i - 1].t) / 1000));
  }
  // The outing's time, not the span (#344): parked hours times the average speed imply ground nobody covered.
  const estimatedDistanceKm = (metrics.pace.avgKmh * seconds) / 3600;
  const speedRatio =
    metrics.distanceKm > 0
      ? estimatedDistanceKm / metrics.distanceKm
      : estimatedDistanceKm > 0
        ? Infinity
        : 0;
  // Thinned fixes (#361) are gappy by construction, so they say nothing about the device's sampling.
  const undersampled =
    !thinned &&
    !isAtRest(pings) &&
    estimatedDistanceKm >= STATIONARY_KM &&
    speedRatio >= UNDERSAMPLED_SPEED_RATIO &&
    maxGapSeconds >= UNDERSAMPLED_MIN_GAP_S;
  return { undersampled, speedRatio, estimatedDistanceKm, maxGapSeconds };
}

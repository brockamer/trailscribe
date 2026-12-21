import type { Env } from "../env.js";
import {
  outingStarts,
  rebaseStartRecord,
  sameStartRecord,
  startsAfter,
  withLegStart,
  type TrackStartRecord,
} from "./track-start-record.js";
import { getJSON, putJSON } from "../adapters/storage/kv.js";
import type { GarminEvent, ProviderWatch } from "./types.js";
import type { SamplingAssessment, TrackMetrics } from "./track-metrics.js";
import {
  withCheckpoint,
  isCheckpointDone,
  readCheckpoint,
  sha256Hex,
  IDEMPOTENCY_TTL_SECONDS,
} from "./idempotency.js";
import {
  parsePings,
  pingsToTuples,
  streamMapShareTrack,
  tuplesToPings,
  type KmlPing,
  type PingTuple,
  type TooLongTrack,
} from "../adapters/location/mapshare.js";
import { computeMetrics, samplingAssessment, STATIONARY_KM } from "./track-metrics.js";
import { generateTrackNarrative } from "./narrative.js";
import { publishTrackPost } from "../adapters/publish/github-pages.js";
import { sendReply } from "../adapters/outbound/garmin-ipc-inbound.js";
import { buildReply, SMS_MAX } from "./reply.js";
import { recordTransaction } from "./ledger.js";
import { log } from "../adapters/logging/worker-logs.js";
import { reverseGeocode } from "../adapters/location/geocode.js";
import { currentWeather } from "../adapters/location/weather.js";
import { kmToMi, mToFt } from "./units.js";
import {
  appendTrackPost,
  clearTrackNotesBetween,
  refreshTrackNotesTtl,
  readTrackNotes,
  selectSessionEntries,
  type TrackOuting,
  type TrackPostEntry,
} from "./track-notes.js";

const TRACK_RECORD_TTL_SECONDS = 60 * 60 * 24 * 365;
const TRACK_START_TTL_SECONDS = 60 * 60 * 24;

/**
 * TTL for a rewritten OPEN start record (#350): the 24 h restart deadline counts
 * from the newest start left in it, not from the rewrite. KV's minimum is 60 s,
 * so an already-late record is written with 60. Device time and Worker time can
 * differ a little; that only shifts the deadline by the same amount.
 */
function openRecordTtl(rec: TrackStartRecord): number {
  const starts = outingStarts(rec);
  const newest = starts[starts.length - 1];
  if (newest === undefined) return TRACK_START_TTL_SECONDS;
  const left = Math.floor(TRACK_START_TTL_SECONDS - (Date.now() - newest) / 1000);
  // Capped so a device clock running ahead cannot keep a record past ~25 h.
  return Math.min(TRACK_START_TTL_SECONDS + 3600, Math.max(60, left));
}
const TRACK_INTERVAL_TTL_SECONDS = 60 * 60 * 24;
/** Diagnostic history outlives the interval latch: a field test can span days. */
const TRACK_EVENTS_TTL_SECONDS = 60 * 60 * 24 * 7;
/** Bounded so one chatty device cannot grow the value past KV's 25 MB limit. */
const TRACK_EVENTS_MAX = 25;

export type { TrackStartRecord } from "./track-start-record.js";

/** What `recordSessionStart` did with a Start (#342). */
export interface RecordStartResult {
  status: "recorded" | "unchanged" | "ignored" | "resumed";
  /** Why a Start was ignored. */
  reason?: "same_as_stop" | "older_than_open" | "older_than_stop";
  /** `resumed` only: the outing's first start (a resume never changes it). */
  startedAt?: number;
  /** `resumed` only: seconds from the latest earlier start of the outing to this Start. */
  gapSeconds?: number;
  /** `resumed` only: leg starts now held (the 24 cap applies). */
  legCount?: number;
  /** `resumed` only: an OLDER leg start pushed out by the cap (never this Start itself). */
  droppedLegStart?: number;
}

/**
 * `track_last_stop:<imei>` (#342): the last Stop that closed a session, kept 24h
 * so a same-timestamp Start that arrives after the Stop finished and cleared
 * `track_start` is still recognised as spurious. `startedAt` is the session the
 * Stop closed; it lowers the notes prune floor while that outing's Stop may
 * still be retried.
 */
interface LastStopRecord {
  closedAt: number;
  startedAt: number;
}
const trackLastStopKey = (imei: string): string => `track_last_stop:${imei}`;
const trackWindowKey = (idemKey: string): string => `track_window:${idemKey}`;

/** Read the last-stop tombstone, or null. */
export async function readLastStop(env: Env, imei: string): Promise<LastStopRecord | null> {
  return getJSON<LastStopRecord>(env.TS_TRACKS, trackLastStopKey(imei));
}

/**
 * Write the last-stop tombstone (#342). A Stop writes it when it stamps, before
 * anything is cleared, so a same-timestamp Start can see it.
 */
export async function writeLastStop(
  env: Env,
  imei: string,
  closedAt: number,
  startedAt: number,
): Promise<void> {
  // Never move the tombstone backwards: a late Stop for an older outing must
  // not hide a newer Stop's timestamp.
  const existing = await readLastStop(env, imei);
  if (existing && existing.closedAt > closedAt) return;
  await putJSON(
    env.TS_TRACKS,
    trackLastStopKey(imei),
    { closedAt, startedAt },
    { expirationTtl: TRACK_START_TTL_SECONDS },
  );
}

interface TrackIntervalRecord {
  intervalSec: number;
  recordedAt: number;
}

const trackStartKey = (imei: string): string => `track_start:${imei}`;
const trackIntervalKey = (imei: string): string => `track_interval:${imei}`;
const trackEventsKey = (imei: string): string => `track_events:${imei}`;

/**
 * Record an open tracking session's start timestamp (from a Garmin mc 10
 * "Start Track" event). The companion mc 12 "Stop Track" handler reads this
 * to set the MapShare KML query's `d1` lower bound, so each closed session
 * pulls only its own breadcrumbs instead of an ambiguous lookback window.
 *
 * 24h TTL covers any reasonable session length while ensuring stale starts
 * (e.g. battery died mid-session, never sent mc 12) don't bleed into the
 * next session.
 *
 * Reads the existing record and the last-stop tombstone first (#342, #350)
 * because Start and Stop can arrive out of order. The record is rebased past
 * the tombstone's `closedAt` (starts at or before it belong to a closed outing).
 * Returns a status:
 * - `ignored` when the record is stamped stopped at exactly this Start's
 *   timestamp, or the tombstone has it as `closedAt` (`same_as_stop`: a Stop and
 *   Start with one device timestamp, Stop landed first, so the Start is
 *   spurious); when an OPEN record already starts later (`older_than_open`); or
 *   when it predates a stamped record's stop time or the tombstone's `closedAt`
 *   (`older_than_stop`: a late leg of an outing already closed). In each case an
 *   older Start arrived late. Nothing is written.
 * - `unchanged` for a re-delivery of a start the outing already holds.
 * - `resumed` when a session is open: the Start is another leg of the same
 *   outing (a car restart), added to `legStarts` (at most 24; the oldest leg is
 *   dropped past that, which loses only a split point). `startedAt` never moves.
 * - `recorded` otherwise: a fresh `{startedAt}` (a new Start reopens the session
 *   after a Stop closed the old outing, #300).
 *
 * Without compare-and-set the read and the write are separate KV calls, and KV
 * reads can be up to about 60 s stale, so these guards narrow the races but do
 * not close them; #153 is the durable fix.
 */
export async function recordSessionStart(
  env: Env,
  imei: string,
  startedAt: number,
): Promise<RecordStartResult> {
  const raw = await readSessionStart(env, imei);
  const lastStop = await readLastStop(env, imei);
  // The Stop (stamped record, or tombstone once it cleared the record) has this
  // very timestamp: a Stop and a Start with one device timestamp, Stop first.
  if (raw?.stoppedAt === startedAt || lastStop?.closedAt === startedAt) {
    return { status: "ignored", reason: "same_as_stop" };
  }
  if (raw && outingStarts(raw).includes(startedAt)) return { status: "unchanged" };
  const rebased = raw ? rebaseStartRecord(raw, lastStop?.closedAt) : null;
  if (rebased === null || rebased.kind === "closed") {
    if (raw?.stoppedAt !== undefined && startedAt < raw.stoppedAt) {
      return { status: "ignored", reason: "older_than_stop" };
    }
    // A late leg of an outing whose Stop already finished (record cleared).
    if (lastStop && startedAt < lastStop.closedAt) {
      return { status: "ignored", reason: "older_than_stop" };
    }
    await putJSON(env.TS_TRACKS, trackStartKey(imei), { startedAt } satisfies TrackStartRecord, {
      expirationTtl: TRACK_START_TTL_SECONDS,
    });
    return { status: "recorded" };
  }
  if (startedAt < rebased.startedAt) return { status: "ignored", reason: "older_than_open" };
  const before = [rebased.startedAt, ...rebased.legStarts].filter((x) => x < startedAt);
  const gapSeconds = (startedAt - before[before.length - 1]) / 1000;
  const { legStarts, dropped } = withLegStart(rebased.legStarts, startedAt);
  const record: TrackStartRecord = { startedAt: rebased.startedAt, legStarts };
  // LEGACY(#350): remove 24 h after deploy
  if (raw?.previousStartedAt !== undefined) record.previousStartedAt = raw.previousStartedAt;
  // Also persists the rebase of a stale-written record.
  await putJSON(env.TS_TRACKS, trackStartKey(imei), record, {
    expirationTtl: TRACK_START_TTL_SECONDS,
  });
  // Keep the outing's notes alive as long as the outing (never blocks the Start).
  try {
    await refreshTrackNotesTtl(env, imei);
  } catch (err) {
    log({
      event: "track_notes_ttl_refresh_failed",
      level: "warn",
      imei,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return {
    status: "resumed",
    startedAt: rebased.startedAt,
    gapSeconds,
    legCount: legStarts.length,
    // `dropped === startedAt` means this Start was itself the oldest of 25 and
    // was never stored: no older leg was lost.
    ...(dropped !== undefined && dropped !== startedAt ? { droppedLegStart: dropped } : {}),
  };
}

/** Read the current open-session start timestamp for an IMEI, or null. */
export async function readSessionStart(env: Env, imei: string): Promise<TrackStartRecord | null> {
  return getJSON<TrackStartRecord>(env.TS_TRACKS, trackStartKey(imei));
}

/**
 * startedAt when a track_start record exists and is not stamped stopped; else
 * null. `!note` uses this to tell whether a session is open (#300).
 */
export async function readOpenSessionStart(env: Env, imei: string): Promise<number | null> {
  return (await readOpenSession(env, imei))?.startedAt ?? null;
}

/**
 * The open session's start plus the prune floor for its notes (#342). The raw
 * record is rebased against the last Stop's `closedAt` (#350): starts at or
 * before it belong to a closed outing, so a stale-written record is corrected
 * on read. A stamped record, or one the rebase empties, is closed (null). The
 * floor is the lowest start of an outing whose Stop may still arrive
 * (the session the last Stop closed, or a LEGACY(#350) `previousStartedAt`), so a `!note` or
 * `!post` in the new session prunes below it only and a late Stop still finds
 * the earlier outing's entries.
 */
export async function readOpenSession(
  env: Env,
  imei: string,
): Promise<{ startedAt: number; floor: number } | null> {
  const raw = await readSessionStart(env, imei);
  if (!raw) return null;
  const lastStop = await readLastStop(env, imei);
  const r = rebaseStartRecord(raw, lastStop?.closedAt);
  if (r.kind === "closed") return null;
  const floor = Math.min(
    r.startedAt,
    raw.previousStartedAt ?? Infinity, // LEGACY(#350): remove 24 h after deploy
    lastStop?.startedAt ?? Infinity,
  );
  return { startedAt: r.startedAt, floor };
}

/**
 * Best-effort (#300): when a session is open, append the post to its notes
 * (idempotent by id). Never throws; a failure logs `track_post_record_failed`.
 */
export async function recordPostForOpenTrack(
  env: Env,
  imei: string,
  post: TrackPostEntry,
): Promise<void> {
  try {
    const open = await readOpenSession(env, imei);
    if (open === null) return;
    await appendTrackPost(env, imei, open.startedAt, post, open.floor);
  } catch (err) {
    log({
      event: "track_post_record_failed",
      level: "warn",
      imei,
      key: post.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Q6-A (#300): stamp the session stopped so a `!note` arriving after Stop is
 * refused even while the Stop flow is still running or has refused to post.
 * Writes `{startedAt, stoppedAt}` with the 24h TTL; a no-op when the record is
 * already stamped, so a re-delivered Stop writes once. Throws on KV failure.
 * The write re-puts `track_start` with the 24h TTL, so the record now lives 24h
 * from the Stop rather than from the Start. Harmless: a later Stop can still
 * reuse the start time, as a re-delivery needs.
 *
 * Acts only on the session the Stop closes (#342): it re-reads the record and
 * skips when it is gone or has a different `startedAt` (a new Start landed),
 * and returns false then. It returns true when it wrote, or when the record is
 * already stamped for this session (a retried Stop). Without compare-and-set a
 * gap remains between that read and the write (KV reads can be about 60 s stale,
 * so the guard narrows the race, not closes it); #153 is the
 * durable fix.
 */
export async function markSessionStopped(
  env: Env,
  imei: string,
  record: TrackStartRecord,
  stoppedAt: number,
): Promise<boolean> {
  if (record.stoppedAt !== undefined) return true;
  const current = await readSessionStart(env, imei);
  if (!current || current.startedAt !== record.startedAt) return false;
  // Already stamped for this session (a retried Stop): nothing changed.
  if (current.stoppedAt !== undefined) return true;
  // Keep previousStartedAt: a Stop that retires a spurious Start and is then
  // refused must still leave the earlier outing's lower bound for a later Stop.
  const stamped: TrackStartRecord = { startedAt: record.startedAt, stoppedAt };
  if (current.previousStartedAt !== undefined)
    stamped.previousStartedAt = current.previousStartedAt;
  await putJSON(env.TS_TRACKS, trackStartKey(imei), stamped, {
    expirationTtl: TRACK_START_TTL_SECONDS,
  });
  return true;
}

/**
 * Delete the open-session start record after a successful Stop Track flow.
 * Idempotent — KV.delete is a no-op on missing keys. It also removes the
 * Q6-A stop stamp, since the stamp lives in the same record.
 */
export async function clearSessionStart(env: Env, imei: string): Promise<void> {
  await env.TS_TRACKS.delete(trackStartKey(imei));
}

/**
 * LEGACY(#350): remove 24 h after deploy. After a Stop closed the PREVIOUS
 * outing while a newer session is open (#342), drop `previousStartedAt` so a
 * second stale Stop cannot post the earlier outing twice. Keeps `legStarts` and
 * `stoppedAt`. Rewrites the record (24h TTL restarts) only when it still holds
 * `currentStartedAt`. Same KV-staleness gap (up to about 60 s) as the other
 * guarded writes: the guard narrows the race, never closes it; #153 is the
 * durable fix.
 */
export async function dropPreviousStart(
  env: Env,
  imei: string,
  currentStartedAt: number,
): Promise<boolean> {
  const rec = await readSessionStart(env, imei);
  if (!rec || rec.startedAt !== currentStartedAt || rec.previousStartedAt === undefined) {
    return false;
  }
  const next: TrackStartRecord = { startedAt: rec.startedAt };
  if (rec.stoppedAt !== undefined) next.stoppedAt = rec.stoppedAt;
  if (Array.isArray(rec.legStarts) && rec.legStarts.length > 0) next.legStarts = rec.legStarts;
  await putJSON(env.TS_TRACKS, trackStartKey(imei), next, {
    expirationTtl: next.stoppedAt === undefined ? openRecordTtl(next) : TRACK_START_TTL_SECONDS,
  });
  return true;
}

/** The session a Stop closes, resolved once and checkpointed (#342). */
type StopWindow =
  | { kind: "none" }
  | { kind: "current"; startedAt: number }
  | {
      kind: "previous";
      startedAt: number;
      retireCurrent: boolean;
      currentStartedAt: number;
    }
  | { kind: "stale"; currentStartedAt: number; retire?: boolean };

/**
 * The Stop's window, resolved once and stored under its own key (#342):
 * `track_window:<idemKey>` in TS_IDEMPOTENCY, with the idem record's own TTL. It is a separate key because the `idem:<key>` record is seeded by
 * the webhook milliseconds earlier, and KV allows about one write per second
 * per key (#259). A retry, even after a Start landed in between, reuses it.
 */
async function readOrResolveStopWindow(
  env: Env,
  imei: string,
  idemKey: string,
  closedAt: number,
): Promise<StopWindow> {
  const stored = await getJSON<StopWindow>(env.TS_IDEMPOTENCY, trackWindowKey(idemKey));
  if (stored) return stored;
  const window = await resolveStopWindow(env, imei, idemKey, closedAt);
  try {
    await putJSON(env.TS_IDEMPOTENCY, trackWindowKey(idemKey), window, {
      expirationTtl: IDEMPOTENCY_TTL_SECONDS,
    });
  } catch (err) {
    // Without the stored window a retry re-resolves against the current record.
    log({
      event: "track_window_store_failed",
      level: "warn",
      imei,
      idemKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return window;
}

/**
 * Decide which session a Stop at `closedAt` closes; see handleStopTrack.
 *
 * The record is rebased past the last Stop's `closedAt` (#350), so a
 * stale-written record cannot reopen a closed outing. `current` closes
 * `[startedAt, closedAt]`; legs after `closedAt` are split off the live record
 * later (`splitOrStampAfterStop`). A record the rebase empties while unstamped
 * is `none`: its outing was already posted, so a later Stop must not post it
 * again. A STAMPED record still lets a later Stop post `[startedAt, closedAt]`
 * (the second Stop after a refusal, D15); a retired stamp is `none`. Reads can
 * be about 60 s stale (no compare-and-set), so this narrows races, never
 * closes them; #153 is the durable fix.
 */
async function resolveStopWindow(
  env: Env,
  imei: string,
  idemKey: string,
  closedAt: number,
): Promise<StopWindow> {
  // This Stop's own tombstone (written before the split) means it already
  // closed the outing starting at `lastStop.startedAt`. A retry whose stored
  // window was lost (the window put failed, or a cached miss) must resolve to
  // that outing, not judge itself against the next outing the split left. A
  // none or retire tombstone has startedAt === closedAt and is excluded.
  const own = await readLastStop(env, imei);
  if (own && own.closedAt === closedAt && own.startedAt < closedAt) {
    return { kind: "current", startedAt: own.startedAt };
  }
  const raw = await readSessionStart(env, imei);
  if (!raw) return { kind: "none" };
  // LEGACY(#350): remove 24 h after deploy
  // A pre-#350 record that replaced an open session carries `previousStartedAt`:
  // a Stop before the newer start (or one retiring a spurious Start) closes the
  // earlier outing, exactly as before.
  if (raw.previousStartedAt !== undefined) {
    const prev = raw.previousStartedAt; // LEGACY(#350): remove 24 h after deploy
    const retiredStamp = raw.stoppedAt === raw.startedAt; // LEGACY(#350): remove 24 h after deploy
    if (prev < closedAt && (closedAt <= raw.startedAt || retiredStamp)) {
      // LEGACY(#350): remove 24 h after deploy
      log({
        event: "track_stop_closes_previous",
        level: "info",
        imei,
        idemKey,
        startedAt: prev,
        currentStartedAt: raw.startedAt,
        closedAt,
      });
      return {
        kind: "previous",
        startedAt: prev,
        // A retired start is cleared once its earlier outing posts, so a later
        // Stop cannot post it as a session of its own.
        retireCurrent: closedAt === raw.startedAt || retiredStamp,
        currentStartedAt: raw.startedAt,
      };
    }
  }
  const lastStop = own;
  const r = rebaseStartRecord(raw, lastStop?.closedAt);
  let startedAt: number;
  if (r.kind === "open") {
    startedAt = r.startedAt;
  } else {
    // Unstamped and emptied by the rebase: that outing was already posted.
    if (raw.stoppedAt === undefined) return { kind: "none" };
    // A retired spurious Start is no session at all.
    if (raw.stoppedAt === raw.startedAt && closedAt > raw.startedAt) return { kind: "none" };
    startedAt = raw.startedAt;
  }
  if (closedAt > startedAt) return { kind: "current", startedAt };
  // Same timestamp: this Stop retires that Start. Earlier: a stale Stop.
  const retire = closedAt === startedAt;
  log({
    event: "track_stop_stale",
    level: "warn",
    imei,
    idemKey,
    closedAt,
    currentStartedAt: startedAt,
    ...(retire ? { reason: "equal_timestamp_retired" } : {}),
  });
  return { kind: "stale", currentStartedAt: startedAt, retire };
}

/**
 * After a Stop closed `[closedStartedAt, closedAt]`, leave the record holding
 * only what comes after it (#350). Starts after `closedAt` (resumed legs, a
 * Start that raced the Stop) become the next outing: the first is its
 * `startedAt`, the rest its `legStarts`. With none, the record is stamped
 * `{closedStartedAt, stoppedAt: closedAt}` (Q6-A, #300) so a later `!note` is
 * refused. Recomputed from the record each time, so a retry that finds it
 * already split, stamped, or gone writes nothing; it stamps only a record that
 * still holds a start at or before `closedAt`, not the next outing (a stale
 * read can still slip past this; #153). Returns
 * the record left, or null when it was missing. Best-effort: the caller catches and logs.
 *
 * The cutoff is the later of this Stop and the tombstone, so a tombstone hidden
 * by a cached miss cannot hide this Stop's own close. Without compare-and-set,
 * and with KV reads up to about 60 s stale, a stale read here can still stamp
 * over a real leg (#347): the guards narrow the races, never close them; #153
 * is the durable fix.
 */
async function splitOrStampAfterStop(
  env: Env,
  imei: string,
  closedStartedAt: number,
  closedAt: number,
  idemKey: string,
): Promise<TrackStartRecord | null> {
  const raw = await readSessionStart(env, imei);
  if (!raw) {
    log({
      event: "track_session_changed_during_stop",
      level: "info",
      imei,
      idemKey,
      closedStartedAt,
      phase: "stamp",
    });
    return null;
  }
  if (raw.stoppedAt !== undefined) {
    // Already stamped: this Stop's own stamp on a retry, or another Stop's.
    if (raw.stoppedAt !== closedAt) {
      log({
        event: "track_session_changed_during_stop",
        level: "info",
        imei,
        idemKey,
        closedStartedAt,
        phase: "stamp",
      });
    }
    return raw;
  }
  const lastStop = await readLastStop(env, imei);
  const cutoff = Math.max(closedAt, lastStop?.closedAt ?? -Infinity);
  const next = startsAfter(raw, cutoff);
  // LEGACY(#350): a split ends the outing the pointer named; drop it.
  if (next) delete next.previousStartedAt;
  if (next) {
    if (sameStartRecord(raw, next)) return raw; // a retry that finds it already split
    await putJSON(env.TS_TRACKS, trackStartKey(imei), next, {
      expirationTtl: openRecordTtl(next),
    });
    log({
      event: "track_stop_splits_outing",
      level: "info",
      imei,
      idemKey,
      startedAt: closedStartedAt,
      closedAt,
      nextStartedAt: next.startedAt,
      nextLegCount: next.legStarts?.length ?? 0,
    });
    return next;
  }
  // Stamp only a record that still holds a start at or before `closedAt` (the
  // same guard as the cleanup). Otherwise it is the next outing, which a later
  // Stop's tombstone has passed: leave it alone.
  if (!outingStarts(raw).some((x) => x <= closedAt)) {
    log({
      event: "track_session_changed_during_stop",
      level: "info",
      imei,
      idemKey,
      closedStartedAt,
      phase: "stamp",
    });
    return raw;
  }
  const stamped: TrackStartRecord = { startedAt: closedStartedAt, stoppedAt: closedAt };
  // LEGACY(#350): remove 24 h after deploy
  if (raw.previousStartedAt !== undefined) stamped.previousStartedAt = raw.previousStartedAt;
  await putJSON(env.TS_TRACKS, trackStartKey(imei), stamped, {
    expirationTtl: TRACK_START_TTL_SECONDS,
  });
  return stamped;
}

/**
 * Persist the device's current tracking interval (seconds). Called whenever a
 * tracking event carries `status.intervalChange > 0` — per Garmin IPC Outbound
 * spec, that field is nonzero only when the interval actually changed, so we
 * latch the last-known value here so downstream handlers can read it on any
 * subsequent event. 24h TTL mirrors `track_start` (graceful degradation: a
 * device that hasn't reported an interval change in 24h drops out of the hint,
 * which is preferable to surfacing a stale value).
 */
export async function recordTrackInterval(
  env: Env,
  imei: string,
  intervalSec: number,
): Promise<void> {
  await putJSON(
    env.TS_TRACKS,
    trackIntervalKey(imei),
    { intervalSec, recordedAt: Date.now() },
    { expirationTtl: TRACK_INTERVAL_TTL_SECONDS },
  );
}

/**
 * One tracking event's status block, verbatim, with enough context to place it.
 *
 * `status` is deliberately `Record<string, unknown>` rather than
 * `GarminEvent["status"]`. The webhook validates the envelope with a type guard
 * (`isGarminEnvelope` in app.ts), not a zod schema, so nothing strips fields the
 * interface does not declare — they are present at runtime and this is the only
 * place that keeps them.
 */
export interface TrackEventSnapshot {
  /** When the Worker saw it (ms epoch). */
  at: number;
  messageCode?: number;
  /** The device's own timestamp for the event (ms epoch). */
  timeStamp?: number;
  status: Record<string, unknown>;
}

/**
 * Append a tracking event's full status block to a bounded per-IMEI history.
 *
 * Exists because `recordTrackInterval` keeps a single number and throws the rest
 * away. The 2026-09-12 walking field test could not be explained as a result:
 * the device reported a 14400 s interval two minutes into a walk on a unit
 * configured for 2 minutes, and the payload that would say whether that was
 * power saving, a plan limit, or our own misreading of `intervalChange` was
 * already gone.
 *
 * A history rather than a latest-value, because a session's mc 12 arrives after
 * its mc 11 and would otherwise overwrite the very event under investigation.
 */
export async function recordTrackEvent(env: Env, imei: string, event: GarminEvent): Promise<void> {
  const prior = (await getJSON<TrackEventSnapshot[]>(env.TS_TRACKS, trackEventsKey(imei))) ?? [];
  const snapshot: TrackEventSnapshot = {
    at: Date.now(),
    messageCode: event.messageCode,
    timeStamp: event.timeStamp,
    status: { ...((event.status ?? {}) as Record<string, unknown>) },
  };
  await putJSON(
    env.TS_TRACKS,
    trackEventsKey(imei),
    [...prior, snapshot].slice(-TRACK_EVENTS_MAX),
    { expirationTtl: TRACK_EVENTS_TTL_SECONDS },
  );
}

/** Read the bounded tracking-event history, oldest first. Empty when none. */
export async function readTrackEvents(env: Env, imei: string): Promise<TrackEventSnapshot[]> {
  return (await getJSON<TrackEventSnapshot[]>(env.TS_TRACKS, trackEventsKey(imei))) ?? [];
}

/** Read the device's last-known tracking interval, or null. */
export async function readTrackInterval(
  env: Env,
  imei: string,
): Promise<TrackIntervalRecord | null> {
  return getJSON<TrackIntervalRecord>(env.TS_TRACKS, trackIntervalKey(imei));
}

/**
 * Compact unit-suffix format for SMS hints: 14400 → "4h", 1800 → "30m", 30 → "30s".
 * Hours floor-rounded (14400/3600 = 4.0, 5400/3600 = 1.5 → "1h"); minutes likewise.
 * Designed for the (interval: Xh) refusal-SMS tag, where bytes matter more than precision.
 */
export function formatInterval(sec: number): string {
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h`;
  if (sec >= 60) return `${Math.floor(sec / 60)}m`;
  return `${Math.max(0, Math.floor(sec))}s`;
}

/** The "too brief" refusal text, with the interval hint (≤160 chars). */
function tooBriefReply(n: number, intervalRecord: TrackIntervalRecord | null): string {
  return withIntervalHint(
    `Track too brief — ${n} breadcrumb${n === 1 ? "" : "s"}. Try longer or move sooner after Start.`,
    intervalRecord,
  );
}

export interface TrackSessionRecord {
  sessionId: string;
  imei: string;
  startedAt: number;
  closedAt: number;
  closeReason: "stop";
  pingCount: number;
  distanceKm: number;
  elevationGainM: number;
  durationSeconds: number;
  journalUrl: string | null;
  /** Kept fixes as compact tuples (#361); replaces the raw KML. Dropped if the record is over 20 MiB. */
  points?: PingTuple[];
  /** Device events `[t, text]` from the feed (#361); empty for a Stop replayed from an old `track_kml`. */
  events?: [number, string][];
}

/** Largest serialised track record stored (KV allows 25 MiB per value). */
export const TRACK_RECORD_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Most raw bytes of MapShare feed the Stop Track handler will stream (#361).
 * 16 MiB is about 62 h of 30 s fixes. Measured on staging 2026-12-21 (#361): a 12.3 MiB feed
 * used 349 ms of Worker CPU and a 15.8 MiB feed 351 ms, both finished. Over it the reader stops and
 * the Stop is refused with a short reply (still HTTP 200); an error would make Garmin retry a
 * Stop that fails the same way each time.
 */
export const TRACK_STREAM_MAX_BYTES = 16 * 1024 * 1024;

/** Value of the `track_points` checkpoint (#361). */
interface TrackPointsValue {
  v: 1;
  tuples: PingTuple[];
  events: [number, string][];
  /** Real in-window fix count before thinning. */
  seen: number;
  kept: number;
  bytes: number;
}

function isTooLongKml(v: unknown): v is TooLongTrack {
  return typeof v === "object" && v !== null && (v as { tooLong?: unknown }).tooLong === true;
}

/** Persist a closed track session to TS_TRACKS KV. */
export async function storeTrackRecord(env: Env, record: TrackSessionRecord): Promise<void> {
  const key = `track:${record.imei}:${record.sessionId}`;
  let serialized = JSON.stringify(record);
  // Size backstop: 2,000 fixes are about 110 KiB, so this is not expected to trigger. A UTF-8
  // character is at most 3 bytes per UTF-16 unit, so skip the encoder when even that bound fits.
  if (
    serialized.length * 3 > TRACK_RECORD_MAX_BYTES &&
    new TextEncoder().encode(serialized).length > TRACK_RECORD_MAX_BYTES
  ) {
    log({
      event: "track_points_omitted",
      level: "warn",
      imei: record.imei,
      sessionId: record.sessionId,
    });
    serialized = JSON.stringify({ ...record, points: undefined, events: undefined });
  }
  await env.TS_TRACKS.put(key, serialized, { expirationTtl: TRACK_RECORD_TTL_SECONDS });
}

/**
 * Lifetime of the Stop Track in-flight lease (#259). Garmin gives up on a
 * request after about 71 s (inferred, not measured as a re-delivery). If that
 * cancels the Worker, `waitUntil` keeps the handler alive for at most 30 s
 * more, so a lease of 120 s outlives any request that can still be running.
 * KV accepts no TTL under 60 s.
 */
export const STOP_TRACK_LEASE_TTL_SECONDS = 120;

/** KV key (in `TS_IDEMPOTENCY`) of the Stop Track lease for one event. */
export function stopTrackLeaseKey(idemKey: string): string {
  return `track_lease:${idemKey}`;
}

/** The lease marker: when the request that holds it started the handler. */
export interface StopTrackLease {
  startedAt: number;
}

/**
 * Write the Stop Track lease before the handler runs (#259). The webhook
 * answers 503 to a re-delivery of the same event while the lease is live, so
 * Garmin retries it after the first request has finished or died.
 *
 * Best-effort, not a lock: KV is eventually consistent and has no
 * compare-and-set, so two requests can both miss the other's marker. The lease
 * narrows the overlap window; it does not close it. A Durable Object per IMEI
 * (#153) is the durable fix.
 */
export async function claimStopTrackLease(
  env: Env,
  idemKey: string,
  now: number = Date.now(),
): Promise<void> {
  const lease: StopTrackLease = { startedAt: now };
  await putJSON(env.TS_IDEMPOTENCY, stopTrackLeaseKey(idemKey), lease, {
    expirationTtl: STOP_TRACK_LEASE_TTL_SECONDS,
  });
}

/** The live Stop Track lease for this event, or undefined when there is none. */
export async function readStopTrackLease(
  env: Env,
  idemKey: string,
): Promise<StopTrackLease | undefined> {
  return (
    (await getJSON<StopTrackLease>(env.TS_IDEMPOTENCY, stopTrackLeaseKey(idemKey))) ?? undefined
  );
}

/**
 * Delete the Stop Track lease when the handler ends, whether it succeeded or
 * failed. Best-effort: if the delete fails, or a retry reads a stale copy, the
 * retry gets one more 503, and the TTL bounds that.
 */
export async function releaseStopTrackLease(env: Env, idemKey: string): Promise<void> {
  try {
    await env.TS_IDEMPOTENCY.delete(stopTrackLeaseKey(idemKey));
  } catch (err) {
    log({
      event: "stop_track_lease_release_failed",
      level: "warn",
      key: idemKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Stop Track (mc 12) entry point. Fetches the operator's MapShare KML for the
 * session window, derives metrics, generates an LLM narrative, commits a
 * journal post, persists a record, and replies to the device.
 *
 * Wrapped in withCheckpoint so Garmin webhook retries (or replays) of the
 * same Stop Track event short-circuit on the cached publish result.
 */
export async function handleStopTrack(
  event: GarminEvent,
  env: Env,
  idemKey: string,
  watch?: ProviderWatch,
): Promise<void> {
  // Outer `publish_track` checkpoint owns the all-or-nothing publish lifecycle
  // (publish + store + reply) per spec §6.1. It completes only after the
  // success reply, so each side effect inside it has its own inner checkpoint
  // that a re-delivery of the same event skips once done: `track_points` (#361, formerly `track_kml`, #219;
  // no second MapShare read), `track_narrative` (#172, no second LLM call),
  // `track_ledger` (no second spend entry) and `track_publish` (#219, no
  // second journal post). These replays come from Garmin re-delivering a slow
  // request, or from its retries after the webhook's one non-200: a 503 to a
  // re-delivery that finds this event's lease live (#259, see
  // claimStopTrackLease). The retry is the control. The lease TTL, plus KV
  // read caching, bounds the 503s to about 3 minutes, far from Garmin's 5-day
  // suspension. Every other path answers 200. Mirrors the per-op pattern in
  // commands/postimg.ts.
  await withCheckpoint(env, idemKey, "publish_track", async () => {
    const closedAt = event.timeStamp;
    // The session window is bounded by a recorded mc 10 (Start Track) only.
    // Lookback fallback was removed — it produced wrong narratives by pulling
    // unrelated breadcrumbs (e.g. a 100km drive earlier in the day) when a
    // Stop arrived without a preceding Start (operator pressed Stop twice,
    // device emitted Stop on its own, or Iridium delivered Stop before Start).
    // Resolved once and checkpointed (#342): a Start for the next outing can
    // land between a Stop's attempts (or while it runs), and a retry must close
    // the window it first resolved, not judge itself against the new session.
    // The window decides which session this Stop closes; everything below
    // (MapShare window, notes, stamp, clears) acts on that session only.
    const window = await readOrResolveStopWindow(env, event.imei, idemKey, closedAt);
    if (window.kind === "stale" && !window.retire) {
      // A Stop that predates the open session and has no earlier session to
      // close: say nothing and touch nothing. The new session stays open.
      return { skipped: "stale_stop" };
    }
    // Q6-A (#300): stamp the session stopped before anything can refuse or
    // fail, so a later `!note` is refused. A stamp failure must not block Stop.
    // The Stop closes the whole outing (#350): starts after `closedAt` (legs
    // that arrived out of order, or a Start that raced this Stop) are split off
    // into the next outing, and an equal-timestamp Start is excluded and so
    // stamped with the rest. LEGACY(#350): remove 24 h after deploy: a `previous`
    // window (an old record, or an old stored window) leaves the newer session
    // open and stamps it only when this Stop retires it.
    {
      // Written before any clear so a same-timestamp Start that arrives after
      // this Stop finished can still see it (recordSessionStart). Best-effort.
      try {
        await writeLastStop(
          env,
          event.imei,
          closedAt,
          window.kind === "current" || window.kind === "previous"
            ? window.startedAt
            : window.kind === "stale"
              ? window.currentStartedAt
              : closedAt,
        );
      } catch (err) {
        log({
          event: "track_last_stop_write_failed",
          level: "warn",
          imei: event.imei,
          idemKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    let afterSplit: TrackStartRecord | null = null;
    if (window.kind !== "none") {
      try {
        if (window.kind === "previous") {
          // LEGACY(#350): remove 24 h after deploy
          if (window.retireCurrent) {
            // Starts after this Stop (a leg that resumed over the retired start)
            // are the next outing: keep them instead of stamping them away.
            const cur = await readSessionStart(env, event.imei);
            const next =
              cur && cur.startedAt === window.currentStartedAt ? startsAfter(cur, closedAt) : null;
            if (next) delete next.previousStartedAt;
            if (next) {
              await putJSON(env.TS_TRACKS, trackStartKey(event.imei), next, {
                expirationTtl: openRecordTtl(next),
              });
              afterSplit = next;
            }
            const stamped =
              next !== null ||
              (await markSessionStopped(
                env,
                event.imei,
                { startedAt: window.currentStartedAt },
                closedAt,
              ));
            if (!stamped) {
              log({
                event: "track_session_changed_during_stop",
                level: "info",
                imei: event.imei,
                idemKey,
                closedStartedAt: window.currentStartedAt,
                phase: "stamp",
              });
            }
          }
        } else {
          afterSplit = await splitOrStampAfterStop(
            env,
            event.imei,
            window.kind === "current" ? window.startedAt : window.currentStartedAt,
            closedAt,
            idemKey,
          );
        }
      } catch (err) {
        log({
          event: "track_session_stop_stamp_failed",
          level: "warn",
          imei: event.imei,
          idemKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (window.kind === "stale") return { skipped: "stale_stop" };
    // Read the device's last-known tracking interval (#201). Surfaced in
    // refusal SMS branches as a paren-tag when known — when the device has
    // autonomously bumped to a long interval (e.g. 14400s = 4h after
    // stationary detection), this is the highest-signal diagnostic the
    // operator can get on a refusal without checking the device manually.
    const intervalRecord = await readTrackInterval(env, event.imei);
    if (window.kind === "none") {
      log({
        event: "track_stop_no_active_session",
        level: "warn",
        imei: event.imei,
        idemKey,
        closedAt,
      });
      await sendReply(
        event.imei,
        [
          withIntervalHint(
            "Track ended; no active session was recorded — nothing to publish.",
            intervalRecord,
          ),
        ],
        env,
        { key: idemKey },
      );
      return { skipped: "no_active_session" };
    }
    const startedAt = window.startedAt;
    log({
      event: "track_session_window",
      level: "info",
      imei: event.imei,
      startedAt,
      closedAt,
    });
    const sessionId = await sha256Hex(`${event.imei}:${closedAt}`);

    // The MapShare fetch is the single likeliest failure after a device swap:
    // MAPSHARE_KEY (page slug) and MAPSHARE_PASSWORD (access code) are bound to
    // the Garmin device/account, and a replacement unit can be issued a fresh
    // default page. Without this catch a 401 here throws past the publish guard
    // below, reaches safeOrchestrate, and the device gets nothing at all — the
    // exact silence this whole change exists to remove.
    //
    // Checkpointed (#219) so a replay reuses the same KML: the same pings, the
    // same metrics, and no second fetch that could fail or come back thinner
    // and send a refusal for a post that is already live.
    let tooLong: TooLongTrack | null = null;
    let pings: KmlPing[] = [];
    let seen = 0;
    let recordPoints: PingTuple[] | undefined;
    let recordEvents: [number, string][] | undefined;
    try {
      // An older Stop may hold a `track_kml` checkpoint (a KML string or a tooLong marker):
      // use it as it stands and never fetch. Otherwise one streamed fetch is checkpointed as
      // `track_points`, so a retry replays it with no second fetch.
      const old = await readCheckpoint<string | TooLongTrack>(env, idemKey, "track_kml");
      if (old.done) {
        if (isTooLongKml(old.value)) {
          tooLong = old.value;
        } else {
          pings = parsePings(old.value);
          seen = pings.length;
          recordPoints = pingsToTuples(pings);
          recordEvents = [];
        }
      } else {
        const cp = await withCheckpoint<TrackPointsValue | TooLongTrack>(
          env,
          idemKey,
          "track_points",
          async () => {
            const t0 = Date.now();
            const out = await streamMapShareTrack(env, startedAt, closedAt, TRACK_STREAM_MAX_BYTES);
            // Wall time of the stream, network read included (Workers advance
            // Date.now() only across I/O); not CPU time.
            const ms = Date.now() - t0;
            if ("tooLong" in out) return out;
            log({
              event: "track_points_collected",
              level: "info",
              idemKey,
              seen: out.seen,
              kept: out.kept,
              events: out.events.length,
              bytes: out.bytes,
              thinned: out.kept < out.seen,
              ms,
            });
            return {
              v: 1,
              tuples: pingsToTuples(out.pings),
              events: out.events,
              seen: out.seen,
              kept: out.kept,
              bytes: out.bytes,
            };
          },
        );
        if (isTooLongKml(cp)) {
          tooLong = cp;
        } else {
          pings = tuplesToPings(cp.tuples);
          seen = cp.seen;
          recordPoints = cp.tuples;
          recordEvents = cp.events;
        }
      }
    } catch (err) {
      log({
        event: "track_fetch_failed",
        level: "error",
        imei: event.imei,
        idemKey,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        await sendReply(
          event.imei,
          [trackErrorReply(FETCH_ERROR_PREFIX, err, intervalRecord)],
          env,
          { key: idemKey },
        );
      } catch (replyErr) {
        log({
          event: "track_fetch_error_reply_failed",
          level: "error",
          imei: event.imei,
          idemKey,
          error: replyErr instanceof Error ? replyErr.message : String(replyErr),
        });
      }
      throw err;
    }

    // A Stop already published (by older code, say) is honoured before the
    // newer refusals: replay the checkpointed post and send its success SMS.
    // A read failure counts as not published: the old refusal stands.
    let alreadyPublished = false;
    try {
      alreadyPublished = await isCheckpointDone(env, idemKey, "track_publish");
    } catch (err) {
      log({
        event: "track_publish_check_failed",
        level: "warn",
        imei: event.imei,
        idemKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (tooLong !== null && !alreadyPublished) {
      log({
        event: "track_too_long",
        level: "warn",
        imei: event.imei,
        idemKey,
        kmlBytes: tooLong.bytes,
        placemarks: tooLong.placemarks,
      });
      await sendReply(
        event.imei,
        [
          withIntervalHint(
            `Track too long to post (over ${tooLong.placemarks} points). Nothing posted.`,
            intervalRecord,
          ),
        ],
        env,
        { key: idemKey },
      );
      return { skipped: "too_long" };
    }

    if (pings.length === 0) {
      log({ event: "track_no_pings", level: "warn", imei: event.imei, idemKey });
      await sendReply(
        event.imei,
        [
          withIntervalHint(
            "Track ended; no breadcrumbs in MapShare for this window.",
            intervalRecord,
          ),
        ],
        env,
        { key: idemKey },
      );
      return { skipped: "no_pings" };
    }

    // Single-ping session: there is no segment to summarise. Distance is
    // mathematically zero (Haversine needs two points), duration collapses
    // (startedAt == closedAt from the one ping's timestamp), and `paceStats`
    // would return the single ping's velocity as the avg / p50 / p95 — all
    // technically true, but enough to drive an LLM toward a "session"
    // narrative built around a single moment. We refuse to publish.
    //
    // Root cause is upstream: Mini 3 Plus auto-extends the tracking interval
    // when it detects no motion (we've observed mc=11 events with
    // status.intervalChange=14400, i.e. 4-hour interval), so a short session
    // can leave MapShare with one ingested breadcrumb (or zero) by the time
    // mc 12 arrives.
    if (pings.length === 1) {
      log({
        event: "track_too_brief",
        level: "warn",
        imei: event.imei,
        idemKey,
        pingCount: 1,
      });
      await sendReply(event.imei, [tooBriefReply(1, intervalRecord)], env, { key: idemKey });
      return { skipped: "too_brief" };
    }

    // Metrics come from the kept fixes; the fix count shown is the real one (#361).
    const metrics = { ...computeMetrics(pings), pingCount: seen };
    // Tiny trip (#350): a Start and Stop under 2 minutes at one spot, such as a
    // car restart, is not an outing. Refused like the one-point case; the record
    // stays stamped so a second Stop can still use the notes (D15).
    if (!alreadyPublished && metrics.durationSeconds < 120 && metrics.distanceKm < STATIONARY_KM) {
      log({
        event: "track_too_brief",
        level: "warn",
        imei: event.imei,
        idemKey,
        pingCount: metrics.pingCount,
        elapsedSeconds: metrics.durationSeconds,
        distanceKm: metrics.distanceKm,
      });
      await sendReply(event.imei, [tooBriefReply(metrics.pingCount, intervalRecord)], env, {
        key: idemKey,
      });
      return { skipped: "too_brief" };
    }
    const sampling = samplingAssessment(pings, metrics, seen > pings.length);
    if (sampling.undersampled) {
      log({
        event: "track_undersampled",
        level: "warn",
        imei: event.imei,
        idemKey,
        pingCount: metrics.pingCount,
        speedRatio: Number.isFinite(sampling.speedRatio) ? sampling.speedRatio : null,
        maxGapSeconds: sampling.maxGapSeconds,
      });
    }
    const startPing = pings[0];
    const endPing = pings[pings.length - 1];
    const midPing = pings[Math.floor(pings.length / 2)];

    const [startSettled, endSettled, weatherSettled] = await Promise.allSettled([
      reverseGeocode(startPing.lat, startPing.lon, env),
      reverseGeocode(endPing.lat, endPing.lon, env),
      currentWeather(midPing.lat, midPing.lon, env),
    ]);

    const startPlace = startSettled.status === "fulfilled" ? startSettled.value : undefined;
    const endPlace = endSettled.status === "fulfilled" ? endSettled.value : undefined;
    const weather = weatherSettled.status === "fulfilled" ? weatherSettled.value : undefined;

    if (startSettled.status === "rejected") {
      log({
        event: "track_enrichment_failed",
        level: "warn",
        kind: "geocode_start",
        imei: event.imei,
        error: String(startSettled.reason),
      });
    }
    if (endSettled.status === "rejected") {
      log({
        event: "track_enrichment_failed",
        level: "warn",
        kind: "geocode_end",
        imei: event.imei,
        error: String(endSettled.reason),
      });
    }
    if (weatherSettled.status === "rejected") {
      log({
        event: "track_enrichment_failed",
        level: "warn",
        kind: "weather",
        imei: event.imei,
        error: String(weatherSettled.reason),
      });
    }

    // One guard for every stage from the narrative to the record store (#219):
    // any throw sends the device an error SMS, then rethrows so the outer
    // `publish_track` op stays incomplete and a re-delivery resumes. Each
    // stage with an external side effect has its own checkpoint, so the retry
    // skips what already happened: no second LLM call (#172), no second ledger
    // entry, no second journal post. Without the SMS, a bad MapShare code, an
    // expired GitHub token and a dead satellite link all looked identical from
    // the field — total silence. `safeOrchestrate` (app.ts) still logs +
    // markFailed on the rethrow.
    //
    // The success reply stays outside the guard. If it throws, the error SMS
    // would most likely fail the same way, and "failed" would be false: the
    // post is live. The bare rethrow leaves `publish_track` incomplete, so the
    // re-delivery sends the success SMS again.
    const outing = await readOutingBestEffort(env, event.imei, startedAt, closedAt, idemKey);
    let journalUrl: string | null = null;
    try {
      const narrative = await withCheckpoint(env, idemKey, "track_narrative", () =>
        generateTrackNarrative({
          metrics,
          sampling,
          startPlace: typeof startPlace === "string" ? startPlace : undefined,
          endPlace: typeof endPlace === "string" ? endPlace : undefined,
          weatherSummary: typeof weather === "string" ? weather : undefined,
          env,
          watch,
          notes: outing.notes,
          postTitles: outing.posts.map((p) => p.title),
        }),
      );

      await withCheckpoint(env, idemKey, "track_ledger", async () => {
        await recordTransaction({
          command: "track",
          usage: narrative.usage,
          env,
        });
        return null;
      });

      const post = await withCheckpoint(env, idemKey, "track_publish", () =>
        publishTrackPost({
          title: narrative.title,
          haiku: narrative.haiku,
          body: narrative.body,
          metrics,
          sampling,
          endLat: endPing.lat,
          endLon: endPing.lon,
          startPlace: typeof startPlace === "string" ? startPlace : undefined,
          endPlace: typeof endPlace === "string" ? endPlace : undefined,
          weather: typeof weather === "string" ? weather : undefined,
          env,
          posts: outing.posts,
        }),
      );
      journalUrl = post.url;

      await storeTrackRecord(env, {
        sessionId,
        imei: event.imei,
        startedAt: metrics.startedAt,
        closedAt: metrics.closedAt,
        closeReason: "stop",
        pingCount: metrics.pingCount,
        distanceKm: metrics.distanceKm,
        elevationGainM: metrics.elevation.gainM,
        durationSeconds: metrics.durationSeconds,
        journalUrl: post.url,
        points: recordPoints,
        events: recordEvents,
      });
    } catch (err) {
      // A store failure comes after the commit, so "publish failed" would be
      // false there; say the post is live and only the record is missing.
      const posted = journalUrl !== null;
      log({
        event: posted ? "track_store_failed" : "track_publish_failed",
        level: "error",
        imei: event.imei,
        idemKey,
        error: err instanceof Error ? err.message : String(err),
      });
      // Best-effort: if the reply itself fails (dead link, bad API key), we
      // must not let THAT rejection replace `err` below — the idempotency
      // record's `error` field (what a replay/operator reads) would then
      // show the IPC failure instead of the actual cause, which is worse than
      // the silent-void bug this guard exists to fix.
      try {
        await sendReply(
          event.imei,
          [
            trackErrorReply(
              posted ? STORE_ERROR_PREFIX : PUBLISH_ERROR_PREFIX,
              err,
              intervalRecord,
            ),
          ],
          env,
          { key: idemKey },
        );
      } catch (replyErr) {
        // `error`, not `warn`: this is the case where the device gets nothing.
        log({
          event: "track_publish_error_reply_failed",
          level: "error",
          imei: event.imei,
          idemKey,
          error: replyErr instanceof Error ? replyErr.message : String(replyErr),
        });
      }
      throw err;
    }

    await sendReply(
      event.imei,
      buildReply({
        body: formatTrackReply(metrics, sampling, intervalRecord),
        journalUrl,
        env,
      }),
      env,
      { key: idemKey },
    );
    // Clear only the outing this Stop closed (#342, #350). A Start for the next
    // outing may have landed while the handler ran; re-read before each
    // destructive step and leave a record with later starts alone. KV has no
    // compare-and-set and KV reads can be about 60 s stale, so the guards narrow
    // the races but do not close them; #153 is the durable fix.
    //
    // The record is deleted only when the rebase leaves no start after this Stop
    // and it does not start after `closedAt` (a later outing's stamped record is
    // kept for its own second Stop). An open record is rewritten only to persist
    // a rebase. The tombstone stays (24 h TTL): it hides a late same-timestamp or
    // older Start. The notes and post links inside the closed window are always
    // cleared.
    // Best-effort throughout (#342): the success reply is already sent, so a
    // throw here would leave `publish_track` incomplete and a re-delivery would
    // send the SMS again. The 24h TTLs and the next session's prune are the
    // backstop.
    try {
      if (window.kind === "previous") {
        // LEGACY(#350): remove 24 h after deploy
        await legacyPreviousCleanup(env, event.imei, idemKey, window, closedAt);
      } else {
        const rec = await readSessionStart(env, event.imei);
        const lastStop = await readLastStop(env, event.imei);
        const cutoff = Math.max(closedAt, lastStop?.closedAt ?? -Infinity);
        if (rec) {
          const r = rebaseStartRecord(rec, cutoff);
          if (r.kind === "closed") {
            if (rec.startedAt <= closedAt) await clearSessionStart(env, event.imei);
          } else {
            const rebased: TrackStartRecord = { startedAt: r.startedAt };
            if (r.legStarts.length > 0) rebased.legStarts = r.legStarts;
            // LEGACY(#350): remove 24 h after deploy
            // Drop the pointer to the outing this Stop just closed, so it cannot
            // post twice through this pointer (an old stored `current` window over an old-code record),
            // and drop it whenever the rebase promoted a later leg: that record is
            // the next outing, and the split never carries the pointer either.
            if (
              rec.previousStartedAt !== undefined &&
              rec.previousStartedAt !== window.startedAt &&
              rebased.startedAt === rec.startedAt
            )
              rebased.previousStartedAt = rec.previousStartedAt;
            if (!sameStartRecord(rec, rebased)) {
              await putJSON(env.TS_TRACKS, trackStartKey(event.imei), rebased, {
                expirationTtl: openRecordTtl(rebased),
              });
            }
          }
        }
        if (
          !(rec === null && afterSplit === null) &&
          !(rec && afterSplit && sameStartRecord(rec, afterSplit))
        ) {
          log({
            event: "track_session_changed_during_stop",
            level: "info",
            imei: event.imei,
            idemKey,
            closedStartedAt: window.startedAt,
            phase: "clear",
          });
        }
        try {
          await clearTrackNotesBetween(env, event.imei, window.startedAt, closedAt);
        } catch (err) {
          log({
            event: "track_notes_clear_failed",
            level: "warn",
            imei: event.imei,
            idemKey,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      log({
        event: "track_cleanup_failed",
        level: "warn",
        imei: event.imei,
        idemKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { sessionId, journalUrl };
  });
}

/**
 * LEGACY(#350): remove 24 h after deploy. Cleanup after a `previous` window
 * (an old record or an old stored window), as before #350. The tombstone is
 * deleted only here: the open outing starts after `closedAt`, so nothing needs
 * it, and the next append may prune the closed outing's entries.
 */
async function legacyPreviousCleanup(
  env: Env,
  imei: string,
  idemKey: string,
  window: Extract<StopWindow, { kind: "previous" }>,
  closedAt: number,
): Promise<void> {
  const rec = await readSessionStart(env, imei);
  if (!window.retireCurrent) {
    await dropPreviousStart(env, imei, window.currentStartedAt);
    const last = await readLastStop(env, imei);
    if (last && last.closedAt === closedAt) {
      await env.TS_TRACKS.delete(trackLastStopKey(imei));
    }
    return;
  }
  if (rec !== null && rec.startedAt === window.currentStartedAt) {
    await clearSessionStart(env, imei);
    try {
      await clearTrackNotesBetween(env, imei, window.startedAt, closedAt);
    } catch (err) {
      log({
        event: "track_notes_clear_failed",
        level: "warn",
        imei,
        idemKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    log({
      event: "track_session_changed_during_stop",
      level: "info",
      imei,
      idemKey,
      closedStartedAt: window.startedAt,
      phase: "clear",
    });
    if (rec && rec.previousStartedAt === window.currentStartedAt) {
      await dropPreviousStart(env, imei, rec.startedAt);
    }
  }
}

/**
 * The session's notes and post links (#300). A store failure yields an empty
 * outing: the post publishes without them rather than not at all.
 */
async function readOutingBestEffort(
  env: Env,
  imei: string,
  startedAt: number,
  closedAt: number,
  idemKey: string,
): Promise<TrackOuting> {
  try {
    const outing = selectSessionEntries(await readTrackNotes(env, imei), startedAt, closedAt);
    log({
      event: "track_outing",
      level: "info",
      imei,
      idemKey,
      noteCount: outing.notes.length,
      postCount: outing.posts.length,
    });
    return outing;
  } catch (err) {
    log({
      event: "track_notes_read_failed",
      level: "warn",
      imei,
      idemKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return { notes: [], posts: [] };
  }
}

/**
 * Append a `(interval: Xh)` paren-tag to a refusal SMS when the device's
 * last-known tracking interval is known. Returns the base text unchanged when
 * the interval has never been recorded (graceful degradation rather than
 * "(interval: unknown)" noise). Paren-tag stays under ~14 chars so all three
 * existing refusal messages remain comfortably under Garmin's 160-char limit.
 */
function withIntervalHint(base: string, interval: TrackIntervalRecord | null): string {
  if (!interval) return base;
  return `${base} (interval: ${formatInterval(interval.intervalSec)})`;
}

const PUBLISH_ERROR_PREFIX = "Track publish failed: ";
const STORE_ERROR_PREFIX = "Track posted, save failed: ";
const FETCH_ERROR_PREFIX = "Track failed, MapShare: ";

/**
 * Build the visible error SMS for a publish failure. Track replies keep the
 * 160-char paged contract (`SMS_MAX`; `sendReply` itself allows 1600 bytes
 * since #336), so the underlying error message is
 * truncated to whatever room is left after the fixed prefix and the optional
 * `(interval: Xh)` tag — computed exactly, not guessed, so this can never
 * push the interval-hint call over the limit.
 */
function trackErrorReply(
  prefix: string,
  err: unknown,
  interval: TrackIntervalRecord | null,
): string {
  const msg = err instanceof Error ? err.message : String(err);
  const hintLen = interval ? ` (interval: ${formatInterval(interval.intervalSec)})`.length : 0;
  const msgBudget = Math.max(0, SMS_MAX - prefix.length - hintLen);
  return withIntervalHint(`${prefix}${msg.slice(0, msgBudget)}`, interval);
}

function formatTrackReply(
  metrics: TrackMetrics,
  sampling: SamplingAssessment,
  interval: TrackIntervalRecord | null,
): string {
  // Under-sampled (#230): the distance is a floor, so say so and name the
  // interval the device was latched to, the operator's only lever.
  const mi = kmToMi(metrics.distanceKm).toFixed(1) + (sampling.undersampled ? "+" : "");
  const note = sampling.undersampled
    ? ` (sparse fixes${interval ? `, interval ${formatInterval(interval.intervalSec)}` : ""})`
    : "";
  const gainFt = Math.round(mToFt(metrics.elevation.gainM));
  const minutes = Math.round(metrics.durationSeconds / 60);
  const duration = minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60}m` : `${minutes}min`;
  return `Track posted: ${mi}mi${note}, ${gainFt}ft gain, ${duration}`;
}

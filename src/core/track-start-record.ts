/**
 * The `track_start:<imei>` value and the pure helpers over it (#350). An outing
 * is one `startedAt` plus any later leg starts (car restarts, resumed Starts).
 * Everything here is pure and defensive: the record comes from KV and may be
 * malformed.
 */

/** Most leg starts kept per outing; the oldest is dropped past this (loses only a split point). */
export const TRACK_LEG_STARTS_MAX = 24;

/** The `track_start:<imei>` value. `stoppedAt` is the Q6-A stamp set on Stop (#300). */
export interface TrackStartRecord {
  /** The outing's first start. */
  startedAt: number;
  /** Later starts of the same outing: ascending, unique, each > startedAt; omitted when empty. */
  legStarts?: number[];
  /** Q6-A stamp; stamped records never carry legStarts. */
  stoppedAt?: number;
  /**
   * The open session this Start replaced (#342). Read only, never newly written.
   * LEGACY(#350): remove 24 h after deploy
   */
  previousStartedAt?: number;
}

/** Result of rebasing a record past a cutoff. */
export type RebasedStart =
  | { kind: "open"; startedAt: number; legStarts: number[] }
  | { kind: "closed"; record: TrackStartRecord };

const finiteNumbers = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [];

const sortedUnique = (xs: number[]): number[] => [...new Set(xs)].sort((a, b) => a - b);

/** Sanitised leg starts of a record: finite, unique, ascending, each > startedAt. */
function cleanLegs(rec: TrackStartRecord): number[] {
  return sortedUnique(finiteNumbers(rec.legStarts).filter((x) => x > rec.startedAt));
}

/**
 * Every start of the outing, ascending and unique: `[startedAt, ...legStarts]`.
 * Drops non-finite values and legs not after `startedAt`.
 */
export function outingStarts(rec: TrackStartRecord): number[] {
  if (!Number.isFinite(rec.startedAt)) return [];
  return [rec.startedAt, ...cleanLegs(rec)];
}

/**
 * Insert a leg start, keeping the list ascending and unique. Past
 * `TRACK_LEG_STARTS_MAX` the oldest is dropped and returned as `dropped`.
 */
export function withLegStart(
  legStarts: number[] | undefined,
  ts: number,
): { legStarts: number[]; dropped?: number } {
  const legs = finiteNumbers(legStarts);
  // A non-finite start would break the sort; leave the list as it is.
  if (!Number.isFinite(ts)) return { legStarts: sortedUnique(legs) };
  const next = sortedUnique([...legs, ts]);
  if (next.length <= TRACK_LEG_STARTS_MAX) return { legStarts: next };
  const dropped = next[0];
  return { legStarts: next.slice(1), dropped };
}

/**
 * Rebase an outing past `cutoff` (the last Stop's `closedAt`): starts at or
 * before the cutoff belong to a closed outing. A stamped record is always
 * `closed`. Unstamped: nothing removed (or no cutoff) is `open` unchanged; some
 * remaining makes the first of them `startedAt`; none left is `closed` with the
 * raw record. `previousStartedAt` is never touched; callers carry it.
 */
export function rebaseStartRecord(rec: TrackStartRecord, cutoff: number | undefined): RebasedStart {
  if (rec.stoppedAt !== undefined) return { kind: "closed", record: rec };
  const all = outingStarts(rec);
  const remain = cutoff === undefined ? all : all.filter((x) => x > cutoff);
  if (remain.length === 0) return { kind: "closed", record: rec };
  return { kind: "open", startedAt: remain[0], legStarts: remain.slice(1) };
}

/**
 * The record holding only the starts strictly after `cutoff`, or null when none.
 * Keeps `previousStartedAt`; never carries a stamp. Idempotent on an already
 * split record.
 */
export function startsAfter(rec: TrackStartRecord, cutoff: number): TrackStartRecord | null {
  const remain = outingStarts(rec).filter((x) => x > cutoff);
  if (remain.length === 0) return null;
  const next: TrackStartRecord = { startedAt: remain[0] };
  if (remain.length > 1) next.legStarts = remain.slice(1);
  if (rec.previousStartedAt !== undefined) next.previousStartedAt = rec.previousStartedAt;
  return next;
}

/** Compare two records after normalising (`[]` and an absent `legStarts` are equal). */
export function sameStartRecord(a: TrackStartRecord, b: TrackStartRecord): boolean {
  const la = cleanLegs(a);
  const lb = cleanLegs(b);
  return (
    a.startedAt === b.startedAt &&
    a.stoppedAt === b.stoppedAt &&
    a.previousStartedAt === b.previousStartedAt &&
    la.length === lb.length &&
    la.every((x, i) => x === lb[i])
  );
}

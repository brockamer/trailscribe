import type { CallRecord } from "./types.js";
import { accountingOwed } from "./accounting.js";
const DAY = 86400000;
/** Backoff before retrying an audio object whose delete failed. */
export const AUDIO_DELETE_BACKOFF_MS = 600000;
/** Cap on the wait before re-trying a past-due duty (#373). */
export const RETRY_MAX_MS = 600000;
/**
 * When a duty due at `at` should next run (#373). A future duty runs on time.
 * A past-due one ran and failed, so it retries after as long as it has been
 * overdue, capped: about 1 s, 2 s, 4 s ... 10 min. Derived, not stored, so the
 * backoff needs no storage write and survives a fault that blocks writes. The
 * first attempt is never delayed, so the 24 h erasure still runs on time.
 * "Past due means it already ran" holds because alarm() runs every terminal
 * record's duties, and normally every record past its deadline, before it calls
 * nextWake. (A deadline that passes mid-pass, or a callback-set past deadline
 * such as statusObservedAt + 30000, can reach due() harmlessly.)
 */
function due(at: number, now: number): number {
  return at > now ? at : now + Math.min(now - at, RETRY_MAX_MS);
}
/** The earliest alarm time, in epoch ms, at which this record has work to do. Pure. */
export function nextWake(r: CallRecord, now: number): number {
  // A claimed record past its deadline should already have been finished by
  // alarm(); it is still here because finish() kept rejecting (#388), so back off
  // the same way. A future deadline (a live call's monitor) still wakes on time.
  // An unclaimed record only stays past its deadline when run() keeps failing to
  // claim: every healthy transition to unclaimed has deadline >= now and arms its
  // own alarm at now + 1 s, and a successful run() re-claims and refreshes the
  // deadline. A leftover FUTURE deadline (admit sets now + 30 s) stays at 1 s.
  if (r.stage !== "terminal")
    return r.claimed || r.deadline <= now ? due(r.deadline, now) : now + 1000;
  const finishedAt = r.terminalAt ?? r.receivedAt;
  const wakes: number[] = [];
  // The 7 d delete waits for the audio to be gone, so it is only a duty then.
  if (!r.audioKey) wakes.push(due(r.receivedAt + 7 * DAY, now));
  if (!r.reported && r.imei) wakes.push(due(finishedAt, now));
  // A closing account() that failed leaves the record owing accounting (#377).
  // nextWake must be given the record as it stands after that pass.
  if (accountingOwed(r)) wakes.push(due(finishedAt, now));
  if (r.audioKey) wakes.push(now + AUDIO_DELETE_BACKOFF_MS);
  if (r.imei !== "") wakes.push(due(r.receivedAt + DAY, now));
  if (r.sid && !r.costs.telephony && now < r.receivedAt + DAY && (r.priceChecks ?? 0) < 8)
    wakes.push(due(r.priceCheckAt ?? finishedAt, now));
  return Math.min(...wakes);
}

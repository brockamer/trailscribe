import type { CallRecord } from "./types.js";
const DAY = 86400000;
/** Backoff before retrying an audio object whose delete failed. */
export const AUDIO_DELETE_BACKOFF_MS = 600000;
/** Cap on the wait before re-trying an unsent result (#373). */
export const REPORT_RETRY_MAX_MS = 600000;
/** The earliest alarm time, in epoch ms, at which this record has work to do. Pure. */
export function nextWake(r: CallRecord, now: number): number {
  if (r.stage !== "terminal") return r.claimed ? r.deadline : now + 1000;
  const wakes: number[] = [];
  // The 7 d delete waits for the audio to be gone, so it is only a duty then.
  if (!r.audioKey) wakes.push(r.receivedAt + 7 * DAY);
  // An unsent result retries after as long as it has been overdue, capped (#373):
  // about 1 s, 2 s, 4 s ... 10 min. Derived from terminalAt, so the backoff needs
  // no storage write and survives a fault that blocks writes.
  if (!r.reported && r.imei) {
    const overdue = Math.max(0, now - (r.terminalAt ?? r.receivedAt));
    wakes.push(now + Math.min(overdue, REPORT_RETRY_MAX_MS));
  }
  if (r.audioKey) wakes.push(now + AUDIO_DELETE_BACKOFF_MS);
  if (r.imei !== "") wakes.push(r.receivedAt + DAY);
  if (r.sid && !r.costs.telephony && now < r.receivedAt + DAY && (r.priceChecks ?? 0) < 8)
    wakes.push(Math.max(r.priceCheckAt ?? 0, now));
  return Math.min(...wakes);
}

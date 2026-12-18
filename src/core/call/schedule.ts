import type { CallRecord } from "./types.js";
const DAY = 86400000;
/** Backoff before retrying an audio object whose delete failed. */
export const AUDIO_DELETE_BACKOFF_MS = 600000;
/** The earliest alarm time, in epoch ms, at which this record has work to do. Pure. */
export function nextWake(r: CallRecord, now: number): number {
  if (r.stage !== "terminal") return r.claimed ? r.deadline : now + 1000;
  const wakes: number[] = [];
  // The 7 d delete waits for the audio to be gone, so it is only a duty then.
  if (!r.audioKey) wakes.push(r.receivedAt + 7 * DAY);
  if (!r.reported && r.imei) wakes.push(now);
  if (r.audioKey) wakes.push(now + AUDIO_DELETE_BACKOFF_MS);
  if (r.imei !== "") wakes.push(r.receivedAt + DAY);
  if (r.sid && !r.costs.telephony && now < r.receivedAt + DAY && (r.priceChecks ?? 0) < 8)
    wakes.push(Math.max(r.priceCheckAt ?? 0, now));
  return Math.min(...wakes);
}

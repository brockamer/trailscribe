import type { CallRecord } from "./types.js";

/**
 * How long to wait after a dial before the first status check: ring Timeout 60 s plus
 * TimeLimit 250 s plus 60 s margin.
 */
export const MONITOR_AFTER_DIAL_MS = 370000;

export type CreateResult = { sid: string } | { rejected: number } | { ambiguous: true };
export type CreateDecision =
  | { action: "bound" }
  | { action: "ambiguous" }
  | { action: "reject"; status: number }
  | { action: "none" };

/**
 * Decide what a Twilio create result means for the record. Mutates `current` only for
 * "bound" and "ambiguous"; a definite rejection with no signed-callback SID changes nothing
 * and tells the caller to finish. The caller does the storage write and the finish.
 */
export function applyCreateResult(
  current: CallRecord,
  result: CreateResult,
  now: number,
): CreateDecision {
  if (current.stage === "terminal") return { action: "none" };
  if ("sid" in result) {
    if (current.sid && current.sid !== result.sid) return { action: "none" };
    current.sid = result.sid;
    current.stage = "active";
    current.step = "monitor";
    current.deadline = now + MONITOR_AFTER_DIAL_MS;
    current.claimed = true;
    return { action: "bound" };
  }
  if ("rejected" in result && !current.sid) return { action: "reject", status: result.rejected };
  current.step = "monitor";
  current.deadline = now + MONITOR_AFTER_DIAL_MS;
  return { action: "ambiguous" };
}

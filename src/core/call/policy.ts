import type { CallConfig } from "./config.js";
import type { DestinationQuote } from "./types.js";
/** Admission rules for a previously unseen event. Check replay before calling. */
export function admissionRefusal(
  eventAt: number,
  now: number,
  active: boolean,
): string | undefined {
  if (!Number.isFinite(eventAt) || now - eventAt > 86400000 || eventAt - now > 300000)
    return "Call refused: message timestamp is outside the allowed window.";
  if (active) return "Another call is pending. Try again after its result.";
  return undefined;
}
/** Upper-bound estimated usage in integer microdollars; subscription credits are not free. */
export function estimateCallMicroUsd(
  inputTokens: number,
  c: CallConfig,
  q: DestinationQuote,
): number {
  if (Date.now() - c.rates.verifiedAt > 30 * 86400000 || c.rates.verifiedAt > Date.now() + 300000)
    throw new Error("Call rates need verification");
  const r = c.rates;
  const usd =
    (inputTokens * r.llmInputPer1k) / 1000 +
    (3000 * r.llmOutputPer1k) / 1000 +
    2400 * r.ttsCreditsPerChar * r.ttsUsdPerCredit +
    5 * q.perMinuteUsd +
    q.detectionUsd +
    r.storageAllowanceUsd;
  if (!Number.isFinite(usd) || usd < 0) throw new Error("Call price unavailable");
  return Math.ceil(usd * 1e6);
}

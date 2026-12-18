import type { Env } from "../../env.js";
import type { CallRecord, CallTotals } from "./types.js";
import { monthlyTotals } from "../ledger.js";
import { readCallTotals } from "./client.js";
/** Empty call-only aggregate. */
export function blankCallTotals(): CallTotals {
  return { requests: 0, estimateUsd: 0, actualUsd: 0, pending: 0, credits: 0, tokens: 0 };
}
/** Conservative economic usage, with cash charges and pending reservations kept distinct. */
export function usageTotals(r: CallRecord): CallTotals {
  const costs = Object.values(r.costs);
  const uncertain =
    r.stage !== "terminal" ||
    ["unknown", "preparation_uncertain"].includes(r.outcome ?? "") ||
    (r.outcome === "not_placed" &&
      (r.failedStep === "script" || r.failedStep === "audio") &&
      !r.costs[r.failedStep] &&
      !r.stepNotStarted);
  const hasCall = !!(r.sid || r.hadCallSid);
  const measured = costs.reduce((s, x) => s + (x.actualUsd ?? x.estimateUsd), 0);
  const telephone =
    r.quote && hasCall
      ? r.quote.detectionUsd + (!r.costs.telephony ? 5 * r.quote.perMinuteUsd : 0)
      : 0;
  return {
    requests: 1,
    estimateUsd: uncertain
      ? Math.max(r.reservation / 1e6, measured + telephone)
      : measured + telephone,
    actualUsd: costs.reduce((s, x) => s + (x.actualUsd ?? 0), 0),
    pending: (uncertain && r.reservation > 0) || !!(hasCall && !r.costs.telephony) ? 1 : 0,
    credits: costs.reduce((s, x) => s + (x.credits ?? 0), 0),
    tokens: r.costs.script
      ? (r.costs.script.promptTokens ?? 0) + (r.costs.script.completionTokens ?? 0)
      : r.stepNotStarted && r.failedStep === "script" && r.outcome === "not_placed"
        ? 0
        : (r.tokenReservation ?? 0),
  };
}
/** Compose existing text totals and call usage without writing either back to KV. */
export async function combinedMonthlyTotals(env: Env) {
  const ledger = await monthlyTotals(env);
  const calls = await readCallTotals(ledger.period, env);
  return { ledger, calls, usd: ledger.usd_cost + calls.estimateUsd, estimated: calls.requests > 0 };
}

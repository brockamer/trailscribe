import type { Env } from "../../env.js";
import type { CallRequest, CallTotals } from "./types.js";
import { CallAdmissionRejected } from "./errors.js";
import { blankCallTotals as blank } from "./accounting.js";
/** Forward an authenticated event to the deployment's coordinator. */
export async function admitCall(request: CallRequest, env: Env): Promise<void> {
  if (!env.TS_CALLS) throw new Error("Calls unavailable");
  const response = await env.TS_CALLS.get(env.TS_CALLS.idFromName("calls-v1")).fetch(
    "https://internal/admit",
    { method: "POST", body: JSON.stringify(request) },
  );
  // Only a 400 is definite; every other failure may have admitted the call.
  if (response.status === 400) throw new CallAdmissionRejected();
  if (!response.ok) throw new Error("Call admission failed");
}
/** Read call-only accounting without writing into the existing KV ledger. */
export async function readCallTotals(period: string, env: Env): Promise<CallTotals> {
  if (!env.TS_CALLS) return blank();
  const r = await env.TS_CALLS.get(env.TS_CALLS.idFromName("calls-v1")).fetch(
    "https://internal/totals?period=" + encodeURIComponent(period),
  );
  if (!r.ok) throw new Error("Call totals unavailable");
  return r.json();
}

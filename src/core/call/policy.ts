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

/** Pinned refusal for any destination that is not an ordinary US geographic/mobile or toll-free number. */
export const DESTINATION_REFUSAL = "Call refused: only US landline, mobile and toll-free numbers.";
const TOLL_FREE = new Set(["800", "833", "844", "855", "866", "877", "888"]);
/**
 * 5XX non-geographic codes (personal communications and other non-geographic services). Source:
 * NANPA "5XX-NXX Codes" page, https://nanpa.com/numbering/5xx-nxx-codes, read 2026-12-17: 500;
 * 522, 533, 544, 566, 577, 588 (INC designated); 521, 523-529, 532, 538, 542, 543, 545, 547, 549,
 * 552-554, 556, 569, 578, 589 (set aside 2012); 535, 546, 550, 558 (set aside 2013). Geographic
 * 5XX codes such as 530, 531, 505, 512 are deliberately absent. Re-check on a NANPA change.
 */
const NON_GEO_5XX = new Set(
  (
    "500 521 522 523 524 525 526 527 528 529 532 533 535 538 542 543 544 545 546 547 549 550 552 " +
    "553 554 556 558 566 569 577 578 588 589"
  ).split(" "),
);
/**
 * Pure destination class check for a validated +1NXXNXXXXXX number. Returns the refusal text for
 * anything that is not a geographic/mobile or listed toll-free destination.
 */
export function destinationRefusal(e164: string): string | undefined {
  const m = /^\+1([2-9]\d{2})([2-9]\d{2})\d{4}$/.exec(e164);
  if (!m) return DESTINATION_REFUSAL;
  const npa = m[1]!;
  if (TOLL_FREE.has(npa)) return m[2] === "976" ? DESTINATION_REFUSAL : undefined;
  const [, b, c] = npa;
  const denied =
    m[2] === "976" ||
    NON_GEO_5XX.has(npa) ||
    (b === "1" && c === "1") || // N11 service codes
    (b === "0" && c === "0") || // N00 (500, 600, 700, 900; 800 is allowed above)
    b === "9" || // N9X expansion codes
    npa.startsWith("37") || // 37X reserved
    npa.startsWith("96") || // 96X reserved
    // Only the listed 8XX codes are toll-free; 822 and 880-889 (reserved toll-free) are not assumed
    // callable. Other 8XX codes (808, 830, 843...) are geographic and stay allowed.
    npa === "822" ||
    (npa.startsWith("88") && npa !== "888") ||
    ["456", "700", "710", "950", "958", "959", "976"].includes(npa);
  return denied ? DESTINATION_REFUSAL : undefined;
}

/**
 * Compares two secrets without an early exit: both are hashed with SHA-256 and
 * all 32 digest bytes are XOR-folded. The compare loop runs over fixed-length
 * digests, so its timing does not depend on input length or on where the inputs
 * differ (hashing time may still vary with input length).
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const xa = new Uint8Array(x);
  const ya = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < xa.length; i++) diff |= xa[i]! ^ ya[i]!;
  return diff === 0;
}

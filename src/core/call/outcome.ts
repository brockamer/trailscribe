import type { CallOutcome, CallRecord } from "./types.js";
import { AUDIO_TOO_LONG, CallNotPlaced, CallRefused, CallScriptError } from "./errors.js";

/** Conservative user-visible outcomes; no claim that a person heard the message. */
export function formatCallOutcome(r: CallRecord): string {
  const messages: Record<CallOutcome, string> = {
    refused: r.reason ?? "Call refused.",
    not_placed: r.reason ?? "No call placed: preparation failed. No automatic retry.",
    preparation_uncertain: "No call placed: preparation timed out. No automatic retry.",
    busy: "Call busy. No retry.",
    no_answer: "No answer. No retry.",
    failed: "Call failed. No retry.",
    sequence_finished: "Call answered; playback sequence finished.",
    voicemail_sequence_finished: "Voicemail detected; playback sequence finished.",
    playback_unconfirmed: "Call ended; full playback unconfirmed.",
    unknown: "Call outcome unknown. It may have connected. No automatic retry.",
  };
  return messages[r.outcome ?? "unknown"];
}

const TIMEOUT_REPLY = "No call placed: a provider timed out. Resend if still needed.";

/** True when e or anything in its cause chain is a TimeoutError or AbortError. Reads only `name`. */
export function isTimeout(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur !== null && typeof cur === "object"; i++) {
    const n = (cur as { name?: unknown }).name;
    if (n === "TimeoutError" || n === "AbortError") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

const TOO_LONG_REPLY = "No call placed: message too long to speak. Shorten the note and resend.";

/** Map an error thrown in a call step to an outcome; only a dial-or-later failure may have connected. */
export function classifyStepError(
  e: unknown,
  step: CallRecord["step"],
): { outcome: CallOutcome; reason?: string } {
  if (e instanceof CallRefused) return { outcome: "refused", reason: e.reply };
  if (e instanceof CallNotPlaced) return { outcome: "not_placed", reason: e.reply };
  // Both length errors arise only before a create; still honour the step guard, so a stray
  // match at dial, monitor or done stays unknown rather than claiming nothing was placed.
  const lateStep = step === "dial" || step === "monitor" || step === "done";
  if (
    !lateStep &&
    ((e instanceof CallScriptError && e.kind === "too_long") ||
      (e instanceof Error && e.message === AUDIO_TOO_LONG))
  )
    return { outcome: "not_placed", reason: TOO_LONG_REPLY };
  if (lateStep) return { outcome: "unknown" };
  if (isTimeout(e)) return { outcome: "not_placed", reason: TIMEOUT_REPLY };
  return { outcome: "not_placed" };
}

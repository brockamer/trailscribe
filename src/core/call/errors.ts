import type { ChatCompletionResponse } from "../../adapters/ai/openrouter.js";

/**
 * A failure before any dial was attempted; `reply` is the user-visible reason.
 * Throw it only when no Twilio create request can have been sent: classifyStepError maps it
 * to outcome `not_placed` whatever the step.
 */
export class CallNotPlaced extends Error {
  constructor(readonly reply: string) {
    super(reply);
    this.name = "CallNotPlaced";
  }
}
/** The request was refused by policy; `reply` is the user-visible reason. */
export class CallRefused extends Error {
  constructor(readonly reply: string) {
    super(reply);
    this.name = "CallRefused";
  }
}

/** The coordinator answered HTTP 400 to admission: definitely nothing was admitted. */
export class CallAdmissionRejected extends Error {
  constructor() {
    super("Call admission rejected");
    this.name = "CallAdmissionRejected";
  }
}

/**
 * Script preparation failed. `too_long` means the spoken text cannot fit the caps (length cut-off
 * or over 2,400 characters); `invalid` is anything else. `usage` is set whenever chatCompletion
 * returned, so the spend can be accounted for. The original error, if any, is in `cause`.
 * `cause` can hold LLM output (a JSON parse error message includes a fragment of it), so never
 * log `cause` or its message; reading `cause.name` is fine.
 */
export class CallScriptError extends Error {
  constructor(
    readonly kind: "too_long" | "invalid",
    readonly usage?: ChatCompletionResponse["usage"],
    options?: { cause?: unknown },
  ) {
    super("Call script preparation failed", options);
    this.name = "CallScriptError";
  }
}

/** Exact message for a speech-length cap hit; classifyStepError maps it to the shorten reply. */
export const AUDIO_TOO_LONG = "ElevenLabs audio too long";

export interface CallRequest {
  key: string;
  imei: string;
  eventAt: number;
  receivedAt: number;
  number: string;
  note: string;
}
export type CallStage =
  | "admitted"
  | "preparing_script"
  | "preparing_audio"
  | "audio_ready"
  | "dial_submitted"
  | "active"
  | "terminal";
export type CallOutcome =
  | "refused"
  | "not_placed"
  | "preparation_uncertain"
  | "busy"
  | "no_answer"
  | "failed"
  | "sequence_finished"
  | "voicemail_sequence_finished"
  | "playback_unconfirmed"
  | "unknown";
export interface UsageCost {
  estimateUsd: number;
  actualUsd?: number;
  credits?: number;
  promptTokens?: number;
  completionTokens?: number;
  source: "estimate" | "actual" | "pending";
}
export interface CallTotals {
  requests: number;
  estimateUsd: number;
  actualUsd: number;
  pending: number;
  credits: number;
  tokens: number;
}
export interface CallRates {
  llmInputPer1k: number;
  llmOutputPer1k: number;
  ttsUsdPerCredit: number;
  ttsCreditsPerChar: number;
  storageAllowanceUsd: number;
  verifiedAt: number;
}
export interface DestinationQuote {
  e164: string;
  country: "US";
  perMinuteUsd: number;
  detectionUsd: number;
  verifiedAt: number;
}

export interface CallRecord extends CallRequest {
  stage: CallStage;
  step: "preflight" | "script" | "audio" | "dial" | "monitor" | "done";
  claimed: boolean;
  generation: number;
  deadline: number;
  day: string;
  reservation: number;
  /** Microdollars currently held in reserved:<day> for this call. */
  held?: number;
  tokenReservation?: number;
  priceCheckAt?: number;
  priceChecks?: number;
  outcome?: CallOutcome;
  failedStep?: "preflight" | "script" | "audio" | "dial";
  mediaServed?: boolean;
  /** The failed step was refused before any paid request was sent. */
  stepNotStarted?: boolean;
  reason?: string;
  quote?: DestinationQuote;
  script?: string;
  sid?: string;
  hadCallSid?: boolean;
  terminalStatus?: string;
  statusObservedAt?: number;
  token?: string;
  tokenHash?: string;
  mediaToken?: string;
  audioKey?: string;
  audioSeconds?: number;
  detection?: string;
  sequenceFinished?: boolean;
  twimlClaimed?: boolean;
  terminalAt?: number;
  costs: Record<string, UsageCost>;
  replyClaims?: boolean[];
  replySent?: boolean[];
  reported?: boolean;
  monitorAttempt?: number;
  accounted?: CallTotals;
}

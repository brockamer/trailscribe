/**
 * Core domain types for TrailScribe.
 *
 * α-MVP command set per PRD §2: `!post`, `!mail`, `!todo`, `!ping`, `!help`, `!cost`.
 * Phase 2 adds: `!where`, `!weather`, `!drop`, `!brief`, `!ai`, `!camp`, `!share`,
 * `!blast`, `!postimg` (see plans/phase-2-extended-commands.md P2-02 + P2-18).
 */

export type ParsedCommand =
  | { type: "call"; number: string; note: string }
  | { type: "ping" }
  | { type: "help" }
  | { type: "cost" }
  | { type: "post"; note?: string }
  | { type: "mail"; to: string; subj?: string; body?: string }
  | { type: "todo"; task: string }
  | { type: "where" }
  | { type: "weather" }
  | { type: "drop"; note: string }
  | { type: "note"; text: string }
  | { type: "brief"; windowDays?: number }
  | { type: "ai"; question: string }
  | { type: "camp"; query: string }
  | { type: "share"; to: string; note: string }
  | { type: "blast"; note: string }
  | { type: "postimg"; caption?: string };

/** Commands whose reply-budget accounting draws from the AI ledger. */
export const AI_COMMANDS: ReadonlySet<ParsedCommand["type"]> = new Set([
  "post",
  "brief",
  "ai",
  "camp",
  "postimg",
]);

/**
 * Canonical Garmin IPC Outbound event (schema V2, plus the optional V3/V4
 * fields). The routing logic consumes only the V2 subset; the V3/V4 fields
 * feed diagnostics and the idempotency key.
 * See the Garmin IPC Outbound guide v2.0.12 (link in AGENTS.md) for the authoritative contract.
 */
export interface GarminEvent {
  /**
   * One IMEI, or since Outbound v2.0.9 a comma-separated list of every IMEI on
   * the account when the message was sent via Internet from a multi-device
   * account. `handleEvent` in `src/app.ts` reduces it to one sender (#282).
   */
  imei: string;
  messageCode: number;
  freeText?: string;
  timeStamp: number;
  addresses?: Array<{ address: string }>;
  point?: {
    latitude: number;
    longitude: number;
    altitude?: number;
    gpsFix?: number;
    course?: number;
    speed?: number;
  };
  status?: {
    autonomous?: number;
    lowBattery?: number;
    intervalChange?: number;
    resetDetected?: number;
  };
  payload?: string;
  /** V3: "Satellite" or "Internet". */
  transportMode?: string;
  /** V4: Base64 file content. Never logged or hashed. */
  mediaBytes?: string;
  /** V4: GUID of the media file; replaces the text in the idempotency key. */
  mediaId?: string;
  /** V4: MIME type, `image/avif` or `audio/ogg`. */
  mediaType?: string;
  /** V4: speech-to-text of an `audio/ogg` file, when Garmin provides one. Never logged. */
  transcription?: string;
}

export interface GarminEnvelope {
  Version: string;
  Events: GarminEvent[];
}

/**
 * The orchestrator's reply shape. `body` must be ≤320 chars total
 * (two SMS; paged into 160-char chunks at the IPC Inbound boundary). With
 * `journalUrl` or `links` set, the links take a page of their own and `body`
 * gets ≤155. With `long` set, the reply is one message of ≤1600 UTF-8 bytes
 * instead (PRD §8 D16).
 */
export interface CommandResult {
  body: string;
  /** Journal post URL; `buildReply` keeps it whole and adds the live hint (#249). */
  journalUrl?: string;
  /** Other links, e.g. `!where` map links; `buildReply` keeps each whole (#261). */
  links?: string[];
  /**
   * Send as one message of up to 1600 UTF-8 bytes, no paging (PRD §8 D16).
   * Only `!ai`, `!brief`, `!camp` and `!help` set it.
   */
  long?: true;
}

/** Returned by a command that finishes later, from a provider callback (#268). */
export interface DeferredResult {
  deferred: true;
}

/** What `orchestrate` returns: a reply to send now, or a deferral. */
export type OrchestrateResult = CommandResult | DeferredResult;

/** A provider whose prepaid credit TrailScribe watches (#272). */
export type CreditProvider = "openrouter" | "replicate";

/** Call-time observer an adapter notifies (#272). Implemented in core/credit-alerts.ts. */
export interface ProviderWatch {
  /** The adapter is about to throw `err` from a call to `provider`; the watch classifies it. */
  creditError(provider: CreditProvider, err: unknown): void;
  /** A call to `provider` succeeded. */
  success(provider: CreditProvider): void;
}

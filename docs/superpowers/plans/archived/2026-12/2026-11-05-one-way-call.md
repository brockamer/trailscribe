---
**Shipped in #152, #152 on 2026-12-16. Final decisions captured in issue body.**
---

# One-way Call Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver one expanded, disclosed voice message to a US phone or voicemail from an inReach command, with durable duplicate prevention and bounded spend.

**Architecture:** A deployment-scoped Durable Object owns call admission, stage claims, deadlines, recovery and accounting. The existing OpenRouter adapter expands the note; ElevenLabs produces audio stored privately in R2; Twilio performs one dial attempt and reports through authenticated callbacks. Existing commands retain their current storage and behavior.

**Tech Stack:** Strict TypeScript, Hono, zod, Cloudflare Workers/Durable Objects/R2, native fetch/Web Crypto, Vitest and the installed Workers test pool. No new runtime packages.

**Spec:** [Approved design](../../../specs/archived/2026-12/2026-11-05-one-way-call-design.md); PRD §8 D13.

## Issue: #152

https://github.com/brockamer/trailscribe/issues/152

Status: native offline implementation complete. Tasks 1–8 and the offline portion of Task 9 are verified: 831 unit tests, 18 SQLite-backed Workers storage tests, typecheck, lint, formatting and a staging dry-run build pass. Independent review findings are fixed. The disabled build is deployed to staging with the private R2 audio bucket, SQLite call coordinator, API-key authentication and private style secret. Provider account validation, live acceptance and production activation remain pending. Keep calls disabled until the account checks and authorized live validation in Task 9 pass.

## Global Constraints

- Audio ≤180 seconds including disclosure; script ≤2,400 characters; short notes stay short.
- Reply ≤320 characters total, paged at 160, including optional suffix.
- US destinations only; no recipient allowlist, conversation, recording or transcription.
- $0.50 target, $1 attempt ceiling and $5 daily reserved ceiling in UTC; account for included credits as estimated economic usage.
- One outstanding attempt; never automatically repeat a claimed paid request with an uncertain outcome.
- Preparation deadlines: 90 seconds LLM, 180 seconds synthesis. Ring timeout 30 seconds, machine detection 59 seconds, connected call limit 250 seconds.
- Minimal replay records seven days; reject unseen events older than 24 hours; delete sensitive request data within 24 hours; audio cleanup within one day.
- Guide source is local/private; runtime secret and LLM transfer approved. Do not commit populated guides, samples, billing records or actual destination numbers.
- New infrastructure justified by D13; existing token budget still applies. No paid probes, purchases, calls, deployment or activation without specific authorization.

## Review Focus

1. An authenticated malformed `!call` must not leak its note or number through existing usage/error logs (Task 6).
2. A late paid-stage response after a deadline must not dial or occupy the sole active slot (Task 4).
3. Unknown or out-of-order callbacks must not bind a second SID or regress terminal state (Task 5).
4. Midnight and an exhausted shared ElevenLabs account must not release uncertain reservations or enable accidental overages (Tasks 2 and 4).
5. A successful call status with an audio-fetch failure must not produce “message played” (Tasks 5 and 9).

## File map and shared contracts

Create focused modules:

| File                                       | Responsibility                                             |
| ------------------------------------------ | ---------------------------------------------------------- |
| `src/core/call/types.ts`                   | Request, record, event, price and accounting types         |
| `src/core/call/config.ts`                  | Conditional call config validation                         |
| `src/core/call/style.ts`                   | Private guide validation and prompt-safe formatting        |
| `src/core/call/script.ts`                  | Bounded factual script expansion                           |
| `src/core/call/audio.ts`                   | PCM length validation and WAV encoding                     |
| `src/core/call/policy.ts`                  | Pure transitions, admission and conservative reservations  |
| `src/core/call/coordinator.ts`             | Durable persistence, alarms, provider calls, replies       |
| `src/core/call/reply.ts`                   | Conservative result wording and claimed delivery           |
| `src/adapters/ai/elevenlabs.ts`            | Subscription/voice inspection and single-attempt synthesis |
| `src/adapters/telephony/twilio.ts`         | Lookup, rates, create-once, status and final price         |
| `src/adapters/telephony/twilio-webhook.ts` | Exact-URL signature verification                           |
| `src/call-routes.ts`                       | TwiML, callbacks, private media and incoming-number notice |
| `scripts/set-call-style.mjs`               | Local validation and stdin secret upload                   |
| `scripts/check-call-account.mjs`           | Read-only account checks; redacted report                  |
| `examples/call-style.example.json`         | Empty standard guide template                              |
| `docs/call-setup.md`                       | Provisioning, private files, activation and recovery       |

Use these interfaces throughout; do not invent competing versions in later tasks:

```ts
// src/core/call/types.ts
interface CallRequest {
  key: string;
  imei: string;
  eventAt: number;
  receivedAt: number;
  number: string;
  note: string;
}
type CallStage =
  | "admitted"
  | "preparing_script"
  | "preparing_audio"
  | "audio_ready"
  | "dial_submitted"
  | "active"
  | "terminal";
type CallOutcome =
  | "refused"
  | "preparation_uncertain"
  | "busy"
  | "no_answer"
  | "failed"
  | "sequence_finished"
  | "voicemail_sequence_finished"
  | "playback_unconfirmed"
  | "unknown";
interface UsageCost {
  estimateUsd: number;
  actualUsd?: number;
  credits?: number;
  promptTokens?: number;
  completionTokens?: number;
  source: "estimate" | "actual" | "pending";
}
interface CallTotals {
  requests: number;
  estimateUsd: number;
  actualUsd: number;
  pending: number;
  credits: number;
  tokens: number;
}
interface CallRates {
  llmInputPer1k: number;
  llmOutputPer1k: number;
  ttsUsdPerCredit: number;
  ttsCreditsPerChar: number;
  storageAllowanceUsd: number;
  verifiedAt: number;
}
interface DestinationQuote {
  e164: string;
  country: "US";
  perMinuteUsd: number;
  detectionUsd: number;
  verifiedAt: number;
}
```

`CallRecord` extends the request with stage, outcome, immutable admission UTC day, reservation, costs by stage, deadline, generation counter, correlation-token hash, optional bound SID/audio object, detection classification, sequence-finished flag, and per-page reply claims. Keep tokens and encrypted/provider credentials out of its public representations. Store raw media tokens only where needed for TwiML construction, erase on revocation. All times are epoch milliseconds; all monetary comparisons use integer microdollars internally.

## Task 1: Configuration, grammar and private guide contract

**Files:** Create `src/core/call/{types,config,style}.ts`, `examples/call-style.example.json`; modify `src/env.ts`, `src/core/{types,grammar}.ts`, `.dev.vars.example`, `.gitignore`; tests `tests/call-config.test.ts`, `tests/call-style.test.ts`, `tests/grammar.test.ts`.

**Interfaces:** `parseCallConfig(env: Env): CallConfig | undefined`, `parseStyleGuide(raw: string): StyleGuide`; extend `ParsedCommand` with `{ type: 'call'; number: string; note: string }`. `CallConfig` holds validated credentials, origin, sender name/number, voice/model, guide, limits and rates.

- [ ] Write cases asserting `parseCommand('!call +12025550123 late Sunday')` returns the exact union above; bare/missing-note/punctuated-number commands get a usage hint. Syntax is contiguous ten digits or `+1` plus ten digits; semantic country checks occur later.
- [ ] Add config tests: unset/false `CALL_ENABLED` requires no provider config; enabled with a missing required field fails by field name only. Guide above 8 KiB, wrong version, unknown keys, non-string arrays or excessive examples is rejected without content in errors. Test UTF-8 byte length rather than JS character count.
- [ ] Run `pnpm test -- tests/call-config.test.ts tests/call-style.test.ts tests/grammar.test.ts` and confirm the new assertions fail before implementation.
- [ ] Implement schemas with zod. Settings: `CALL_ENABLED=false`, `CALL_FROM_NUMBER`, `CALL_SENDER_NAME`, `CALL_PUBLIC_ORIGIN`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL_ID`, `CALL_MAX_USD=1`, `CALL_DAILY_MAX_USD=5`, `CALL_RATES_JSON`. Secrets: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `ELEVENLABS_API_KEY`, optional `CALL_STYLE_JSON`. Bindings: `TS_CALLS`, `TS_CALL_AUDIO`. Require an HTTPS configured public origin; never construct signed callback origins from an untrusted request host. Reject limits above the approved defaults until a new approval.
- [ ] Guide format is `{version:1,tone:[],phrasing:[],spoken_rules:[],avoid:[],examples:[]}` with arrays of strings, each ≤1,000 characters and each array ≤12 entries; total ≤8 KiB. Add `data/private/` to ignore rules. Never place real guide text in tests.
- [ ] Run focused tests and typecheck; commit `feat(call): define disabled configuration and command contract`.

## Task 2: Single-attempt provider adapters and account evidence

**Files:** Create `src/adapters/telephony/twilio.ts`, `src/adapters/ai/elevenlabs.ts`, `scripts/check-call-account.mjs`, `tests/twilio.test.ts`, `tests/elevenlabs.test.ts`; fixtures under `tests/fixtures/{twilio,elevenlabs}/` using public examples initially, explicitly labeled synthetic until authorized probes.

**Interfaces:** `lookupDestination(number: string, config: CallConfig): Promise<DestinationQuote>`; `createCallOnce(args: {to: string; twimlUrl: string; statusUrl: string}, config: CallConfig, signal: AbortSignal): Promise<{sid: string}>`; `readCall(sid: string, config: CallConfig): Promise<TwilioCallSnapshot>`; `inspectSubscription(config: CallConfig): Promise<VoiceEntitlements>`; `synthesizeOnce(text: string, config: CallConfig, signal: AbortSignal): Promise<{pcm: Uint8Array; credits?: number; requestId?: string}>`. Define exported response types in the adapter that owns them.

- [ ] Write tests asserting one POST on network timeout/5xx for both paid methods, correct authentication without logging credentials, and rejection of malformed provider responses. Read-only requests may have bounded retries.
- [ ] Test US country validation using Twilio basic Lookup v2 `valid`/`country_code`; Canada/Caribbean +1 fails. Restrict NANP geographic/toll-free classes and reject premium/service prefixes. When toll-free country attribution is uncertain, reject instead of treating +1 as proof. Fetch Twilio destination pricing and select the applicable rate; reject missing/ambiguous rates. No paid Lookup fields.
- [ ] Test exhausted quota/disabled voice/unsupported model and rate inputs that are missing, non-finite, negative or older than 30 days. Account preflight must inspect available voice/model and quota fields; API documentation sample values are never defaults. Missing exact credits in a synthesis response remains an estimate, not an invented actual.
- [ ] Run the two test files and confirm failure, then implement native fetch adapters. Dial POST includes `Timeout=30`, `TimeLimit=250`, `MachineDetection=DetectMessageEnd`, detection timeout 60, and initiated/ringing/answered/completed callbacks. Apply request deadlines with AbortSignal; never auto-repeat create.
- [ ] Use `pcm_16000` synthesis output: signed 16-bit little-endian mono samples at 16 kHz, no effects. Proposed model is `eleven_multilingual_v2`; require account support before enabling it. Do not silently substitute another model/voice. Validate byte count and media response limits in Task 3.
- [ ] Implement the read-only script using environment credentials, never command arguments or echoed values. Report capability booleans/quota/rate readiness without voice IDs, numbers, billing records or secrets. Do not invoke without configured credentials; absence is an explicit activation prerequisite, not a reason to fabricate fixtures.
- [ ] Run focused tests; commit `feat(call): add bounded Twilio and ElevenLabs adapters`.

## Task 3: Factual script preparation and measured audio

**Files:** Create `src/core/call/{script,audio}.ts`, tests `tests/call-script.test.ts`, `tests/call-audio.test.ts`; modify `src/adapters/ai/openrouter.ts`, `tests/openrouter.test.ts`.

**Interfaces:** `generateCallScript(note: string, config: CallConfig, env: Env, signal: AbortSignal): Promise<{text: string; usage: ChatCompletionResponse['usage']}>`; `pcmToWav(pcm: Uint8Array): {bytes: Uint8Array; durationSeconds: number}`. Add optional `retryPolicy?: 'default' | 'none'` and `signal?: AbortSignal` to existing `ChatCompletionArgs`.

- [ ] Test no-retry mode makes exactly one fetch even on network errors, 5xx or empty content-filter responses; existing default retries remain unchanged. Provider error content must not be logged or sent to the device on this path.
- [ ] Test prompt includes only supplied note, disclosure identity and style; excludes GPS/weather/history. Use a generic fake guide in tests. Reject empty/oversized/non-JSON output, unfinished completions and missing usage. Add the exact disclosure deterministically outside model output. Total text ≤2,400 characters. Semantic faithfulness also needs operator-reviewed examples in Task 9; schema tests cannot prove truthfulness.
- [ ] Test 5,760,000 bytes yield exactly 180 seconds and correct WAV fields; 5,760,002 bytes is over limit; odd byte lengths/empty data fail. Do not count the 44-byte WAV header as audio duration.
- [ ] Run focused tests to confirm failure; implement scripts with existing LLM model, 3,000 completion tokens (reasoning included), no retry, and JSON result validation. Bound note to 1,600 characters and guide to Task 1 limits. Before admission calculate a conservative input bound from UTF-8 bytes of the exact serialized prompt plus a documented envelope allowance; combine with output token cap and configured rates. Honor existing daily token budget, with call usage added in Task 7.
- [ ] Collect PCM up to 5,760,002 bytes; cancel if over limit, report overlength without dialing or automatic regeneration. Encode a standard mono PCM WAV in code; no media library required.
- [ ] Run focused tests and existing OpenRouter tests; commit `feat(call): prepare bounded scripts and measured speech`.

## Task 4: Durable admission, deadlines and spend ownership

**Files:** Create `src/core/call/{policy,coordinator}.ts`, `tests/call-policy.test.ts`, `tests/call-coordinator.workers.test.ts`, `vitest.call-workers.config.ts`; modify `src/index.ts`, `wrangler.toml`, `vitest.config.ts`, `package.json`.

**Interfaces:** Export `CallCoordinator` with internal fetch routes for `admit(CallRequest)`, provider events, media authorization and totals. Public core client functions: `admitCall(request: CallRequest, env: Env): Promise<void>` and `readCallTotals(period: string, env: Env): Promise<CallTotals>`. Use `idFromName('calls-v1')` per environment. HTTP bindings keep the class compatible with the installed toolchain; avoid assuming newer RPC APIs.

- [ ] Write pure policy tests for replay-before-freshness ordering, old/future timestamps, active slot, USD boundaries, UTC rollover, immutable admission day, and stage generation mismatch. A known replay returns its record even after 24 hours; unseen events older than 24 hours or more than five minutes in the future refuse.
- [ ] Write real Workers-storage tests asserting two concurrent admissions of the same key create one record/reservation and one dial; a second distinct request receives a durable refusal outcome. Simulate interruption after every stage claim, alarm redelivery, late responses, and restart. Assert dial POST count ≤1 in all cases. Reservation tests use integer microdollars and fail closed on uncertain costs.
- [ ] Run pure and Workers-pool tests to establish failures. Add a separate test script `test:call-workers` and exclude `*.workers.test.ts` from the existing node suite. Reuse installed Workers pool; prove it can instantiate the DO before altering toolchain versions. Any necessary upgrade needs explicit PRD justification.
- [ ] Implement DO storage transactions for records, active slot, stage claims and budget reservation. Persist the next deadline and alarm in the same durable transaction before external I/O. Persist claimed state before each paid request; response application compares stage/generation/deadline. Process queued work via alarms, not untracked background promises. One stored earliest alarm must serve all deadlines/cleanup/reconciliation; never overwrite a sooner job with a later one.
- [ ] Admission first durably stores a pending request. Read-only lookup/quota work gets a 30-second deadline; on failure terminate without paid work. Reserve the upper bound before script generation. Persist recovery and cleanup deadlines even if no provider identifier exists. Release the active slot on terminal state; late responses cannot reoccupy it. Retain uncertain stage cost for its admission day.
- [ ] After audio preparation, store WAV under an opaque R2 key and save its object metadata before dial claim. A crash between upload and metadata persistence is recovered by deterministic attempt-scoped object naming and one-day lifecycle cleanup, never by another synthesis request. Capture callback correlation before creating a call. Allow a verified early callback to bind SID during `dial_submitted`.
- [ ] After dial deadline, reconcile known SID at 1, 5 and 15 minutes after the call window. Missing SID waits for correlated callbacks; exhaustion reports unknown without create retries. Read failures retain pending cost. Later price updates change totals once, not reply outcome repeatedly.
- [ ] Export DO class and define environment-specific bindings and migration (no remote deploy). Keep `CALL_ENABLED=false` in every checked-in environment. Configure private R2 bindings without creating real buckets. Document provisioning in Task 9.
- [ ] Run both suites plus typecheck; commit `feat(call): coordinate one-attempt execution durably`.

## Task 5: Authenticated callbacks, private audio and honest outcomes

**Files:** Create `src/adapters/telephony/twilio-webhook.ts`, `src/call-routes.ts`, `tests/twilio-webhook.test.ts`, `tests/call-routes.test.ts`; extend DO Workers tests.

**Interfaces:** `verifyTwilioRequest(request: Request, config: CallConfig): Promise<boolean>`; `registerCallRoutes(app: Hono<{Bindings: Env}>): void`; `applyProviderEvent(event: VerifiedCallEvent)` internal DO handler. Define `VerifiedCallEvent` with event kind, account/SID, to/from, correlation, status/detection and timestamp/sequence when supplied.

- [ ] Test signature verification against an official Twilio fixture: exact public URL/query, decoded form values, duplicate parameter behavior, constant-time comparison; wrong account/origin/SID/token fails. Bound form/body size. Do not assume JSON signature rules for form callbacks.
- [ ] Test duplicate/out-of-order event application, early callback binding, second SID rejection, and no terminal regression. Verify callbacks cannot trigger another dial or replay finished audio instructions on a different call.
- [ ] Test media GET/HEAD and byte ranges during the active window; reject invalid/expired tokens and revoked attempts. Repeat provider fetches must succeed while active. Response uses `audio/wav`, private/no-store cache policy and content length; do not cache at the Worker edge. Verify logs omit URLs/tokens/full numbers.
- [ ] Run failing tests, then implement `/twilio/call/twiml`, `/twilio/call/status`, `/twilio/call/finished`, `/call/audio/:opaqueId`, and `/twilio/incoming`. All Twilio routes validate signatures before processing. The media route validates its high-entropy bearer token against durable state rather than requiring a Twilio signature that media fetches might not send.
- [ ] For human/machine-end classification return escaped Play → Redirect → Hangup instructions, once per bound call. Fax/unknown hangs up with an explicit outcome. The finished marker records instruction progress only; final wording remains “playback sequence finished.” A completed status with no marker is “full playback unconfirmed.” Wait a bounded 30 seconds for reordered marker/status events before final reply.
- [ ] Incoming-number callback returns a brief generic notice that this line cannot receive messages, then hangs up. No recording or redirect to the operator phone. Identify this separately in cost/setup documentation.
- [ ] Run focused/Workers tests; commit `feat(call): secure provider callbacks and temporary audio`.

## Task 6: Garmin admission, private logs and one final reply

**Files:** Create `src/core/call/reply.ts`, `tests/call-ingress.test.ts`, `tests/call-reply.test.ts`; modify `src/app.ts`, `src/core/orchestrator.ts`, `src/adapters/outbound/{garmin-ipc-inbound,deliver}.ts`, corresponding tests.

**Interfaces:** `formatCallOutcome(record: CallRecord): string`; `deliverCallReply(record: CallRecord, env: Env): Promise<void>` invokes coordinator-owned per-page claims. Add optional delivery retry mode defaulting to existing behavior; calls select no retry on ambiguous sends.

- [ ] Test authenticated `messageCode=3` `!call` routing occurs after sender resolution/hash but before generic KV idempotency, context writes and text logging. Include invalid call syntax; never send it through generic `parse_usage` full-text logging. Other commands preserve the existing path. Do not recognize `!callback` as `!call`.
- [ ] Test disabled/unconfigured calls report unavailable without paid operations, while all original commands and `/health` remain usable when disabled. When enabled and misconfigured, existing env gate rules apply. A DO admission failure gets one sanitized failure path; no call work may start outside durable admission.
- [ ] Test accepted commands return HTTP 200 promptly after durable admission, not after TTS. Replay at 48 hours and seven-day boundaries never bypasses DO policy via old KV state. Test all refusal/results fit `buildReply` including cost suffix and pages ≤160.
- [ ] Run new tests for failures; implement early call branch and register Task 5 routes. Keep optional context enrichment entirely out of call preparation. Remove/skip raw provider error messages for this path.
- [ ] Implement final result delivery using durable per-page claimed/sent/uncertain states. Repeated alarm/callback must not send a claimed page again. A definite pre-send failure may be retried only if evidence proves no request occurred. Disable transport-level automatic retries for these sends. Retain uncertainty for operator diagnosis; never redial because a reply failed.
- [ ] Run ingress/reply/adapter regression tests; commit `feat(call): connect Garmin commands and durable result replies`.

## Task 7: Call cost reporting and shared token-budget visibility

**Files:** Modify `src/core/{budget,orchestrator,delivery}.ts`; extend call coordinator totals; tests `tests/call-accounting.test.ts`, `tests/budget.test.ts`, `tests/p1-19-commands.test.ts`, `tests/delivery.test.ts`.

**Interfaces:** `readCallTotals(period, env)` from Task 4 provides call-only totals. Add `combinedMonthlyTotals(env: Env)` in `src/core/call/accounting.ts` to combine existing ledger values with call values without writing back to KV. Define a distinct result that labels estimated/pending call costs.

- [ ] Write assertions for call counted once, failed preparation counted, actual Twilio price replacing estimates without double counting, unknown credit charge remaining estimated, late price correction and month/day boundaries. Original KV ledger is unchanged by call work.
- [ ] Test `!cost` and suffix include calls exactly once and preserve budget limits. Prefer a compact separate call-cost line with `~` estimate marker and pending count; never label the allocated subscription estimate as paid cash.
- [ ] Run focused tests to failure; implement durable per-stage usage upserts and totals. Include LLM call tokens in daily budget checks for all commands. Existing KV budgeting remains approximate across other concurrent commands; do not claim a newly global atomic token gate. DO admission independently atomically reserves the call monetary ceiling and worst-case call tokens, releasing unused reservations only on known completion.
- [ ] Test the account check fails closed when unrelated account usage exhausts credits after initial inspection; synthesis failure must not lead to dialing. Ensure unknown-stage reservation survives midnight on its original day rather than blocking every future day forever.
- [ ] Run accounting/budget/cost tests; commit `feat(call): report call usage without duplicate accounting`.

## Task 8: Private guide tooling and operator documentation

**Files:** Create `scripts/set-call-style.mjs`, `tests/call-style-upload.test.ts`, `docs/call-setup.md`; modify `docs/{field-commands,architecture,setup-cloudflare}.md`, `CLAUDE.md` current-state notes only after runtime implementation exists.

**Interfaces:** CLI `node scripts/set-call-style.mjs <local-path> --env <development|staging|production>` validates with the same format, then spawns Wrangler with argument array and stdin. The empty public template remains from Task 1.

- [ ] Test secret content is only on child stdin, absent from arguments/stdout/errors; invalid/oversized file spawns nothing; wrong environment fails; no shell interpolation. Share validation behavior through a small JSON schema or mirrored conformance cases rather than allowing schema drift.
- [ ] Run failing tests and implement uploader. A successful secret update is followed by a health check as required by project conventions. Do not run an upload while implementing tests.
- [ ] Adapt the operator's provided guide into `data/private/call-style.json` locally, preserving the source. Check `git check-ignore` and assert `git ls-files` contains neither source nor populated output. Use the private guide only in local operator review, never committed snapshots or tests.
- [ ] Document command examples using reserved fictional numbers, costs/uncertainty, no automatic retry, caller-ID behavior, disclosure, machine-detection limits and why full playback cannot be guaranteed. Document private deployment and provider retention; include migration/rollback with calls disabled while pending callbacks still reconcile.
- [ ] Run focused tests and formatting; commit public tooling/docs only as `docs(call): document private configuration and operation`.

## Task 9: Authorized provider validation, clone refresh and release gate

**Files:** Update `docs/call-setup.md`, sanitized provider fixtures and acceptance tests; record private account evidence outside GitHub. No live step below is implicit authorization to spend.

- [ ] Run all offline checks: `pnpm test`, `pnpm test:call-workers`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`. Require zero failures. Review the complete branch before deployment.
- [ ] Present concrete Twilio account/number setup and R2/DO provisioning actions for operator authorization. Inspect actual ElevenLabs quota, voice/model/PCM access, credit rate/multiplier and overage permissions. Set a dated rate configuration; unknown inputs keep calls disabled. Do not silently upgrade a subscription or enable PAYG.
- [ ] Complete the approved design's provider-term/consent review for intended recipients, using current primary sources. Document an actionable setup checklist, not an invented jurisdiction allowlist.
- [ ] With explicit test-spend authorization, generate a short script/voice sample, confirm duration/credit use and obtain operator quality approval. Record a replacement voice sample in ElevenLabs as a separate operator task; prefer account-supported cloning, and retain the existing voice until comparison approval. A higher-tier clone requires a separate subscription decision.
- [ ] With explicit recipient/call authorization, test live human, voicemail greeting/beep, busy/no-answer, hangup, media-fetch failure and callback loss on staging. Confirm receiver behavior and Garmin reply length. Sanitize fixture identifiers/numbers/audio/headers and retain actual payload shapes. Do not copy private scripts or raw account responses into fixtures.
- [ ] Validate completed-call plus playback-failure behavior before using stronger success language. Retain conservative “sequence finished” wording unless evidence supports a change. Confirm no duplicate call from concurrent Garmin replay or ambiguous create response using a controlled network fault test.
- [ ] Present production activation/merge separately; main deploys production. After authorized activation verify `/health`, one authorized device command and final costs. Reconcile #152 and its plan only after acceptance is true; until then leave open with precise remaining steps.

## Self-review

All spec sections map to Tasks 1–9. Reviewed shared signatures, reply limits, private source handling, expired-stage behavior and UTC reservations. Account-specific entitlements are deliberately a release prerequisite, not guessed configuration. No dependency on the full storage epic is introduced. The paid provider and release tasks are separate gates because the design approval explicitly excluded purchases and live calls.

## Primary implementation references

- [Twilio basic validation](https://www.twilio.com/docs/lookup/v2-api/formatting-validation)
- [Twilio Calls resource](https://www.twilio.com/docs/voice/api/call-resource)
- [ElevenLabs speech API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert)
- [ElevenLabs official TTS skill: formats](https://github.com/elevenlabs/skills/blob/main/text-to-speech/SKILL.md)
- The approved spec contains callback, pricing, cloning and alarm references. Recheck these at implementation; do not treat a search snippet as the full provider contract.

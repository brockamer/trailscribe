---
**Shipped in #152, #152 on 2026-12-16. Final decisions captured in issue body.**
---

# One-way phone messages

## Issue: #152

https://github.com/brockamer/trailscribe/issues/152

Status: design approved by the operator in conversation on 2026-11-05, including the listed cost, infrastructure, retention and private-runtime-data proposals. Implementation plan review follows. Paid service setup and live calls still require specific authorization. PRD amendment D13 records this approval.

## Intent and agreed behavior

Send a short field note to a US phone as a natural spoken message. The operator selected Twilio with audio generated before dialing, ElevenLabs using the existing personal voice, and an optional private writing-style guide. A later operator task records fresh samples and replaces the cloned voice in ElevenLabs.

- Accept a supplied US phone number without requiring a configured contact.
- Expand terse notes into natural speech without adding unsupported facts, promises, locations, times or emotions.
- Introduce the message as “An automated message from Brock.” Make the sender name deployment configuration for other users.
- Maximum audio duration is 180 seconds, including the introduction; do not pad short notes.
- Deliver to a person or voicemail. No conversation, recipient recording, transcription or response summary.
- One dial attempt per command. Report busy/no-answer/failure; the operator decides whether to send a new command.
- Keep all device replies within the existing 320-character total, with 160-character pages.

The provider must inspect incoming sound for human/machine detection. This is a narrow exception to “no recipient listening”: no application recording, transcription or conversational interpretation. Detection can be wrong. This distinction needs operator review.

## Approaches

1. **Selected: pre-generated ElevenLabs audio and Twilio playback.** Check the finished audio length before calling. Use Twilio's documented voicemail greeting-end detection. Requires temporary private audio storage and a call lifecycle.
2. **Telnyx with pre-generated audio.** Lower published component rates, but destination charges and recovery semantics require separate verification. Not selected.
3. **Live audio streaming.** Adds a live connection and failure modes without improving this one-way workflow. Not selected.

The operator approved the infrastructure proposal below on 2026-11-05. A call-specific coordinator avoids a broad ledger/context migration. KV-only checkpoints cannot atomically claim a concurrent command. D1 plus a scheduler is another option but adds coordination machinery with no demonstrated benefit here.

## Command and message preparation (proposed)

Syntax: `!call <number> <note>`. Accept a contiguous 10-digit US number or E.164 `+1` number. Reject missing text and ambiguous punctuation with a usage reply. Use country metadata/lookup to distinguish US destinations from other +1 territories; a +1 prefix alone is insufficient. Restrict to ordinary US geographic/mobile and toll-free destinations. Short codes, emergency numbers, premium services and non-US destinations are out of scope. The implementation plan must name and justify the number-validation dependency or service.

Use the existing OpenRouter integration for a bounded JSON script result. The supplied note is the factual source; do not append GPS, weather, prior messages or private biographical material automatically. The private guide supplies style only. Escape all generated text before XML use. Never allow the model to choose a recipient, provider URL, voice ID or spending limit.

Proposed script cap: 2,400 characters including introduction. Generate audio once, measure actual duration, and refuse to dial if over 180 seconds. Report that the note needs shortening. Do not truncate speech or regenerate invisibly. A paid preparation attempt can therefore end without a call; account for that cost.

## Private style guide and voice

Proposed local format: UTF-8 JSON with `version: 1`, `tone`, `phrasing`, `spoken_rules`, `avoid`, and optional `examples` arrays. Limit serialized content to 8 KiB. No executable instructions, credentials, factual biography or recipient directory belong in this format.

Commit an empty template and format documentation only. Keep the populated file in an ignored local data directory. Preserve the original source; adapt a copy locally. The private source content and its examples must not appear in GitHub issues, fixtures, snapshots, documentation or commits.

Proposed deployment: an explicit local setup command validates the file and uploads it through stdin as a Wrangler secret. Do not place contents in command arguments, CI variables, build assets or logs. The runtime needs a private copy: “local source” does not mean the Worker can access a laptop. The guide is sent to the configured LLM as prompt material; ElevenLabs receives only the final script. This data path requires operator approval.

Use a configured ElevenLabs voice ID. Confirm the existing voice is available to the API during setup; do not infer it from the voice name. Pin a compatible model after account and short-audio evaluation. Keep the current voice until the operator approves a replacement. The replacement task includes recording clean samples, creating the clone in ElevenLabs, comparing speech, and changing the voice ID. Do not assume Professional Voice Cloning or a subscription upgrade is available/approved.

## Durable execution and duplicate prevention (proposed)

Introduce a single call coordinator Durable Object per deployment for this single-operator product. Its durable records hold requests keyed by the existing Garmin event hash, spend reservations, provider identifiers, callback outcomes and monthly call totals. No broad migration of existing commands is required.

The Garmin route authenticates and resolves the sender as today, then durably admits the command and schedules processing before returning 200. Do not rely on the short `waitUntil` lifetime to finish three-minute calls or long audio preparation. One outstanding call attempt at a time is the proposed admission policy; a second distinct command gets a concise busy reply. Replays attach to the original record.

Persist a stage claim before each paid external request: script generation, audio synthesis, and dial creation. Resumption never blindly reissues a claimed operation whose result was not saved. A crash before a request was actually sent may sacrifice that attempt; this is preferable to duplicate calls. Transactions must finish before network I/O. Callback and alarm handlers check durable state, not an in-memory flag.

Each preparation claim must atomically schedule its deadline alarm before network I/O: proposed limits are 90 seconds for script generation and 180 seconds for synthesis. On expiry, move the attempt to preparation_uncertain, retain its spend reservation, issue a preparation-failed/uncertain result, and reopen admission. Late responses may complete accounting and cleanup but must never advance an expired attempt to dialing. A failure before a paid stage claim can be retried locally; a claimed stage is never automatically repeated.

States: admitted → preparing → audio_ready → dial_submitted → active → terminal. Preparation uncertainty and dial uncertainty are explicit terminal/reportable outcomes, not permission to restart. Keep minimal replay tombstones for seven days, exceeding Garmin's five-day retry period. Reject previously unseen events older than 24 hours to avoid delayed surprise calls (proposed freshness policy).

Write `dial_submitted` before the Twilio create request, disable SDK/HTTP retries, and include a random correlation token in status and TwiML callback URLs. A signed callback can bind the returned CallSid even if the create response was lost. Require matching account, destination and originating number; after binding, reject another SID. Never infer a unique call by matching only time and phone number. Do not claim exactly-once external delivery: the contract is at most one automatic create attempt, with possible uncertainty or non-delivery.

An alarm reconciles a known SID using read-only provider status calls. Suggested checks: one minute after the allowed call window, then five and fifteen minutes later. Without a SID, wait for authenticated callbacks; do not redial. After the recovery window, issue an uncertain-outcome reply. Late evidence updates the durable record but does not generate an unbounded stream of device messages. Alarms can repeat and must be idempotent.

## Playback and result semantics

Use synchronous `MachineDetection=DetectMessageEnd` with a bounded detection timeout. On human detection, play the audio; on machine greeting-end detection, play after the greeting. On fax or unknown detection, hang up and report uncertain/unsupported delivery. A long greeting can therefore prevent delivery. Detection delay may make a human hang up.

Proposed limits: 30-second ring timeout (raised to 60 seconds on 2026-12-16 after a staging test; see `docs/call-setup.md`), 59-second machine-detection timeout (Twilio range 3-59) and 250-second connected-call time limit, allowing the full 180-second message plus greeting and overhead. Confirm provider parameter ranges in implementation planning.

TwiML performs `<Play>` once, then requests a signed completion endpoint via `<Redirect>`, then hangs up. The endpoint records that playback instructions reached the end. A call marked `completed` by Twilio alone does not establish full playback. Do not say a person heard or understood the message, or that a voicemail system saved it.

A redirect is evidence that the instruction sequence advanced, not yet verified proof of successful audio playback. Until a provider contract or authorized failure probe establishes otherwise, use “Call answered; playback sequence finished” or “Voicemail detected; playback sequence finished.” A missing marker yields “Call ended; full playback unconfirmed.” Audio-fetch/playback-error fixtures must prove the success criterion before stronger “message played” wording is permitted.

Device outcomes: playback sequence finished; playback sequence finished after voicemail greeting; busy; no answer; call failed; ended before playback confirmation; outcome unknown. Send one final logical reply, not an initial acknowledgement plus a result. A durable reply claim prevents concurrent sends. Lost Garmin send responses remain ambiguous; no stronger exactly-once SMS guarantee is asserted. Keep delivery status in the call record for operator diagnosis.

## Audio, security and retention (proposed)

Use a private R2 bucket for generated audio. Serve through a Worker endpoint with a random, short-lived bearer URL, scoped to one object; do not expose the bucket publicly. Permit repeated provider fetches during the call window. Exclude access tokens and URLs from logs. Revoke access at terminal state; delete audio by alarm, with a one-day lifecycle rule as cleanup fallback. Provider caching/retention is separate and must be documented.

Validate Twilio signatures using the exact public URL and submitted fields before processing any callback. Verify account identity, correlation token, stage and bound SID. Reject mismatches. Handle duplicate/out-of-order status events monotonically; terminal results cannot regress to ringing. Escape XML and never put operator-supplied URLs in TwiML.

Do not log notes, scripts, guide contents, full destination numbers, API keys or voice samples. Keep the script/number only while needed for execution and reconciliation; erase sensitive fields after 24 hours. Retain minimal replay/cost records separately. No call recordings. Reconcile the chosen retention with provider-side history during setup.

## Costs and admission (proposals awaiting approval)

Target $0.50 and maximum $1 per attempt for metered application usage. Subscription fees, number rental and taxes are separate; this is not a guarantee about the entire provider invoice. Suggested daily ceiling: $5, reserved atomically before preparation, with uncertain spend charged conservatively against the reservation. Do not silently truncate a message to meet a budget.

For standard US destinations Twilio lists $0.014/min, $0.0075/detection and $1.15/month for a local number. Alaska is $0.0945/min. Five billed minutes at the proposed connected-call limit plus detection are approximately $0.0775 standard or $0.48 Alaska, before TTS/LLM/storage/taxes. These are planning examples, not uniform US rates or a locked rate card. Fetch/validate destination pricing before paid preparation; unknown pricing fails closed.

Account-specific subscription evidence remains private and is not part of this document. Do not publish receipts or account details. Current ElevenLabs documentation distinguishes legacy and current billing; neither the plan name nor public sample API responses prove an account's actual quota. Setup must read authenticated subscription/model/voice entitlements and establish the credit conversion and overage settings before the cost gate can be implemented accurately. Do not assume 30,000 credits, free marginal synthesis, or automatic overage eligibility.

Admission uses an estimated economic usage cost: bounded LLM token cost plus a configured conservative USD-per-credit value times maximum synthesis credits, plus destination-specific telephony/detection and storage estimates. The credit value must be at least the applicable overage rate or subscription-allocation rate; setup records which applies. Included credits therefore do not make synthesis zero-cost for the gate. Reserve the entire estimated maximum before preparation, then reduce the reservation only after definitive usage evidence. Unknown stages retain their maximum charge for that UTC day. Actual cash charges and subscription allocation remain separately labeled in reporting; the gate is not an invoice-total guarantee.

Record ElevenLabs consumed credits separately from actual cash charges. When allocating subscription cost to usage, label it as an estimate and show its basis. Use OpenRouter actual usage cost where available. Reconcile Twilio final price after the call; keep pending/unknown costs explicit. Include failed/no-answer preparation costs. The call coordinator owns idempotent cost entries and monthly call totals; `!cost` combines these with existing KV totals without rewriting all command accounting. Account-wide usage outside TrailScribe can change provider balance; quota admission is a preflight, not a reservation at ElevenLabs.

## Required PRD amendment and setup

Approval must justify the new call cost class, Twilio, ElevenLabs, private R2 audio, call-specific Durable Object, alarm recovery, and new configuration. Suggested secrets: Twilio credentials, ElevenLabs API key, optional style-guide JSON. Suggested settings: originating number, sender name, voice/model IDs, per-attempt/daily limits and pricing configuration. Final names and any dependency choices belong in the implementation plan after sign-off. Keep the feature disabled until configuration and provider entitlements pass checks.

Setup tasks: create/verify a paid Twilio account and buy a US voice number; configure callback security and destination permissions; inspect ElevenLabs entitlements and existing voice; upload the private guide; test generated speech with explicit spend authorization; then conduct authorized real-device/person/voicemail tests. A callback to the originating number should play a brief notice that this line cannot receive messages and end; it must not silently record the caller. Its small inbound charge must be documented separately.

Before real calls, verify applicable provider terms and US automated/artificial-voice consent requirements for the intended personal-use recipients. Arbitrary number entry is a technical capability, not proof of recipient consent. Do not replace this review with an area-code-based consent rule. No account creation, number purchase, subscription change or real call is authorized by this draft.

## Acceptance and validation

- Parser: US and non-US +1 numbers, malformed inputs, missing text, service/premium numbers.
- Script: faithfully expand notes, resist factual additions from the guide, no automatic location disclosure, preserve numbers/dates, include disclosure.
- Audio: missing voice, insufficient credits, duration at/above 180 seconds, synthesis timeout, private endpoint expiry and repeated fetches.
- Lifecycle: concurrent Garmin events, process death before/after each paid request, lost create response, early callback before SID persistence, duplicated/out-of-order callbacks, unknown SID, repeated alarms, tombstone expiry and stale events.
- Playback: human, voicemail beep, long greeting, fax, unknown detection, early hangup, playback marker absent despite completed call.
- Costs: atomic daily reservations, Alaska pricing, changed/unknown rates, pending provider charges, exhausted credits, failed preparation, no duplicate ledger entries.
- Replies: every outcome within 320 characters including optional suffix; reply failure cannot redial.
- Privacy: no guide, script, receipt, phone number or samples in repository artifacts/logs; cleanup after success and failure.
- Recorded provider fixtures and authorized end-to-end probes establish actual API contracts. Do not rely solely on mocked happy paths.

## Approval and setup prerequisites

Approved 2026-11-05: $0.50 target/$1 maximum and $5 daily limit; one outstanding attempt; 24-hour event freshness; private runtime upload of the guide; machine detection without response capture; infrastructure/retention choices. Provider account inspection must settle credit rates/model access. Account entitlements and exact rate inputs remain setup prerequisites. Implementation follows review of the linked plan.

## Planning

[Implementation plan](../../../plans/archived/2026-12/2026-11-05-one-way-call.md).

## Sources checked 2026-11-05

- [Twilio US pricing](https://www.twilio.com/en-us/voice/pricing/us)
- [Twilio machine detection](https://www.twilio.com/docs/voice/answering-machine-detection)
- [Twilio Calls resource](https://www.twilio.com/docs/voice/api/call-resource)
- [Twilio Play](https://www.twilio.com/docs/voice/twiml/play)
- [Twilio webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security)
- [Telnyx pricing](https://telnyx.com/pricing/voice-api)
- [ElevenLabs subscription API](https://elevenlabs.io/docs/api-reference/user/subscription/get)
- [ElevenLabs billing](https://elevenlabs.io/docs/overview/administration/billing)
- [ElevenLabs speech API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert)
- [ElevenLabs cloning](https://elevenlabs.io/docs/eleven-creative/voices/voice-cloning)
- [Cloudflare alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)

Provider documentation supports individual primitives; the recovery policy and architecture above are design recommendations, not provider guarantees.

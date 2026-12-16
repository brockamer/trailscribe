# One-way phone messages (`!call`)

Issue #152 adds a **disabled, not yet live-validated** call path. Do not enable it until the account and staging checks below pass. Implementation approval alone did not authorize purchases, provisioning, calls, deployment or production activation. During operator setup on 2026-11-05, the operator completed provider signup and secret entry and explicitly authorized R2 enrollment and the private staging bucket. R2 is active; `trailscribe-call-audio-staging` uses Standard storage, public access is disabled, and its enabled lifecycle rule expires all objects after one day. The disabled build is deployed to staging with its R2 binding and SQLite-backed call coordinator; `/health` passed. The optional private guide has been uploaded as a staging secret. Provider validation, paid probes and live acceptance remain pending. Production is unchanged.

`!call 2025550123 arriving Sunday afternoon` expands the supplied note into natural speech, introduces it as an automated message from the configured sender, and makes one attempt to a US phone number. Contiguous ten-digit numbers or `+1` followed by ten digits are accepted. Basic provider lookup must confirm US attribution; Canada and other +1 destinations are refused. There is no recipient allowlist.

There is no conversation, recording or transcription. Human detection starts playback; voicemail detection waits for the greeting to end. Detection can be wrong. “Playback sequence finished” means Twilio reached the end of the instructions, not proof that someone heard every word. Busy, no answer, interrupted playback and unknown outcomes are reported separately. Never resend merely because a result reply is missing: the first attempt may have connected. This is not an emergency service; use Garmin's native SOS.

## Private style and voice

Copy `examples/call-style.example.json` to `data/private/call-style.json` and edit it locally. This directory is ignored. The version-1 format has `tone`, `phrasing`, `spoken_rules`, `avoid` and optional `examples` string arrays (12 entries per array, 1,000 characters per entry, 8 KiB total UTF-8). Do not commit a populated guide or recorded voice samples. The guide controls phrasing, not facts; historical examples must never become message content.

The runtime needs the guide as the optional `CALL_STYLE_JSON` secret. It is sent to the configured LLM together with each note. The expanded text goes to ElevenLabs, the resulting audio is stored in private R2, and Twilio fetches it using a short-lived capability URL. Provider retention is separate from TrailScribe's cleanup. Review each provider's account retention settings before enabling calls. The Wrangler config disables automatic invocation logs for the staging Worker and its Durable Object (`[env.staging.observability.logs]`; production keeps its default invocation logs until the same setting is added when calls are activated there) while retaining explicit structured application logs. Cloudflare includes request URLs in automatic invocation logs ([documentation](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs)). Also disable request URL logging for media/callback routes at upstream proxies, live tails and external log sinks; query strings contain capabilities. Verify effective staging and production logging before activation.

After authorizing an upload, run from the repository root with `CALL_PUBLIC_ORIGIN` set to the intended HTTPS Worker origin:

```sh
node scripts/set-call-style.mjs data/private/call-style.json --env staging
```

The script validates locally, passes content only to Wrangler's stdin, suppresses child output and checks `/health`. Only `staging` and `production` are accepted; `development` is refused because Wrangler's default environment is the production Worker name. For local development put `CALL_STYLE_JSON` in `.dev.vars`. A health failure after upload needs investigation: the secret may already have changed. Never paste the guide into command arguments. Keep the local file as the recoverable source.

Use the stock library voice "David - The Movie Trailer" (voice ID `laTmoAT4stwoPzthxjZT`, already in the account's voices; credit rate 1.0; supports `eleven_flash_v2_5`). It replaced the operator's cloned voice on 2026-12-16, after a staging call with "Brother Wayne". Library voices carry a removal notice period (730 days for this one); if the owner withdraws it, pick another library voice and update `ELEVENLABS_VOICE_ID`. A subscription upgrade or a higher-tier clone needs a separate decision. Do not infer capabilities from the subscription's marketing name.

## Account and infrastructure gate

Before any live action, review and authorize these concrete steps:

1. Create or configure a Twilio account and a US voice-capable caller-ID number. Confirm account permissions, US calling permissions, credit funding and incoming-call behavior. Set the number's incoming webhook to `/twilio/incoming`; it states that the line cannot receive messages. Recipients see this Twilio number, not the sender's personal phone number.
2. Inspect ElevenLabs with `node scripts/check-call-account.mjs`, supplying credentials through the environment. The read-only report checks current quota, voice/model availability and cloning/overage flags without printing identifiers. Verify `ulaw_8000` access, credit multiplier, economic per-credit rate, and that automatic quota extension/PAYG is disabled. Account-wide quota can change between checks; keep enough headroom and account spending limits.
3. Provision separate private R2 buckets for staging and production, with a one-day object lifecycle expiration as a cleanup backstop. Do not enable public bucket access. Add `TS_CALL_AUDIO` R2 and `TS_CALLS` Durable Object bindings to the corresponding Wrangler environments. The exported class is `CallCoordinator`; use a unique migration tag with `new_sqlite_classes = ["CallCoordinator"]`. SQLite-backed namespaces support the Workers Free plan and are required for new namespaces on accounts without legacy KV-backed namespaces ([Cloudflare migration guidance](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)). The staging-only binding and migration are prepared after bucket provisioning; production remains unprovisioned. Do not add a production binding until its private bucket exists. The Workers test pool also uses the SQLite backend.
4. Verify the restricted Twilio key can read/create Calls, perform basic Lookup and read destination Voice Pricing. The published restricted-key Voice permission list does not establish Pricing access; a successful authenticated read is required before activation. A denial must stop setup: do not fall back to the primary Auth Token or silently broaden permissions. Outbound requests use the API key SID/secret; the primary Auth Token remains required only for signed webhook verification. Configure the fields below and retain provider credentials during rollback. The deployment-scoped Durable Object name is `calls-v1`; changing it bypasses replay records and must never be used to recover an uncertain call.
5. Review intended recipients and consent using current provider terms and applicable requirements. Obtain recipient authorization for staging tests; do not treat possession of a phone number as consent. Twilio requires compliance with its acceptable-use and voice policies; ElevenLabs requires rights to the cloned voice. Resolve this review before activating the account, not after placing calls.

No provisioning command has been run as part of offline implementation.

| Setting                                                                                                        | Requirement                                               |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `CALL_ENABLED`                                                                                                 | `false` until acceptance; then `true`                     |
| `CALL_FROM_NUMBER`                                                                                             | The authorized US Twilio caller-ID number                 |
| `CALL_SENDER_NAME`                                                                                             | Sender disclosed in “An automated message from …”         |
| `CALL_PUBLIC_ORIGIN`                                                                                           | Exact HTTPS Worker origin, no path or query               |
| `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL_ID`                                                                   | Verified account voice and TTS model; `eleven_flash_v2_5` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `ELEVENLABS_API_KEY` | Wrangler secrets, environment-specific                    |
| `CALL_STYLE_JSON`                                                                                              | Optional private guide secret                             |
| `CALL_MAX_USD`, `CALL_DAILY_MAX_USD`                                                                           | Defaults and allowed maxima: `1` and `5`                  |
| `CALL_RATES_JSON`                                                                                              | Dated verified rates described below                      |

Rates JSON fields are `llmInputPer1k`, `llmOutputPer1k`, `ttsUsdPerCredit`, `ttsCreditsPerChar`, `storageAllowanceUsd` and `verifiedAt` (epoch milliseconds). Use actual account terms, not placeholder prices. Reverify at least every 30 days. Destination-specific Twilio rates are fetched before admission to paid work; machine detection is reserved at $0.0075 per attempt and must be rechecked at activation. The $0.50 target is not a promise: the preflight conservatively reserves up to 2,400 characters of speech, 3,000 output tokens, bounded input tokens and five billed minutes. An estimate over $1 is refused. Daily reservations stay charged to the original UTC admission day. Subscription credits have economic value even if there is no incremental invoice; `!cost` labels call usage with `~`. Monthly subscription/number rental, taxes and account-wide spending are outside this per-attempt estimate.

## Recovery and rollback

One attempt may be outstanding per deployment. Paid-stage claims and their wake-up alarms are durable before provider requests. An uncertain paid request is never automatically repeated. LLM preparation has 90 seconds, audio preparation 180 seconds; scripts are at most 2,400 characters and measured audio at most 180 seconds including disclosure. Ring timeout is 60 seconds (raised from 30 on 2026-12-16: the operator's phone had not sent the call to voicemail after 30 s, so no voicemail was left; 60 per the operator, to cover late voicemail answer), machine detection 59 seconds (Twilio's maximum) and connected call limit 250 seconds.

Twilio callbacks require an exact-URL signature plus matching account, destination, caller ID, correlation capability and bound Call SID. Unknown callbacks cannot create attempts. Audio uses separate scoped capabilities; terminal state revokes access. Replies use durable per-page claims without transport retries; a lost result reply cannot trigger another call.

Known SIDs are reconciled through read-only status queries. Delayed prices are checked for up to 24 hours; unavailable prices remain estimates. Sensitive request data is cleared after 24 hours, audio is deleted on terminal cleanup (with the bucket lifecycle as a backstop), and replay tombstones remain seven days. If audio deletion is unavailable, a minimal cleanup record persists until deletion succeeds; this does not delay private-field erasure or result delivery. Unseen events older than 24 hours are refused. Timers are not precise to the second and depend on Cloudflare executing alarms.

To stop new calls, set `CALL_ENABLED=false`. Keep the DO, R2, provider secrets and configured origin so already-submitted calls can finish, callbacks authenticate, final prices reconcile and audio is removed. Do not delete the coordinator or reset its state. A returned unknown outcome requires checking the provider call log before any human-authorized retry. Changing configuration while an attempt is active can invalidate reconciliation; drain first when possible. Verify `/health` after every secret update or deployment.

## Required staging acceptance

Offline tests do not establish actual voice quality, voicemail behavior or entitlements. With separately authorized spending and recipients:

- Generate one short speech sample; compare expected credits and measured duration and obtain voice-quality approval.
- Call an authorized human and voicemail; test busy/no-answer, early hangup, failed media fetch and lost callback.
- Confirm callbacks arrive with the documented fields and signatures, results stay within 320 characters and no message claims guaranteed listening.
- Exercise concurrent Garmin replay and a controlled ambiguous-create response. Confirm exactly one outbound attempt and no automatic redial.
- Record sanitized provider payload shapes in fixtures; keep identifiers, private scripts, audio and account evidence outside GitHub.
- Review actual charges, disabled-PAYG settings and provider terms. Setting `CALL_ENABLED=true` without the call bindings and settings makes `checkEnv` fail, so `/garmin/ipc` answers `env_invalid` and every command stops; set them together and curl `/health` straight after. Production merge/deployment/activation remains a separate approval, since main auto-deploys.

Primary references: [Twilio call resource](https://www.twilio.com/docs/voice/api/call-resource), [Twilio security](https://www.twilio.com/docs/usage/security), [Twilio acceptable-use policy](https://www.twilio.com/en-us/legal/aup), [ElevenLabs prohibited use](https://elevenlabs.io/use-policy). Recheck these at activation.

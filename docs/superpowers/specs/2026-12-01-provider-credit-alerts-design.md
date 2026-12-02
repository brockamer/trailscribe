# Provider-credit alerts — design (#272)

**Status:** approved by the foreman 2026-12-01 (design and alert wording, with the Replicate-warning inReach text edited). Choices Q1–Q7 were answered by the foreman from the issue's own
scope on 2026-12-01, and two builder-check follow-ups (F1, F2) the same day; each is recorded below as decided. Items marked _builder's call_ were settled by the
design author and can be changed in review.

## 1. Intent

TrailScribe runs on two prepaid provider balances. OpenRouter pays for every narrative (`!post`, `!postimg`,
track posts) and for `!ai`, `!camp` and `!brief`. Replicate pays for `!postimg` images. When either one runs
low or out, commands fail or degrade in the field and nothing tells the operator. Two incidents are on
record: OpenRouter answered HTTP 402 to every free-text command at a low balance (#265), and Replicate
throttled predictions below its credit floor (#267). A `!postimg` whose image fails still publishes a
text-only post, so an empty Replicate balance degrades image posts silently.

This change tells the operator **before** OpenRouter reaches zero, and **at once** when either provider
refuses a call for credit. It sends one email and one inReach message per incident. It is the first slice of
a broader health and alerting capability, and its provider table is built to be extended.

## 2. Goals, non-goals, anti-goals

**Goals**

- G1. A scheduled check finds an OpenRouter key whose remaining limit is below a low-water mark, and alerts
  once per downward crossing.
- G2. A credit refusal from OpenRouter or Replicate during a command alerts once per incident.
- G3. Each alert is one email and one inReach message that name the provider, the figure when known, what
  stops working, and where to top up.
- G4. An operator doc says what each alert means and what to do.

**Non-goals** (left for the broader health epic)

- Resend quota, GitHub PAT expiry, Todoist token, Garmin IPC key expiry, Cloudflare plan limits,
  `DAILY_TOKEN_BUDGET` hits, error-rate alerts, stalled tracking sessions.
- The account-wide OpenRouter balance (`GET /api/v1/credits`), which needs a management key (Q2).
- Twilio and ElevenLabs (#152). That code is not on `main`; the provider table takes them later.
- An alert on an invalid or revoked key (HTTP 401 from the check). It is logged, not alerted.
- A dashboard or any operator surface (#281).

**Anti-goals** — a change that does any of these fails even if it works:

- Alerting delays or blocks the Garmin webhook answer or the Replicate callback answer (#268 margin).
- One low balance produces a stream of alerts.
- A key, account identifier, label or real balance reaches the public repository.
- A staging or local run messages the real device.

## 3. What the providers expose (verified 2026-12-01)

**OpenRouter.** `GET https://openrouter.ai/api/v1/key` accepts the normal inference key (the existing
`LLM_API_KEY`). It was verified with one read-only call using the dev key, approved by the foreman. The
response is `{ "data": { ... } }`. The fields this design reads:

| Field                  | Meaning                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `data.limit`           | The key's credit cap; `null` when the key is uncapped              |
| `data.limit_remaining` | Credits left under the cap; `null` when uncapped. 1 credit = 1 USD |

The account total (`GET /api/v1/credits`) answers 403 to an inference key. OpenRouter documents **402**
"insufficient credits" for a request, and **403** for a budget or guardrail stop.

**Replicate.** No balance API exists (`GET /v1/account` has no balance). The observed signal is HTTP 429 with
the body text "Your rate limit for creating predictions is reduced to 60 requests per minute with a burst of
5 requests while you have less than $10.0 in credit." This is a **warning**, not a refusal: below $10 the
request rate drops, but single predictions still succeed. A 402 at zero is expected but not observed; it is
the **refusal**.

**Garmin.** Device messages cost $0 on the account's plan (project record), so alert messages are free.

## 4. Decisions

| #       | Question                  | Decision                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1      | Providers                 | OpenRouter and Replicate, in a provider table that later providers extend                                                                                                                                                                                                                                                                                                                                             |
| Q2      | OpenRouter balance source | Poll `/key` with the existing `LLM_API_KEY`, plus call-time alerts on 402/403 credit errors. No new secret                                                                                                                                                                                                                                                                                                            |
| Q3      | Threshold                 | One low-water mark, **$5**, a constant in code (no env var; changed by PR)                                                                                                                                                                                                                                                                                                                                            |
| Q4 / F2 | Recipients                | inReach: **every** IMEI in `IMEI_ALLOWLIST` (it holds only the operator's own devices, including the one retired in the September 2026 swap; a send to that one fails and is logged). Email: the `alerts` alias in the existing `ADDRESS_BOOK_JSON` secret. A missing alias skips the email and logs `credit_alert_no_email`                                                                                          |
| Q5      | Trigger                   | A Workers Cron Trigger (new `scheduled` handler), **production only**, every 6 h: `0 */6 * * *` (UTC)                                                                                                                                                                                                                                                                                                                 |
| Q6      | Staging                   | No cron on staging. Verified by unit tests and locally with `wrangler dev --test-scheduled`. Call-time alerts are suppressed outside production too (§6.1)                                                                                                                                                                                                                                                            |
| Q7 / F1 | De-duplication            | KV in `TS_CACHE`, three alert kinds. **Low balance** (OpenRouter poll): one alert per downward crossing, re-armed when the balance is back at or above the mark. **Refusal** (402, or a 403 credit/budget stop): muted until a later success from the same provider, with a 7-day TTL backstop. **Warning** (Replicate 429 credit message): one alert, then muted for 7 days by TTL only; a success does not clear it |

**Sign-off count.** New: 1 trigger (cron, production only); 1 Worker export (`scheduled`); 1 alert channel use
(unsolicited messages to the operator's device and email). Not new: env vars (0), secrets (0), KV namespaces
(0), dependencies (0), services (0). PRD §8 gains **D14** (D13 is the one-way call decision on #152's branch).

## 5. Approaches considered for the call-time hook

A credit error is raised deep inside a command: `chatCompletion` (`src/adapters/ai/openrouter.ts`) is called
from `!ai`, `!camp`, `!brief` and `src/core/narrative.ts` (which serves `!post`, `!postimg` and track posts),
and `createPrediction` (`src/adapters/ai/replicate.ts`) from `startPostImg`. The alert has to leave the
request through `waitUntil`, so it never delays the answer to Garmin.

1. **Adapter-level observer (chosen; builder's call).** `chatCompletion` and `createPrediction` take an
   optional `watch?: ProviderWatch` argument. The adapter calls `watch.creditError(...)` just before it throws
   a credit-class error, and `watch.success(...)` after a successful call. `ProviderWatch` is an interface
   only (in `src/core/types.ts`), so adapters gain no dependency on alert code. Callers pass the watch they
   receive in their context. One classification point per provider covers every command, including ones
   added later.
2. **Catch-site calls.** Each command's existing `catch` calls the alert code. This needs six or more edits
   that must all classify errors the same way, and a new command can forget it. Rejected.
3. **KV marker only, cron sends.** The request writes a marker and the 6-hourly cron sends it. No
   `waitUntil` plumbing, but a field incident waits up to 6 h for its alert. Rejected.

## 6. Design

### 6.1 New module `src/core/credit-alerts.ts`

- `LOW_WATER_USD = 5`.
- A provider table, one entry per provider: display name, top-up URL, a `classify(err)` function, and what
  stops working. Entries: `openrouter`, `replicate`.
- `classifyOpenRouter(err)`: refusal when `err` is `LLMError` and `status === 402`, or `status === 403` with a
  message matching `/credit|budget|limit/i`.
- `classifyReplicate(err)`: `"refusal"` when `err` is `ImageGenError` with `status === 402`; `"warning"` when
  `status === 429` and the message or `providerResponse` contains `credit`; otherwise `null`.
  `classifyOpenRouter` returns `"refusal"` or `null`.
- `makeProviderWatch(env, waitUntil)`: returns a `ProviderWatch`. `creditError(provider, detail)` schedules
  `raiseCreditAlert` with `waitUntil`; `success(provider)` schedules `clearCreditRefusal` with `waitUntil`.
  Neither awaits on the request path.
- `checkBalances(env)`: the cron body (§6.3).
- `sendAlert(env, alert)`: sends the email and the inReach message in parallel (`Promise.allSettled`) and logs
  each result. It never throws. **It sends only when `TRAILSCRIBE_ENV === "production"`** (_builder's call_,
  from the anti-goal). Every other environment logs `credit_alert_suppressed` with the provider, kind and
  text, and sends nothing on either channel. Reason: `IPC_INBOUND_DRY_RUN` is `"false"` in all three
  `wrangler.toml` environments, and dry-run does not stop the email, so the call-time path on staging (dev
  key, capped) would otherwise message the real device. The de-duplication keys are still written outside
  production, so tests and local runs exercise the same logic.

### 6.2 Call-time path

1. `src/app.ts` passes `c.executionCtx.waitUntil` into `handleEvent`, which builds the watch and puts it on
   `OrchestratorContext` (new optional field `watch`). The Mode B track path receives the same watch.
2. Command handlers and `generateNarrative` / `generateTrackNarrative` pass `ctx.watch` to the adapter.
3. On a classified error, the alert code reads the kind's key in `TS_CACHE`:
   `alert:credit-refused:<provider>` for a refusal, `alert:credit-warned:<provider>` for a warning. If the key
   exists, it logs `credit_alert_muted` and stops. Otherwise it writes the key (TTL 7 days for both) and then
   sends. It writes **before** sending, so a second failure that arrives during the send is muted. If the alert
   was delivered on no channel in production, it deletes the key and logs `credit_alert_undelivered`, so the next
   refusal or warning tries again.
4. On success, `clearCreditRefusal` deletes `alert:credit-refused:<provider>` if it exists (one KV read per
   provider call, in `waitUntil`). It never touches `alert:credit-warned:*`: a Replicate balance under $10
   still serves single predictions, so a success says nothing about the warning.
   The `ProviderWatch.creditError` call carries the kind.
5. The command's own behaviour does not change: `!postimg` still publishes text-only with
   `" (no image — retry !postimg)"`, and the free-text commands keep their present error replies.

KV is eventually consistent (about 60 s across locations). Two refusals close together at different
locations can each send an alert. This is accepted.

### 6.3 Scheduled path (production only)

`src/index.ts` exports `scheduled(controller, env, ctx)`. It runs `checkEnv(env)` first (as `/health` does);
a failure logs `env_invalid` and stops. It then runs `ctx.waitUntil(checkBalances(env))`.

`checkBalances` calls `GET {LLM_BASE_URL}/key` with `Authorization: Bearer <LLM_API_KEY>`, a 10 s timeout and
no retry. The next run is 6 h away, so one failure is acceptable.

| Response                                                                      | Action                                                                                                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network error, non-200, or a body without `data`                              | Log `credit_check_failed` with the status; no alert                                                                                                  |
| `data.limit_remaining` is `null`                                              | Log `credit_check_uncapped`; no alert (the call-time path still covers a refusal)                                                                    |
| `limit_remaining < LOW_WATER_USD` and `alert:credit-low:openrouter` is absent | Write the key (no TTL), send the low-balance alert, log `credit_alert_sent`. Delivered on no channel: delete the key, log `credit_alert_undelivered` |
| `limit_remaining < LOW_WATER_USD` and the key exists                          | Log `credit_check_ok` with `muted: true`                                                                                                             |
| `limit_remaining >= LOW_WATER_USD`                                            | Delete the key if present (re-arm); log `credit_check_ok`                                                                                            |

The low-balance key has no TTL by design: one crossing gets one alert, however long the balance stays low.

### 6.4 Recipients and channels

- **inReach:** one `sendReply(imei, [text], env)` per IMEI in `IMEI_ALLOWLIST` (split on `,`, trimmed, empty
  entries dropped), sent in parallel; each failure logs `credit_alert_send_failed` with the IMEI. One page of at
  most 160 characters. `IPC_INBOUND_DRY_RUN=true` still logs instead of sending, through the existing
  short-circuit. The alert path passes no retry delay override, so a 5xx can retry for up to 21 s; that fits
  `waitUntil` (30 s after the response) because email and inReach run in parallel.
- **Email:** `sendEmail` through Resend to `ADDRESS_BOOK_JSON` alias `alerts`, resolved with
  `src/core/addressbook.ts`. When the alias is absent, the email is skipped and `credit_alert_no_email` is
  logged. Adding the alias is an operator step on a secret (§9).
- Each alert costs $0 on Garmin and one Resend send. No ledger entry.

### 6.5 Alert wording (approved 2026-12-01)

`<n>` is the amount with two decimals. Doc link: `https://github.com/brockamer/trailscribe/blob/main/docs/credit-alerts.md`.

**inReach texts** (one page each, at most 160 characters):

| Kind                   | Text                                                                                                                                              | Length         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| OpenRouter low balance | `TrailScribe alert: OpenRouter credit low, $<n> left on the key (alert under $5). Posts and AI replies stop at $0. Top up at openrouter.ai`       | 138 at `$3.21` |
| OpenRouter refusal     | `TrailScribe alert: OpenRouter refused a request for credit. AI replies and posts fail until you add credit at openrouter.ai`                     | 123            |
| Replicate warning      | `TrailScribe alert: Replicate credit is under $10, so image requests are rate-limited. Top up at replicate.com before !postimg loses its images.` | 143            |
| Replicate refusal      | `TrailScribe alert: Replicate refused an image for credit. !postimg posts text only until you add credit at replicate.com`                        | 120            |

**Emails** (plain text, from `RESEND_FROM_NAME <RESEND_FROM_EMAIL>` to the `alerts` alias):

OpenRouter low balance. Subject: `TrailScribe: OpenRouter credit low ($<n> left)`

```
The OpenRouter key that TrailScribe uses has $<n> left under its limit. TrailScribe alerts when it falls under $5.

What stops at $0: every command that writes with AI. !post, !postimg and track posts fail with an error reply and publish nothing; !ai, !camp and !brief answer with an error.

What to do: raise the key's limit at https://openrouter.ai/settings/keys, or add credit at https://openrouter.ai/settings/credits.

You will not get this alert again until the balance goes back to $5 or more and then falls under it again. TrailScribe checks every 6 hours.

More: <doc link>
```

OpenRouter refusal. Subject: `TrailScribe: OpenRouter refused a request for credit`

```
OpenRouter refused a TrailScribe request because the account or the key is out of credit (HTTP <status>).

What fails now: every command that writes with AI. !post, !postimg and track posts fail with an error reply and publish nothing; !ai, !camp and !brief answer with an error.

What to do: add credit at https://openrouter.ai/settings/credits, or raise the key's limit at https://openrouter.ai/settings/keys. Then send the command again.

You will not get this alert again until an OpenRouter request succeeds, or for 7 days.

More: <doc link>
```

Replicate warning. Subject: `TrailScribe: Replicate credit is under $10`

```
Replicate limited an image request because the account has less than $10 in credit. Images still work for now, but at a reduced rate.

What fails at $0: the image in !postimg. The post is still published, text only.

What to do: add credit at https://replicate.com/account/billing.

You will not get this alert again for 7 days.

More: <doc link>
```

Replicate refusal. Subject: `TrailScribe: Replicate refused an image for credit`

```
Replicate refused a TrailScribe image request because the account is out of credit (HTTP 402).

What fails now: the image in !postimg. Each post is still published, text only, with "(no image — retry !postimg)".

What to do: add credit at https://replicate.com/account/billing. Then send !postimg again.

You will not get this alert again until an image succeeds, or for 7 days.

More: <doc link>
```

### 6.6 Logging

New events: `credit_alert_sent` (provider, kind, channels), `credit_alert_undelivered` (error; no channel delivered, the
mute key was deleted), `credit_alert_muted`, `credit_alert_no_email`,
`credit_alert_send_failed` (channel, error), `credit_check_ok` (provider, remaining, muted),
`credit_check_failed` (status), `credit_check_uncapped`, `credit_alert_suppressed` (outside production). Workers Logs are private, so a balance may be logged.
The key and the response body are never logged.

## 7. Configuration and deploy

- `wrangler.toml`: `[env.production.triggers] crons = ["0 */6 * * *"]`. No top-level `[triggers]`, so dev and
  staging have no cron. Do not add one: Wrangler would inherit a top-level `triggers` into each environment.
- Merging to `main` deploys production (auto-deploy, #126), so the merge starts the cron.
- After the deploy: Cloudflare shows the cron on the production Worker, and the first run logs
  `credit_check_ok` or `credit_check_uncapped`, or `credit_alert_sent` if the key is already under $5.

## 8. Testing

- Fixtures in `tests/fixtures/openrouter/`: `key-low.json`, `key-ok.json`, `key-uncapped.json`. They are
  built from the recorded `/key` field set with the label, user, workspace and regions redacted and every
  amount synthetic (`_comment` says so). OpenRouter 402/403 and Replicate 402 bodies follow the documented
  shapes and say so. The Replicate 429 credit text is the one recorded in #272.
- Unit tests: both classifiers, including warning against refusal for Replicate; the crossing, mute and
  re-arm table in §6.3; refusal mute cleared by a success; warning mute **not** cleared by a success; a
  missing `alerts` alias; one inReach send per allowlisted IMEI, with one failing IMEI not stopping the
  others; dry-run reaching no network; `sendAlert` never throwing when one channel fails; every inReach
  text at most 160 characters with a worst-case amount.
- A test that the Garmin webhook answer does not wait for an alert: the send is a never-resolving promise and
  the route still returns.
- A test that a staging or development env sends nothing on either channel and logs `credit_alert_suppressed`.
- Local check: `wrangler dev --test-scheduled` (development env, so alerts are suppressed; needs `LLM_API_KEY` in `.dev.vars`), then
  `curl "http://localhost:8787/__scheduled?cron=0+*/6+*+*+*"`.
- No test calls a live provider.

## 9. Documentation and operator steps

- `docs/credit-alerts.md` (new, operator-facing): what each alert means, what stops working, where to top up,
  when the next alert can come, and the log events to search.
- PRD: header `Updated` line; §3 layered architecture (scheduled handler); §4 a new "Outbound: operator
  alerts" subsection; §6 Cost visibility bullet; §8 D14.
- `AGENTS.md`: architecture tree entry for `credit-alerts.ts`; note the production cron.
- Operator steps (through the foreman, not in code): add the `alerts` alias to `ADDRESS_BOOK_JSON`; check
  whether the Replicate dashboard offers billing alerts or auto-reload (parked list).

## 10. Interaction with #152

#152's branch also edits the PRD header, PRD §8, `src/app.ts`, `src/core/orchestrator.ts`, `wrangler.toml` and
`src/adapters/ai/openrouter.ts` (an optional retry policy). The overlaps are small. Whichever PR merges second
rebases, and Twilio and ElevenLabs join the provider table in later work.

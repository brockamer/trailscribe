# Provider-credit alerts

TrailScribe tells you when an AI provider is about to run out of credit, or already has. This page says what each alert means and what to do. Design: `docs/superpowers/specs/2026-12-01-provider-credit-alerts-design.md`. Decision: PRD §8 D14 (#272).

## What is watched

- **OpenRouter key limit.** A scheduled check reads the remaining limit of the key in `LLM_API_KEY` with `GET <LLM_BASE_URL>/key`. It runs every 6 hours, at 00, 06, 12 and 18 UTC (cron `0 */6 * * *`). It alerts when the remaining limit is under $5.
- **A credit refusal during a command.** OpenRouter answers 402, or 403 with a message about credit, budget or limit. Replicate answers 402.
- **A Replicate low-credit warning.** Replicate answers 429 with a message that mentions credit. This means the account has under $10 left and image requests are rate-limited.

Call scripts (the `!call` LLM step) also feed these alerts. The call coordinator waits up to 10 seconds for an alert to send before it moves on (`call_credit_alert_wait_timeout` in `docs/call-setup.md`).

## Who gets alerts

1. Email goes to the `alerts` alias in `ADDRESS_BOOK_JSON`. If the alias is missing, no email is sent and `credit_alert_no_email` is logged.
2. inReach messages go to every IMEI in `IMEI_ALLOWLIST`. A retired device's send fails and is logged as `credit_alert_send_failed` with `channel: "inreach"`. The other sends still go out.
3. Alerts go out from production only. In staging and development nothing is sent and `credit_alert_suppressed` is logged with the alert text.

An inReach message costs $0 on the Garmin plan. An email costs one Resend send. Alerts write no ledger entry.

## The four alerts

### OpenRouter credit low

- **inReach text:** `TrailScribe alert: OpenRouter credit low, $3.21 left on the key (alert under $5). Posts and AI replies stop at $0. Top up at openrouter.ai`
- **Email subject:** `TrailScribe: OpenRouter credit low ($3.21 left)`
- **Meaning:** the key has $3.21 left under its limit, which is under the $5 low-water mark (`LOW_WATER_USD` in `src/core/credit-alerts.ts`; changed by PR).
- **What stops at $0:** every command that writes with AI. `!post`, `!postimg` and track posts fail with an error reply and publish nothing. `!ai`, `!camp` and `!brief` answer with an error.
- **Where to top up:** raise the key's limit at https://openrouter.ai/settings/keys, or add credit at https://openrouter.ai/settings/credits.
- **Next alert:** not until the balance is back at $5 or more and then falls under $5 again.

### OpenRouter refused a request

- **inReach text:** `TrailScribe alert: OpenRouter refused a request for credit. AI replies and posts fail until you add credit at openrouter.ai`
- **Email subject:** `TrailScribe: OpenRouter refused a request for credit`
- **Meaning:** a command reached OpenRouter and was refused because the account or the key is out of credit. The email names the HTTP status.
- **What fails now:** the same commands as above.
- **Where to top up:** https://openrouter.ai/settings/credits, or raise the key's limit at https://openrouter.ai/settings/keys. Then send the command again.
- **Next alert:** not until an OpenRouter request succeeds, or for 7 days.

### Replicate credit under $10

- **inReach text:** `TrailScribe alert: Replicate credit is under $10, so image requests are rate-limited. Top up at replicate.com before !postimg loses its images.`
- **Email subject:** `TrailScribe: Replicate credit is under $10`
- **Meaning:** Replicate limited an image request because the account has under $10. Images still work, at a reduced rate.
- **What fails at $0:** the image in `!postimg`. The post is still published, text only.
- **Where to top up:** https://replicate.com/account/billing.
- **Next alert:** not for 7 days. A success does not end this mute.

### Replicate refused an image

- **inReach text:** `TrailScribe alert: Replicate refused an image for credit. !postimg posts text only until you add credit at replicate.com`
- **Email subject:** `TrailScribe: Replicate refused an image for credit`
- **Meaning:** Replicate answered 402: the account is out of credit.
- **What fails now:** the image in `!postimg`. Each post is still published, text only, with a "no image" note.
- **Where to top up:** https://replicate.com/account/billing. Then send `!postimg` again.
- **Next alert:** not until an image succeeds, or for 7 days.

Every email ends with a link to this page.

## Muting and re-arming

All three keys are in the `TS_CACHE` KV namespace. Each holds a timestamp in milliseconds.

| Key                               | Set when                         | TTL    | Cleared by                                                           |
| --------------------------------- | -------------------------------- | ------ | -------------------------------------------------------------------- |
| `alert:credit-low:openrouter`     | The check finds the key under $5 | none   | The next check that finds the key at $5 or more                      |
| `alert:credit-refused:<provider>` | A refusal alert is raised        | 7 days | A later success from the same provider (`openrouter` or `replicate`) |
| `alert:credit-warned:<provider>`  | A Replicate 429 credit warning   | 7 days | Expiry only. A success does not clear it                             |

To re-arm an alert by hand:

1. Run `pnpm exec wrangler kv key delete <key> --remote --binding TS_CACHE --env production`, with the key from the table (for example `alert:credit-refused:replicate`).
2. The next matching event alerts again.

The mute key is written before the alert is sent. If the alert is delivered on no channel, the key is deleted again and the next check or refusal retries. If only some sends fail, the alert counts as delivered.

## Log events

Search Workers Logs for `credit_alert_*` and `credit_check_*`. Call-time alerts run alongside the webhook answer, in `waitUntil`, and never delay it. Alert sends have no fetch timeout of their own. A call-time alert still sending at Cloudflare's 30-second `waitUntil` limit is cut off; its mute may then stay without a log line, and is cleared by the next success (refusal) or its 7-day TTL.

| Event                      | Level | Meaning                                                                                                                                                                    |
| -------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credit_alert_sent`        | info  | At least one channel delivered the alert. Fields: `provider`, `kind` (`low`, `refusal` or `warning`), `channels` (those that delivered), and `remaining` for `low` alerts. |
| `credit_alert_undelivered` | error | No channel delivered the alert. The mute was removed, so the next check or refusal retries. Fields: `provider`, `kind`, and `remaining` for `low` alerts.                  |
| `credit_alert_muted`       | info  | A refusal or warning was seen but its mute key is set. Nothing sent.                                                                                                       |
| `credit_alert_no_email`    | warn  | The `alerts` alias is missing or invalid. inReach still goes out.                                                                                                          |
| `credit_alert_send_failed` | error | A send or a KV step failed. Fields: `provider`, `kind`, `channel`, `error`, and `imei` for inReach (`kind` is `refusal` when a success could not clear the refusal mute).  |
| `credit_alert_suppressed`  | info  | Not production, so nothing was sent. Fields: `provider`, `kind`, `text`.                                                                                                   |
| `credit_check_ok`          | info  | The check read the key. Fields: `provider`, `remaining`, `muted` (true when under $5).                                                                                     |
| `credit_check_uncapped`    | info  | The key has no limit (`limit_remaining` is null). Nothing to check.                                                                                                        |
| `credit_check_failed`      | warn  | The check could not read the key. Fields: `provider`, `status` (0 if no HTTP answer), `reason`.                                                                            |

`credit_alert_send_failed` carries one of four `channel` values:

- `email`: the Resend send failed.
- `inreach`: a send to one IMEI failed (see `imei`).
- `kv`: a mute key could not be read, written or deleted.
- `alert`: an unexpected error inside the alert code.

`credit_check_failed` `reason` values are `status` (the answer was not 200), `not_json`, `no_data`, `bad_limit_remaining`, a fetch error name such as `TimeoutError`, or an error name.

A check that finds the key under $5 for the first time logs `credit_alert_sent` instead of `credit_check_ok`. If the scheduled run finds the environment invalid, it logs `env_invalid` with `path: "scheduled"` and does nothing else.

The API key and the response body are never logged.

## What is not covered

- **An uncapped key.** With no limit set there is nothing to watch. The check logs `credit_check_uncapped`.
- **A 401 from `/key`.** A revoked or wrong key is logged as `credit_check_failed` and is not alerted.
- **The account-wide OpenRouter balance.** `GET /api/v1/credits` needs a management key, so the check watches the key's limit only.
- **Replicate balance.** Replicate has no balance API. Only the 429 warning and the 402 refusal are seen, and only when a command runs.
- **Other limits.** Resend quota, GitHub token expiry, Todoist token, Garmin IPC key expiry, Cloudflare plan limits, `DAILY_TOKEN_BUDGET` hits, error rates and stalled tracking sessions are not watched.

## Check after a deploy

Merging to `main` deploys production, and the deploy starts the cron.

1. Open the Cloudflare dashboard and confirm the production Worker shows the cron `0 */6 * * *`.
2. Wait for the next run at 00, 06, 12 or 18 UTC.
3. Search Workers Logs for `credit_check_`. The first run logs `credit_check_ok` or `credit_check_uncapped`. If the key is already under $5, it logs `credit_alert_sent` and you get the alert.

Staging and development have no cron. Do not add a top-level `[triggers]` to `wrangler.toml`: Wrangler would inherit it into staging.

## Local check

Alerts are suppressed in development (`TRAILSCRIBE_ENV` is `development`), so this check sends nothing.

1. Put a real `LLM_API_KEY` in `.dev.vars`.
2. Run `pnpm exec wrangler dev --test-scheduled`.
3. In a second terminal, run `curl "http://localhost:8787/__scheduled?cron=0+*/6+*+*+*"`.
4. Read the first terminal. Expect `credit_check_ok` or `credit_check_uncapped`. If the key is under $5, expect `credit_alert_suppressed` instead.

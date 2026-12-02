# Provider-Credit Alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Implementer subagents make no git writes. The controller commits each task after its review. Each task gets one Opus review. Tasks 1, 3 and 4 touch the live delivery path (`sendAlert`, the `app.ts` `waitUntil` seam, the `scheduled` handler). They get no per-task Fable pass: one Fable review of the whole branch, focused on that path, runs after Task 5 and before the PR. Merging deploys production.

**Goal:** Tell the operator by email and inReach, once per incident, when OpenRouter credit falls under $5 or when OpenRouter or Replicate refuses or limits a call for credit.

**Architecture:** A new module, `src/core/credit-alerts.ts`, holds the provider table, the classifiers, de-duplication in `TS_CACHE`, `sendAlert` with the approved copy, and the 6-hourly `/key` check. Adapters accept an optional `watch?: ProviderWatch` (an interface in `src/core/types.ts`, so adapters import no alert code). `/garmin/ipc` builds the watch from the request's `waitUntil` and threads it through `OrchestratorContext` to the commands, the narratives and the track path. A production-only cron calls a new `scheduled` export.

**Tech Stack:** Cloudflare Workers (TypeScript strict, ESM), Hono 4.12, Cloudflare KV, Vitest 2 (node environment, in-memory KV from `tests/helpers/env.ts`, fake `ExecutionContext` from `tests/helpers/exec-ctx.ts`), Wrangler 3 cron triggers.

**Spec:** `docs/superpowers/specs/2026-12-01-provider-credit-alerts-design.md`. Read it first. Section numbers below refer to it. Issue #272.

**Before Task 1:** the controller runs `pnpm install --frozen-lockfile` once in the worktree.

## Global Constraints

- `LOW_WATER_USD = 5` is a code constant. There is no env var for it, and it changes only by PR.
- Cron: `[env.production.triggers]` with `crons = ["0 */6 * * *"]` (UTC). There is no top-level `[triggers]` and no staging or dev trigger.
- No new env vars, secrets, KV namespaces, services or dependencies. `package.json` does not change.
- KV keys, all in `TS_CACHE`:
  - `alert:credit-low:openrouter` has no TTL.
  - `alert:credit-refused:<provider>` has `expirationTtl: 604800` (7 days).
  - `alert:credit-warned:<provider>` has `expirationTtl: 604800`.
  - A raise writes its key before it sends.
  - A success deletes only `alert:credit-refused:<provider>`, never `alert:credit-warned:*`.
- Sends happen only when `env.TRAILSCRIBE_ENV === "production"`. Every other value logs `credit_alert_suppressed` with `provider`, `kind` and `text` (the inReach text) and sends on neither channel. De-duplication keys are still written.
- Alert work leaves a request only through `waitUntil`. `ProviderWatch` methods return `void` synchronously and are never awaited on the request path. Always call `ctx.waitUntil(p)` as a method on the context, never as a detached reference: workerd throws "Illegal invocation" on a detached call.
- Adapters (`src/adapters/**`) import only types from `src/core/types.ts` for this feature, never `credit-alerts.ts`.
- `credit-alerts.ts` imports only `sendReply` from `src/adapters/outbound/garmin-ipc-inbound.ts`. 16 test files mock that module as `{ sendReply }`, so no other export may be used.
- `sendAlert` never throws. It runs email and inReach in parallel (`Promise.allSettled`) and passes no `delay` override. It writes no ledger entry.
- inReach: one `sendReply(imei, [text], env)` per IMEI in `IMEI_ALLOWLIST` (split on `,`, trimmed, empty entries dropped), in parallel. Each text is one page of at most 160 characters.
- Email: one `sendEmail` per address resolved from alias `alerts` via `resolve(env, "alerts")` (`src/core/addressbook.ts`). If the alias is missing or cannot be resolved, skip the email and log `credit_alert_no_email`.
- Doc link in every email: `https://github.com/brockamer/trailscribe/blob/main/docs/credit-alerts.md`.
- Alert copy is the approved copy from spec §6.5, verbatim. Task 1 reproduces it.
- Log events, exactly these names:
  - `credit_alert_sent` (provider, kind, channels)
  - `credit_alert_muted`
  - `credit_alert_no_email`
  - `credit_alert_send_failed` (channel, error; plus `imei` for inReach)
  - `credit_check_ok` (provider, remaining, muted)
  - `credit_check_failed` (status)
  - `credit_check_uncapped`
  - `credit_alert_suppressed`
- Never log `LLM_API_KEY` or the `/key` response body. A balance may be logged.
- Command behaviour does not change. `!postimg` keeps `" (no image — retry !postimg)"`. `!ai`, `!camp` and `!brief` keep their current error replies. `/garmin/ipc` still always answers 200. `src/replicate-callback.ts` does not change, because the finish path calls neither adapter.
- The repo is public. Tests use only fake values: IMEIs `123456789012345` and `999999999999999`, alias address `operator@example.com`, and synthetic amounts.
- Conventions: strict TS, JSDoc on every exported function, ESM imports with the `.js` suffix, short functions.
- Gates at every task end: `pnpm typecheck`, `pnpm lint` (no new warnings), `pnpm test` (full suite), and `pnpm format:check`. Fix drift with `pnpm format <paths>`.
- Markdown: never put emphasis and a bare underscore identifier on one line. Put identifiers in code spans.
- Commits are made by the controller. Subjects end with `(#272)`. The controller appends its trailer lines.

## Review Focus

1. **Detached `waitUntil`.** If the route passes `c.executionCtx.waitUntil` unbound, every alert and refusal-clear throws "Illegal invocation" in production, while closure-based fakes pass. Expected: the call is made on the context. Test: Task 3 makes `makeExecCtx` refuse a foreign `this`.
2. **Rounding at the mark.** A remaining balance of 4.996 must read `$4.99`, not `$5.00 left (alert under $5)`. A negative balance must read `$0.00`. Test: Task 1, `the amount is floored to cents and never negative`.
3. **Malformed `/key` answers.** These cases must give no alert and no re-arm (the low key is untouched) and must log `credit_check_failed`:
   - a 200 whose `limit_remaining` is a string (in JS, `"3" < 5` is true)
   - a 200 with no `data`
   - a 200 whose body is not JSON

   Test: Task 4.

4. **Errors that are not about credit.** An OpenRouter 403 that is not a credit stop (moderation) and a Replicate 429 throttle without credit wording must classify to `null` and must not alert. Test: Task 1 classifier tests.
5. **Faults in the alert path stay isolated.** A watch that throws, or a KV failure inside a raise, must change neither the command's result or error nor reject a `waitUntil` promise. Tests: Task 2 (`a throwing watch changes neither result nor error`) and Task 1 (`a KV failure inside the raise resolves and sends nothing`).

---

## File map

| File                                                         | Responsibility                                                                                               | Task |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ---- |
| `src/core/types.ts`                                          | `CreditProvider`, `ProviderWatch` (interface only)                                                           | 1    |
| `src/core/credit-alerts.ts` (new)                            | provider table, classifiers, copy, de-dup, `sendAlert`, `makeProviderWatch`; `checkBalances` added in Task 4 | 1, 4 |
| `src/adapters/ai/openrouter.ts`                              | `watch` on `ChatCompletionArgs`; report success and thrown errors                                            | 2    |
| `src/adapters/ai/replicate.ts`                               | `watch` on `createPrediction` args; same reporting                                                           | 2    |
| `src/app.ts`                                                 | guarded `waitUntil` read; watch built in `handleEvent`; `logEnvInvalid` exported                             | 3, 4 |
| `src/core/orchestrator.ts`                                   | `OrchestratorContext.watch`                                                                                  | 3    |
| `src/core/narrative.ts`, `src/core/tracking.ts`              | `watch` threaded to `chatCompletion`                                                                         | 3    |
| `src/core/commands/{ai,camp,brief,post,postimg}.ts`          | pass `ctx.watch` to the adapter or narrative                                                                 | 3    |
| `src/index.ts`                                               | `scheduled` export                                                                                           | 4    |
| `wrangler.toml`                                              | production cron                                                                                              | 4    |
| `tests/helpers/exec-ctx.ts`                                  | receiver-checking `waitUntil`                                                                                | 3    |
| `tests/fixtures/openrouter/key-{low,ok,uncapped}.json` (new) | redacted `/key` fixtures                                                                                     | 4    |
| `docs/credit-alerts.md` (new), `docs/PRD.md`, `AGENTS.md`    | operator doc, PRD updates, D14, architecture tree                                                            | 5    |

---

### Task 1: Core alert module (delivery path)

**Files:**

- Modify: `src/core/types.ts` (append after `OrchestrateResult`, at the end of the file)
- Create: `src/core/credit-alerts.ts`
- Test: `tests/credit-alerts.test.ts` (new)

**Interfaces:**

- Consumes:
  - `LLMError` (`src/adapters/ai/openrouter.ts:47`)
  - `ImageGenError` (`src/adapters/ai/replicate.ts:32`, with `status` and `providerResponse?`)
  - `sendReply(imei, messages, env, opts?)` (`src/adapters/outbound/garmin-ipc-inbound.ts:75`)
  - `sendEmail({ to, subject, body, env })` (`src/adapters/mail/resend.ts:47`)
  - `resolve(env, alias): string[]` (`src/core/addressbook.ts`; throws on an unknown alias)
  - `log` (`src/adapters/logging/worker-logs.ts`)
- Produces, in `src/core/types.ts`:

  ```ts
  /** A provider whose prepaid credit TrailScribe watches (#272). */
  export type CreditProvider = "openrouter" | "replicate";
  /** Call-time observer an adapter notifies (#272). Implemented in core/credit-alerts.ts. */
  export interface ProviderWatch {
    /** The adapter is about to throw `err` from a call to `provider`; the watch classifies it. */
    creditError(provider: CreditProvider, err: unknown): void;
    /** A call to `provider` succeeded. */
    success(provider: CreditProvider): void;
  }
  ```

  This is how the plan reads spec §5 and §6.2.4. Classifiers live in `credit-alerts.ts`, so the adapter hands over the error it is about to throw. The watch classifies it with the provider table, does nothing on `null`, and the raised alert carries the kind.

- Produces, in `src/core/credit-alerts.ts`:
  - `export const LOW_WATER_USD = 5`
  - `export const ALERT_TTL_SECONDS = 604800`
  - `export const CREDIT_DOC_URL = "https://github.com/brockamer/trailscribe/blob/main/docs/credit-alerts.md"`
  - `export type CallTimeKind = "refusal" | "warning"`
  - `export type CreditAlert = { provider: "openrouter"; kind: "low"; remainingUsd: number } | { provider: "openrouter"; kind: "refusal"; status: number } | { provider: "replicate"; kind: "warning" } | { provider: "replicate"; kind: "refusal" }`
  - `export const CREDIT_PROVIDERS: Record<CreditProvider, { displayName: string; topUpUrl: string; stops: string; classify(err: unknown): CallTimeKind | null }>`, with these entries:
    - `openrouter`: `"OpenRouter"`, `"https://openrouter.ai/settings/credits"`, `"every command that writes with AI"`, `classifyOpenRouter`
    - `replicate`: `"Replicate"`, `"https://replicate.com/account/billing"`, `"the image in !postimg"`, `classifyReplicate`
  - `export function classifyOpenRouter(err: unknown): "refusal" | null`
  - `export function classifyReplicate(err: unknown): CallTimeKind | null`
  - `export function alertCopy(alert: CreditAlert): { sms: string; subject: string; body: string }`
  - `export async function sendAlert(env: Env, alert: CreditAlert): Promise<void>`
  - `export async function raiseCreditAlert(env: Env, alert: Exclude<CreditAlert, { kind: "low" }>): Promise<void>`. Spec §6.1 first named it `raiseCreditRefusal`; it covers refusals and warnings.
  - `export async function clearCreditRefusal(env: Env, provider: CreditProvider): Promise<void>`
  - `export function makeProviderWatch(env: Env, waitUntil: (p: Promise<unknown>) => void): ProviderWatch`

Approved copy (spec §6.5), verbatim. `<n>` is the amount, floored to cents, clamped at 0, and written with two decimals. `<doc>` is `CREDIT_DOC_URL`. Email paragraphs are joined with one blank line (`"\n\n"`), with no trailing newline.

| Alert                | `sms`                                                                                                                                             | `subject`                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| openrouter / low     | `TrailScribe alert: OpenRouter credit low, $<n> left on the key (alert under $5). Posts and AI replies stop at $0. Top up at openrouter.ai`       | `TrailScribe: OpenRouter credit low ($<n> left)`       |
| openrouter / refusal | `TrailScribe alert: OpenRouter refused a request for credit. AI replies and posts fail until you add credit at openrouter.ai`                     | `TrailScribe: OpenRouter refused a request for credit` |
| replicate / warning  | `TrailScribe alert: Replicate credit is under $10, so image requests are rate-limited. Top up at replicate.com before !postimg loses its images.` | `TrailScribe: Replicate credit is under $10`           |
| replicate / refusal  | `TrailScribe alert: Replicate refused an image for credit. !postimg posts text only until you add credit at replicate.com`                        | `TrailScribe: Replicate refused an image for credit`   |

Email bodies:

```
[openrouter / low]
The OpenRouter key that TrailScribe uses has $<n> left under its limit. TrailScribe alerts when it falls under $5.

What stops at $0: every command that writes with AI. !post, !postimg and track posts fail with an error reply and publish nothing; !ai, !camp and !brief answer with an error.

What to do: raise the key's limit at https://openrouter.ai/settings/keys, or add credit at https://openrouter.ai/settings/credits.

You will not get this alert again until the balance goes back to $5 or more and then falls under it again. TrailScribe checks every 6 hours.

More: <doc>

[openrouter / refusal]  (<status> is alert.status)
OpenRouter refused a TrailScribe request because the account or the key is out of credit (HTTP <status>).

What fails now: every command that writes with AI. !post, !postimg and track posts fail with an error reply and publish nothing; !ai, !camp and !brief answer with an error.

What to do: add credit at https://openrouter.ai/settings/credits, or raise the key's limit at https://openrouter.ai/settings/keys. Then send the command again.

You will not get this alert again until an OpenRouter request succeeds, or for 7 days.

More: <doc>

[replicate / warning]
Replicate limited an image request because the account has less than $10 in credit. Images still work for now, but at a reduced rate.

What fails at $0: the image in !postimg. The post is still published, text only.

What to do: add credit at https://replicate.com/account/billing.

You will not get this alert again for 7 days.

More: <doc>

[replicate / refusal]
Replicate refused a TrailScribe image request because the account is out of credit (HTTP 402).

What fails now: the image in !postimg. Each post is still published, text only, with "(no image — retry !postimg)".

What to do: add credit at https://replicate.com/account/billing. Then send !postimg again.

You will not get this alert again until an image succeeds, or for 7 days.

More: <doc>
```

Test setup for `tests/credit-alerts.test.ts`:

- Do not mock modules. Route `globalThis.fetch` and restore it in `afterEach`, using the `makeFetchRouter` pattern from `tests/p2-07-ai.test.ts`:
  - Requests to host `ipcinbound.inreachapp.com` answer 200 `{"count":1}`, unless a test says otherwise. Read `Messages[0].Recipients[0]` and `Messages[0].Message` from the JSON body.
  - Requests to `https://api.resend.com/emails` answer 200 `{"id":"email_test"}`.
- Spy on `console.log` and `console.error`, and parse logged lines as in `tests/replicate-callback.test.ts` `loggedLines()`.
- `prodEnv()` is `makeTestEnv({ TRAILSCRIBE_ENV: "production", IMEI_ALLOWLIST: "123456789012345,999999999999999", ADDRESS_BOOK_JSON: JSON.stringify({ aliases: { alerts: "operator@example.com" } }) })`.
- Error bodies are inline constants with a comment saying they follow the documented shapes and that the messages are synthetic:
  - OpenRouter: `{"error":{"code":N,"message":"…"}}`, which the adapter turns into `LLMError` message `HTTP N: <message>`.
  - Replicate: problem details `{"title":…,"detail":…,"status":N}`. The 429 credit `detail` is the recorded sentence from spec §3: `Your rate limit for creating predictions is reduced to 60 requests per minute with a burst of 5 requests while you have less than $10.0 in credit.`
  - Pass the body as `providerResponse: JSON.stringify(body)` and the message as `"Replicate prediction failed: HTTP N"`.

- [ ] **Step 1: Write the failing tests**

```ts
describe("classifiers", () => {
  test("classifyOpenRouter: 402 is a refusal", () =>
    expect(
      classifyOpenRouter(new LLMError({ status: 402, message: "HTTP 402: Insufficient credits" })),
    ).toBe("refusal"));
  test("classifyOpenRouter: 403 with credit, budget or limit wording is a refusal", () => {
    for (const m of [
      "HTTP 403: Key limit exceeded",
      "HTTP 403: Budget exceeded",
      "HTTP 403: Insufficient credits",
    ])
      expect(classifyOpenRouter(new LLMError({ status: 403, message: m }))).toBe("refusal");
  });
  test("classifyOpenRouter: other errors are null", () => {
    // 403 "HTTP 403: Input flagged by moderation"; LLMError 400, 401, 429, 500, 0;
    // ImageGenError 402; plain Error("402") -> each toBeNull()
  });
  test("classifyReplicate: 402 is a refusal" /* ImageGenError status 402 -> "refusal" */);
  test("classifyReplicate: 429 with the recorded credit text is a warning" /* -> "warning" */);
  test(
    "classifyReplicate: a 429 without credit wording is null",
    /* detail "Request was throttled. Expected available in 1 second." -> null */
  );
  test(
    "classifyReplicate: other errors are null" /* ImageGenError 500 and 0; LLMError 402 -> null */,
  );
});

describe("alertCopy", () => {
  test("openrouter low: exact text", () => {
    const c = alertCopy({ provider: "openrouter", kind: "low", remainingUsd: 3.21 });
    expect(c.sms).toBe(LOW_SMS_AT_3_21); // the table text with $3.21
    expect(c.sms).toHaveLength(138);
    expect(c.subject).toBe("TrailScribe: OpenRouter credit low ($3.21 left)");
    expect(c.body).toBe(LOW_BODY_AT_3_21); // the email above, $3.21, doc link
  });
  // Same exact-text tests for openrouter refusal (status 402; sms length 123; body says "(HTTP 402)"),
  // replicate warning (143) and replicate refusal (120).
  test(
    "openrouter refusal body carries the status" /* status 403 -> body contains "(HTTP 403)." */,
  );
  test("every inReach text fits one page with a worst-case amount", () => {
    for (const r of [4.99, 4.999, 0, -3.5, 3.21])
      expect(
        alertCopy({ provider: "openrouter", kind: "low", remainingUsd: r }).sms.length,
      ).toBeLessThanOrEqual(160);
  });
  test("the amount is floored to cents and never negative", () => {
    expect(alertCopy({ provider: "openrouter", kind: "low", remainingUsd: 4.996 }).sms).toContain(
      "$4.99 left",
    );
    expect(alertCopy({ provider: "openrouter", kind: "low", remainingUsd: -0.42 }).sms).toContain(
      "$0.00 left",
    );
  });
});

describe("sendAlert", () => {
  test("production: one email to the alerts alias and one inReach message per allowlisted IMEI", async () => {
    await sendAlert(prodEnv(), { provider: "openrouter", kind: "refusal", status: 402 });
    // Resend: exactly 1 request; body.to === "operator@example.com", subject and text === alertCopy(...)
    // IPC: exactly 2 requests; recipients ["123456789012345","999999999999999"] in any order; Message === sms
    // log: credit_alert_sent { provider: "openrouter", kind: "refusal", channels: ["email", "inreach"] }
  });
  test(
    "allowlist spaces and a trailing comma: one send per real IMEI",
    /* IMEI_ALLOWLIST " 123456789012345 , 999999999999999," -> 2 IPC requests, none with an empty recipient */
  );
  test(
    "missing alerts alias: no email, credit_alert_no_email, inReach still sent",
    /* ADDRESS_BOOK_JSON "" and '{"aliases":{"home":"home@example.com"}}' */
  );
  test(
    "one failing IMEI does not stop the others" /* IPC answers 422 for 999999999999999:
     123456789012345 still sent; credit_alert_send_failed { channel: "inreach", imei: "999999999999999" } */,
  );
  test(
    "email failure: resolves, logs credit_alert_send_failed, inReach still sent",
    /* Resend 401 -> credit_alert_send_failed { channel: "email" }; 2 IPC requests */
  );
  test(
    "never throws when both channels fail",
    /* IPC 422 for all, Resend 401 -> await expect(sendAlert(...)).resolves.toBeUndefined() */
  );
  test("staging, development and test send nothing and log credit_alert_suppressed", async () => {
    for (const e of ["staging", "development", "test"]) {
      /* fetch never called;
       log credit_alert_suppressed { provider, kind, text: sms }; no credit_alert_sent */
    }
  });
  test(
    "dry-run: no request to the IPC host" /* production + IPC_INBOUND_DRY_RUN "true":
     0 IPC-host requests; ipc_inbound_dry_run logged twice; Resend still called once */,
  );
});

describe("de-duplication", () => {
  test("a refusal sets alert:credit-refused:<provider> for 7 days, then mutes", async () => {
    // putSpy = vi.spyOn(env.TS_CACHE, "put")
    // 1st raiseCreditAlert(openrouter refusal): putSpy called with
    //   ("alert:credit-refused:openrouter", expect.any(String), { expirationTtl: 604800 }); 2 IPC requests
    // 2nd: credit_alert_muted logged; still 2 IPC requests
  });
  test(
    "a success clears the refusal mute",
    /* raise, clearCreditRefusal(env, "openrouter"), raise -> 4 IPC requests; key deleted by the clear */
  );
  test(
    "a warning mutes for 7 days and a success does not clear it",
    /* put("alert:credit-warned:replicate", …, { expirationTtl: 604800 }); clearCreditRefusal(env, "replicate");
       2nd warning muted; key still present */
  );
  test(
    "refusal and warning mutes are independent",
    /* replicate warning, then replicate refusal -> both send */
  );
  test(
    "the key is written before sending, so a refusal during the send is muted",
    /* hold the IPC responses on a deferred; start raise 1 without awaiting it;
       vi.waitFor(key present); raise 2 -> credit_alert_muted; release; total 2 IPC requests */
  );
  test(
    "outside production the keys are still written",
    /* staging: raise -> key present + credit_alert_suppressed; 2nd raise -> credit_alert_muted */
  );
  test(
    "a KV failure inside the raise resolves and sends nothing",
    /* vi.spyOn(env.TS_CACHE, "put").mockRejectedValueOnce(new Error("KV 429")) -> resolves;
       credit_alert_send_failed { channel: "kv" }; 0 fetches */
  );
});

describe("makeProviderWatch", () => {
  test(
    "creditError with a credit error schedules one task and returns undefined" /* waitUntil spy called once;
     return value undefined; after awaiting the task, 2 IPC requests (production) */,
  );
  test(
    "creditError with an unclassified error schedules nothing" /* LLMError 500 -> waitUntil not called */,
  );
  test(
    "success schedules the refusal clear" /* seed alert:credit-refused:openrouter; success("openrouter");
     waitUntil called once; after awaiting, key absent */,
  );
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm test tests/credit-alerts.test.ts`
Expected: FAIL with `Failed to resolve import "../src/core/credit-alerts.js"`.

- [ ] **Step 3: Implement the types and the module**

Add the two types to `src/core/types.ts` exactly as in Interfaces, then implement `src/core/credit-alerts.ts` with the signatures above:

- `classifyOpenRouter`: `"refusal"` when `err instanceof LLMError` and either `status === 402`, or `status === 403` and the message matches `/credit|budget|limit/i`. Otherwise `null`.
- `classifyReplicate`:
  - `"refusal"` for an `ImageGenError` with `status === 402`.
  - `"warning"` for `status === 429` when `message` or `providerResponse` contains `credit` (case-insensitive).
  - Otherwise `null`.
- `raiseCreditAlert`:
  1. Read the kind's key.
  2. If the key is present, log `credit_alert_muted` (provider, kind) and stop.
  3. Otherwise `put` the key (value `String(Date.now())`, TTL `ALERT_TTL_SECONDS`), then `await sendAlert`.
  4. Wrap the KV work in try/catch. On failure, log `credit_alert_send_failed` with `channel: "kv"` and send nothing. A failed write must not become a stream of alerts.
- `clearCreditRefusal`: `get`, then `delete` if present. Same try/catch.
- `sendAlert`:
  1. Outside production, log `credit_alert_suppressed` and return.
  2. Otherwise `Promise.allSettled` over the email sends and the per-IMEI `sendReply` calls.
  3. Log each rejection as `credit_alert_send_failed`.
  4. Log once `credit_alert_sent` with `channels`, the channels that delivered at least one message. For a low alert, also log `remaining`.
- `makeProviderWatch`:
  - `creditError` classifies with `CREDIT_PROVIDERS[provider].classify`. On a kind, it builds the alert: an OpenRouter refusal takes `status` from the `LLMError`. Then it calls `waitUntil(raiseCreditAlert(env, alert))`.
  - `success` calls `waitUntil(clearCreditRefusal(env, provider))`.
  - Neither method throws.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `pnpm test tests/credit-alerts.test.ts`
Expected: PASS.

- [ ] **Step 5: Gates**

Run: `pnpm format src/core/types.ts src/core/credit-alerts.ts tests/credit-alerts.test.ts && pnpm typecheck && pnpm lint && pnpm test && pnpm format:check`
Expected: every command exits 0, and the full suite is green.

- [ ] **Step 6: Commit (controller)**

```bash
git add src/core/types.ts src/core/credit-alerts.ts tests/credit-alerts.test.ts
git commit -m "feat(alerts): provider-credit alert core — classifiers, de-dup, sendAlert (#272)"
```

---

### Task 2: Adapter hooks

**Files:**

- Modify: `src/adapters/ai/openrouter.ts:57-64` (`ChatCompletionArgs`) and `:83-91` (`chatCompletion`)
- Modify: `src/adapters/ai/replicate.ts:59-116` (`createPrediction`)
- Test: `tests/openrouter.test.ts`, `tests/replicate.test.ts` (add a `describe("provider watch (#272)")` to each)

**Interfaces:**

- Consumes: `ProviderWatch` and `CreditProvider` (type-only imports from `src/core/types.ts`, Task 1).
- Produces:
  - `ChatCompletionArgs.watch?: ProviderWatch`. The current shape is `{ req; env; label?; delay? }` at `openrouter.ts:57`.
  - `createPrediction(args: { prompt; resolution?; aspectRatio?; webhookUrl; env; fetchImpl?; watch?: ProviderWatch })`. The current args object is at `replicate.ts:59-66`. The return type `Promise<{ id: string; status: string }>` does not change.

Tests use a recording fake: `const watch = { creditError: vi.fn(), success: vi.fn() }`. No alert code is involved.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/openrouter.test.ts
test("a 402 goes to watch.creditError and the same error is rethrown", async () => {
  fetchSpy.mockResolvedValueOnce(
    new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }), {
      status: 402,
    }),
  );
  const err = await chatCompletion({ req, env, watch }).catch((e) => e);
  expect(err).toBeInstanceOf(LLMError);
  expect(err.status).toBe(402);
  expect(watch.creditError).toHaveBeenCalledWith("openrouter", err);
  expect(watch.success).not.toHaveBeenCalled();
});
test(
  "watch.success is called once after a 200, including a content_filter retry",
  /* one 200 -> success x1; filtered 200 then 200 -> success x1, creditError x0 */
);
test(
  "a throwing watch changes neither result nor error",
  /* methods throw Error("watch broke"): a 200 still resolves to the response;
     a 402 still rejects with the LLMError (status 402), not "watch broke" */
);

// tests/replicate.test.ts
test(
  "a 402 goes to watch.creditError and the same ImageGenError is rethrown",
  /* status 402, providerResponse contains the body; creditError("replicate", err) */
);
test("a 429 credit warning is reported" /* creditError called with ImageGenError status 429 */);
test(
  "watch.success is called once after a created prediction",
  /* 201 { id: "p1", status: "starting" } -> success("replicate") x1 */
);
test("a throwing watch changes neither result nor error" /* as for OpenRouter */);
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm test tests/openrouter.test.ts tests/replicate.test.ts`
Expected: FAIL, because `creditError` and `success` are called 0 times.

- [ ] **Step 3: Implement the hooks**

- In `chatCompletion`, wrap the existing body. After it resolves, call `args.watch?.success("openrouter")` once. On any thrown error, call `args.watch?.creditError("openrouter", err)` and rethrow the same error.
- Do the same in `createPrediction` with `"replicate"`.
- Put each watch call in its own `try {} catch {}` so a faulty watch can never change the adapter's outcome.
- Add JSDoc for `watch`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `pnpm test tests/openrouter.test.ts tests/replicate.test.ts`
Expected: PASS. The existing tests in both files still pass unchanged.

- [ ] **Step 5: Gates**

Run: `pnpm format src/adapters/ai/openrouter.ts src/adapters/ai/replicate.ts tests/openrouter.test.ts tests/replicate.test.ts && pnpm typecheck && pnpm lint && pnpm test && pnpm format:check`
Expected: every command exits 0.

- [ ] **Step 6: Commit (controller)**

```bash
git add src/adapters/ai/openrouter.ts src/adapters/ai/replicate.ts tests/openrouter.test.ts tests/replicate.test.ts
git commit -m "feat(alerts): optional provider watch on chatCompletion and createPrediction (#272)"
```

---

### Task 3: Thread the watch through the request (delivery path)

**Files:**

- Modify `src/app.ts`:
  - The `/garmin/ipc` handler (`:132-203`).
  - The `handleEvent` call (`:199`).
  - The `handleEvent` signature (`:222-227`). It is currently `handleEvent(incoming: GarminEvent, env: Env, allow: Set<string>, origin: string): Promise<void>`.
  - The `handleStopTrack` call (`:349`).
  - The orchestrate context (`:452-461`).
- Modify `src/core/orchestrator.ts:17-37` (`OrchestratorContext`).
- Modify `src/core/narrative.ts`:
  - `NarrativeInput` (`:23-55`), `RunNarrativeCallOpts` (`:144-153`), the `chatCompletion` call (`:166-179`).
  - `generateNarrative` (`:242`), `TrackNarrativeInput` (`:313-322`), `generateTrackNarrative` (`:367`).
- Modify `src/core/tracking.ts`:
  - The `handleStopTrack` signature (`:196-200`). It is currently `(event: GarminEvent, env: Env, idemKey: string): Promise<void>`.
  - The `generateTrackNarrative` call (`:417-424`).
- Modify the command call sites:
  - `src/core/commands/ai.ts:65`
  - `src/core/commands/camp.ts:63`
  - `src/core/commands/brief.ts:74`
  - `src/core/commands/post.ts:99`
  - `src/core/commands/postimg.ts:100` and `:159`
- Modify `tests/helpers/exec-ctx.ts`: make `waitUntil` refuse a foreign `this`, mirroring `makeMemKV`'s `assertReceiver`.
- Tests:
  - Create `tests/credit-alerts-wiring.test.ts`.
  - Modify `tests/app.test.ts` (Stop Track routing) and `tests/tracking.test.ts` (end-to-end `describe`).
  - `src/replicate-callback.ts` and its tests do not change.

**Interfaces:**

- Consumes: `makeProviderWatch(env, waitUntil)` from Task 1; `watch` on `chatCompletion` and `createPrediction` from Task 2.
- Produces:
  - `OrchestratorContext.watch?: ProviderWatch`
  - `NarrativeInput.watch?: ProviderWatch`
  - `TrackNarrativeInput.watch?: ProviderWatch`
  - `handleStopTrack(event, env, idemKey, watch?: ProviderWatch): Promise<void>`
  - `handleEvent(incoming, env, allow, origin, waitUntil?: (p: Promise<unknown>) => void)` (private)
  - Private `requestWaitUntil(c): ((p: Promise<unknown>) => void) | undefined`. It reads `c.executionCtx` inside try/catch, because Hono 4.12's getter throws "This context has no ExecutionContext". It returns `(p) => ctx.waitUntil(p)`. It is read once, before the event loop.
  - With no execution context (most existing tests), no watch is built and behaviour is identical to today.

Effect on existing tests: `tests/p2-18-postimg.test.ts` posts `/garmin/ipc` with `makeExecCtx()`, so a watch is now built there. Its successes schedule a `TS_CACHE` read only (env `test`, nothing sent). No other existing test passes a context to `/garmin/ipc`.

- [ ] **Step 1: Write the failing tests**

`tests/credit-alerts-wiring.test.ts` has two groups.

Route-level group:

- Mock `garmin-ipc-inbound` as `{ sendReply: vi.fn() }`.
- Mock `../src/core/orchestrator.js` with `async (orig) => ({ ...actual, orchestrate: vi.fn(actual.orchestrate) })`.
- Route `globalThis.fetch`:
  - OpenRouter `/chat/completions` answers 402 `{"error":{"code":402,"message":"Insufficient credits"}}`.
  - Resend answers 200.
- Use `prodEnv()` as in Task 1. The events are `!ai` free text from IMEI `123456789012345`.

```ts
test("the webhook answers before a hanging alert send", async () => {
  sendReplyMock.mockImplementation(async (_imei, msgs) =>
    msgs[0].startsWith("TrailScribe alert:") ? new Promise(() => {}) : { count: 1 },
  );
  // Resend route returns new Promise(() => {}) (never settles)
  const exec = makeExecCtx(); // not drained
  const res = await Promise.race([
    postIpc(aiEvent, exec.ctx),
    timeout(2000, "route waited for the alert"),
  ]);
  expect(res.status).toBe(200);
  await vi.waitFor(() =>
    expect(sendReplyMock).toHaveBeenCalledWith(
      "123456789012345",
      [OR_REFUSAL_SMS],
      expect.anything(),
    ),
  );
});
test("production 402 on !ai: usual error reply now, one alert per IMEI and one email after drain, muted on repeat", async () => {
  // reply: sendReply("123456789012345", [startsWith "AI failed: HTTP 402"])
  // after exec.drain(): sendReply with [OR_REFUSAL_SMS] to both IMEIs;
  //   Resend once with subject "TrailScribe: OpenRouter refused a request for credit"
  // 2nd !ai (new timeStamp), drained -> no further alert sends; credit_alert_muted logged
});
test(
  "with an execution context orchestrate gets a watch; without one it gets none",
  /* orchestrate mock.calls[0][1].watch has creditError and success functions; with no ctx -> undefined */
);
```

Call-site group: handlers are called directly with `ctx = { env, imei: "123456789012345", idemKey: "k", origin: "https://worker.example", watch }`, where `watch = { creditError: vi.fn(), success: vi.fn() }`. Spy with `vi.spyOn` on the module namespaces, and run `vi.restoreAllMocks()` in `afterEach`.

```ts
test(
  "!ai passes ctx.watch to chatCompletion" /* spy rejects LLMError 402; spy.mock.calls[0][0].watch toBe(watch) */,
);
test("!camp passes ctx.watch to chatCompletion" /* same */);
test("!brief passes ctx.watch to chatCompletion" /* seed one entry with appendEntry first */);
test(
  "!post passes ctx.watch to generateNarrative" /* note "n", no GPS; generateNarrative spy rejects */,
);
test("!postimg passes ctx.watch to generateNarrative" /* caption "c" */);
test(
  "!postimg passes ctx.watch to createPrediction",
  /* generateNarrative resolves { title:"T", haiku:"a\nb\nc", body:"B", usage:{prompt_tokens:1,completion_tokens:1} };
     createPrediction spy rejects ImageGenError 402; publishPost resolves { url, path, sha } */
);
test(
  "generateNarrative and generateTrackNarrative pass watch to chatCompletion",
  /* each: chatCompletion spy calls[0][0].watch toBe(watch) */
);
```

`tests/app.test.ts`: `mc=12 with an execution context passes a watch to handleStopTrack`. Assert that `vi.mocked(handleStopTrack).mock.calls[0][3]` has `creditError` and `success` functions. Without a context, it is `undefined`.

`tests/tracking.test.ts` (end-to-end `describe`): `handleStopTrack passes its watch to generateTrackNarrative`. Use the under-sampled test's stubs and call `handleStopTrack(event, env, "idem-watch", watch)`. Assert `narrativeSpy.mock.calls[0][0].watch` is `watch`.

`tests/helpers/exec-ctx.ts`: calling `waitUntil` detached (`const w = ctx.waitUntil; w(p)`) throws `TypeError("Illegal invocation")`. Add this assertion in the wiring file.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm test tests/credit-alerts-wiring.test.ts tests/app.test.ts tests/tracking.test.ts`
Expected: FAIL. `watch` is `undefined` at every call site, and no alert is sent.

- [ ] **Step 3: Implement the threading**

- Add `requestWaitUntil` and the `handleEvent` parameter.
- In `handleEvent`, after the sender is resolved, build `const watch = waitUntil ? makeProviderWatch(env, waitUntil) : undefined`.
- Pass `watch` in the orchestrate context and as the 4th argument to `handleStopTrack`.
- Add the optional fields with JSDoc.
- Pass `watch: ctx.watch` at the six command call sites, `watch: opts.watch` in `runNarrativeCall`, and `watch: input.watch` from both narrative entry points.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `pnpm test tests/credit-alerts-wiring.test.ts tests/app.test.ts tests/tracking.test.ts tests/p2-18-postimg.test.ts tests/replicate-callback.test.ts`
Expected: PASS.

- [ ] **Step 5: Gates**

Run: `pnpm format src/app.ts src/core/orchestrator.ts src/core/narrative.ts src/core/tracking.ts src/core/commands tests/helpers/exec-ctx.ts tests/credit-alerts-wiring.test.ts tests/app.test.ts tests/tracking.test.ts && pnpm typecheck && pnpm lint && pnpm test && pnpm format:check`
Expected: every command exits 0.

- [ ] **Step 6: Commit (controller)**

```bash
git add src/app.ts src/core/orchestrator.ts src/core/narrative.ts src/core/tracking.ts src/core/commands/ai.ts src/core/commands/camp.ts src/core/commands/brief.ts src/core/commands/post.ts src/core/commands/postimg.ts tests/helpers/exec-ctx.ts tests/credit-alerts-wiring.test.ts tests/app.test.ts tests/tracking.test.ts
git commit -m "feat(alerts): call-time credit alerts via waitUntil on the Garmin webhook (#272)"
```

---

### Task 4: Scheduled balance check and production cron (delivery path)

**Files:**

- Modify: `src/core/credit-alerts.ts` (add `checkBalances`)
- Modify: `src/index.ts:10-14`. The current `export default { fetch(request, env, ctx) }` gains `scheduled`, plus `satisfies ExportedHandler<Env>`.
- Modify: `src/app.ts:77`. Export the existing `logEnvInvalid(path: string, problems: EnvProblem[]): void` so `index.ts` can reuse it.
- Modify: `wrangler.toml`. Add the block after the last `[[env.production.kv_namespaces]]`, before `[observability]`.
- Create: `tests/fixtures/openrouter/key-low.json`, `key-ok.json`, `key-uncapped.json`
- Test: `tests/credit-check.test.ts` (new), `tests/scheduled.test.ts` (new)

**Interfaces:**

- Consumes: from Task 1, `sendAlert`, `LOW_WATER_USD` and `CreditAlert` (`kind: "low"`). Also `checkEnv(env)` from `src/env.ts:191`.
- Produces:
  - `export async function checkBalances(env: Env, fetchImpl: typeof fetch = fetch): Promise<void>`. It never throws.
  - `scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): void`. The underscore is required by `noUnusedParameters`.

Behaviour of `checkBalances` (spec §6.3):

- Request: `GET ${LLM_BASE_URL without trailing slash}/key`, header `Authorization: Bearer ${LLM_API_KEY}`, `signal: AbortSignal.timeout(10_000)`, no retry.
- These cases log `credit_check_failed` with `status` (0 for network or timeout) and send no alert:
  - the fetch rejects
  - the status is not 200
  - the body is not JSON
  - the body has no `data` object
  - `limit_remaining` is neither a finite number nor `null`
- `limit_remaining === null`: log `credit_check_uncapped`.
- Under `LOW_WATER_USD`, key `alert:credit-low:openrouter` absent: `put` the key with no TTL, then `sendAlert({ provider: "openrouter", kind: "low", remainingUsd })`.
- Under the mark, key present: log `credit_check_ok` with `muted: true`.
- At or over the mark: delete the key if it is present, then log `credit_check_ok` with `muted: false`.

The `credit_check_ok` fields are `provider: "openrouter"`, `remaining` and `muted`.

- [ ] **Step 1: Copy the fixtures and write the failing tests**

The three redacted fixtures are already in `tests/fixtures/openrouter/` (`key-low.json`, `key-ok.json`, `key-uncapped.json`), placed and prettier-formatted by the controller. Do not edit them.

```ts
// tests/credit-check.test.ts — fetchImpl = vi.fn() returning the fixture as a 200 Response
test(
  "requests /key with the bearer key and a timeout" /* url "https://openrouter.ai/api/v1/key";
   init.headers.Authorization "Bearer sk-test-abcd"; init.signal instanceof AbortSignal; 1 call */,
);
test("low (3.21) with no key: writes it without TTL and sends the low alert", async () => {
  // putSpy called with ("alert:credit-low:openrouter", expect.any(String)); putSpy.mock.calls[0][2]?.expirationTtl undefined
  // production: IPC Message === low sms with "$3.21"; Resend subject "TrailScribe: OpenRouter credit low ($3.21 left)"
  // log credit_alert_sent { provider: "openrouter", kind: "low" }
});
test(
  "low with the key present: muted" /* no sends; credit_check_ok { remaining: 3.21, muted: true } */,
);
test(
  "ok (18.4) re-arms: deletes the key" /* key absent after; credit_check_ok { remaining: 18.4, muted: false } */,
);
test("exactly 5 re-arms" /* data.limit_remaining 5 -> key deleted, no alert */);
test("crossing sequence: low, low, ok, low sends two alerts" /* exactly 2 low alerts in total */);
test(
  "uncapped: credit_check_uncapped, no alert, key untouched" /* key-uncapped.json; seeded key still present */,
);
test(
  "non-200, network error and timeout: credit_check_failed, no alert, key untouched",
  /* 500 -> status 500; 401 -> status 401; fetchImpl rejects DOMException("…","TimeoutError") -> status 0 */
);
test(
  "malformed 200: non-JSON, no data, string limit_remaining -> credit_check_failed, key untouched",
  /* "not json"; {}; {"data":{"limit_remaining":"3"}} */
);
test(
  "staging: suppressed but the key is written",
  /* credit_alert_suppressed; key present; 0 IPC or Resend calls */
);
test(
  "never logs the API key or the response body",
  /* no logged line contains "sk-test-abcd" or "user_redacted" */
);

// tests/scheduled.test.ts — import worker from "../src/index.js"
test(
  "valid env: schedules checkBalances once" /* exec.count() === 1; after drain, 1 fetch to /key */,
);
test(
  "invalid env: logs env_invalid with path scheduled and schedules nothing",
  /* LLM_API_KEY "" -> env_invalid { path: "scheduled", variables: contains "LLM_API_KEY" }; exec.count() === 0; no fetch */
);
test("wrangler.toml declares the cron for production only", () => {
  const toml = readFileSync(resolve("wrangler.toml"), "utf8");
  expect(toml).toContain('[env.production.triggers]\ncrons = ["0 */6 * * *"]');
  expect(toml).not.toMatch(/^\[triggers\]/m);
  expect(toml).not.toMatch(/^\[env\.staging\.triggers\]/m);
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm test tests/credit-check.test.ts tests/scheduled.test.ts`
Expected: FAIL. `checkBalances` is not exported, `worker.scheduled` is undefined, and the toml assertion fails.

- [ ] **Step 3: Implement**

- Add `checkBalances` as specified above.
- Export `logEnvInvalid`.
- In `scheduled`: run `checkEnv(env)`. On failure, call `logEnvInvalid("scheduled", check.problems)` and return. Otherwise call `ctx.waitUntil(checkBalances(env))`.
- Add to `wrangler.toml`:

```toml
# Provider-credit check (#272, PRD §8 D14): production only. Wrangler does not
# inherit `triggers` into a named environment, so dev and staging have no cron.
[env.production.triggers]
crons = ["0 */6 * * *"]
```

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `pnpm test tests/credit-check.test.ts tests/scheduled.test.ts`
Expected: PASS.

- [ ] **Step 5: Check the Wrangler config**

Run: `pnpm exec wrangler deploy --env production --dry-run` and `pnpm exec wrangler deploy --env staging --dry-run`
Expected: both exit 0, with no warning that mentions `triggers`.

Optional, controller only, and only if `.dev.vars` exists: `pnpm dev --test-scheduled`, then `curl "http://localhost:8787/__scheduled?cron=0+*/6+*+*+*"`. This makes one read-only `/key` call with the dev key (spec §8). Expected log: `credit_check_ok` or `credit_check_uncapped`, and `credit_alert_suppressed` if the dev key is under $5.

- [ ] **Step 6: Gates**

Run: `pnpm format src/core/credit-alerts.ts src/index.ts src/app.ts tests/credit-check.test.ts tests/scheduled.test.ts tests/fixtures/openrouter && pnpm typecheck && pnpm lint && pnpm test && pnpm format:check`
Expected: every command exits 0.

- [ ] **Step 7: Commit (controller)**

```bash
git add src/core/credit-alerts.ts src/index.ts src/app.ts wrangler.toml tests/credit-check.test.ts tests/scheduled.test.ts tests/fixtures/openrouter/key-low.json tests/fixtures/openrouter/key-ok.json tests/fixtures/openrouter/key-uncapped.json
git commit -m "feat(alerts): 6-hourly OpenRouter /key check on a production cron (#272)"
```

---

### Task 5: Documentation

**Files:**

- Create: `docs/credit-alerts.md`
- Modify: `docs/PRD.md`:
  - header `**Updated:**` (line 5)
  - §3 layered-architecture box (`:105-114`)
  - §3 KV table `TS_CACHE` row (`:156`)
  - §4 new subsection after "Outbound: Cloudflare Worker → Garmin IPC Inbound" (before `### Retry / failure handling`, `:261`)
  - §6 Cost visibility (`:416`, the existing #272 bullet)
  - §8 (new `### Resolved 2026-12-01` after the `Resolved 2026-10-13` block, before `### Original decision text`)
- Modify: `AGENTS.md`:
  - tree `index.ts` line (`:52`)
  - new `credit-alerts.ts` line after `addressbook.ts` (`:69`)
  - `ADDRESS_BOOK_JSON` secret line (`:155`)
  - a new Ground rules bullet after the `!postimg` bullet (`:209`)

**Interfaces:** Consumes the names from Tasks 1–4: constants, KV keys, log events, cron string and doc URL. Produces no code.

- [ ] **Step 1: Write `docs/credit-alerts.md`**

The doc is for the operator. It has these sections, in order:

1. **What is watched.**
   - The OpenRouter key limit, read every 6 hours at 00, 06, 12 and 18 UTC.
   - A credit refusal by OpenRouter (402, or 403 credit/budget) or Replicate (402) during a command.
   - A Replicate under-$10 rate-limit warning (429).
2. **Who gets alerts.**
   - Email goes to the `alerts` alias in `ADDRESS_BOOK_JSON`. Without the alias there is no email, and `credit_alert_no_email` is logged.
   - inReach messages go to every IMEI in `IMEI_ALLOWLIST`. A retired device's send fails and is logged.
   - Alerts go out from production only. Elsewhere, `credit_alert_suppressed` is logged.
3. **One section per alert (four).** Each one gives the inReach text, the email subject, what it means, what stops working, where to top up (the URLs from the email copy), and when the next alert can come.
4. **Muting and re-arming.** A table of the three `TS_CACHE` keys with their TTLs and what clears each. Show how to clear a key by hand: `wrangler kv key delete <key> --binding TS_CACHE --env production`.
5. **Log events.** The events from Global Constraints, each with a one-line meaning.
6. **What is not covered.** An uncapped key, a 401 from `/key`, the account-wide balance, and the spec §2 non-goals.
7. **Local check.** The `--test-scheduled` commands from Task 4.

Use no real IMEIs, emails or balances. Use `$3.21` as the example amount. Put identifiers in code spans.

- [ ] **Step 2: Apply the PRD edits**

- Header: replace the start of the `**Updated:**` value with `2026-12-01 (provider-credit alerts, #272: §3 scheduled handler and TS_CACHE alert keys; §4 Outbound: operator alerts; §6 Cost visibility; §8 D14). Previous: 2026-11-04 (` and keep the rest of the line. Wrap `TS_CACHE` in a code span.
- §3 box: in Layer 1, after the `also POST /replicate/callback` line, add `│  also scheduled() every 6 h — provider-credit check (#272)  │`, padded to the same width as its neighbours. Check by eye that the right border lines up.
- §3 KV table: in the `TS_CACHE` row, add "provider-credit alert mutes (#272)" to Purpose, `alert:credit-low:openrouter` / `alert:credit-refused:<provider>` / `alert:credit-warned:<provider>` to Key pattern, and `alert: low none, refused/warned 7d` to TTL.
- §4: add `### Outbound: operator alerts`, one or two paragraphs:
  - the two triggers (cron and call-time)
  - the channels and recipients
  - the production-only sending rule
  - de-duplication
  - that sends run in `waitUntil`, so neither webhook answer waits
  - links to `docs/credit-alerts.md` and the spec
- §6: replace the existing `Provider-credit alerts (#272)` bullet. The new bullet says:
  - alerts track provider balances, separate from `DAILY_TOKEN_BUDGET` and ledger spend
  - each alert costs $0 on Garmin and one Resend send
  - alerts write no ledger entry
  - see `docs/credit-alerts.md`
- §8: add `### Resolved 2026-12-01` with one bullet, `**D14. Provider-credit alerts (#272, 2026-12-01).**`. It states:
  - the production-only cron `0 */6 * * *` and the new `scheduled` export
  - `GET /api/v1/key` with the existing `LLM_API_KEY`
  - the $5 constant `LOW_WATER_USD` (changed by PR)
  - the three alert kinds and their muting rules (spec Q7/F1)
  - recipients (spec Q4/F2)
  - sends from `waitUntil`, production only
  - no new env var, secret, KV namespace, service or dependency
  - a link to the spec and the operator doc
  - design approved 2026-12-01

  Every identifier goes in a code span.

- [ ] **Step 3: Apply the AGENTS.md edits**

- `index.ts` line: `# Worker entry; exports fetch + scheduled (6-hourly credit check, #272)`.
- New `credit-alerts.ts` line: `# provider-credit alerts: classify, mute in TS_CACHE, email + inReach; /key poll (#272)`.
- `ADDRESS_BOOK_JSON` line: append that the `alerts` alias receives provider-credit alert email (#272).
- New Ground rules bullet, "Provider-credit alerts are production only (#272, PRD §8 D14)". It covers:
  - the cron is in `[env.production.triggers]` only
  - staging and dev log `credit_alert_suppressed` and send nothing
  - call-time alerts leave the request through `waitUntil`
  - when an alert is missing, search `credit_alert_*` and `credit_check_*`
  - `docs/credit-alerts.md`

  Identifiers go in code spans, with no emphasis on the same line.

- [ ] **Step 4: Verify the docs**

Run: `pnpm format docs/credit-alerts.md docs/PRD.md AGENTS.md && pnpm format:check && grep -c "D14" docs/PRD.md && grep -n "credit-alerts" AGENTS.md`
Expected:

- `format:check` exits 0. If a file still fails right after the write pass, look for the emphasis-plus-underscore case and fix the source.
- The D14 count is at least 1.
- Both `AGENTS.md` lines are present.

Then run the full gates: `pnpm typecheck && pnpm lint && pnpm test`. All exit 0.

- [ ] **Step 5: Commit (controller)**

```bash
git add docs/credit-alerts.md docs/PRD.md AGENTS.md
git commit -m "docs(alerts): operator guide, PRD D14 and architecture notes for credit alerts (#272)"
```

---

### Critical Files for Implementation

- `src/core/credit-alerts.ts` (new)
- `src/app.ts`
- `src/adapters/ai/openrouter.ts`
- `src/core/narrative.ts`
- `src/index.ts`

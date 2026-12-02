import { LLMError } from "../adapters/ai/openrouter.js";
import { ImageGenError } from "../adapters/ai/replicate.js";
import { log } from "../adapters/logging/worker-logs.js";
import { sendEmail } from "../adapters/mail/resend.js";
import { sendReply } from "../adapters/outbound/garmin-ipc-inbound.js";
import type { Env } from "../env.js";
import { resolve } from "./addressbook.js";
import type { CreditProvider, ProviderWatch } from "./types.js";

/** An OpenRouter key alerts when its remaining credit falls under this many USD. */
export const LOW_WATER_USD = 5;
/** De-duplication window for refusal and warning alerts: 7 days. */
export const ALERT_TTL_SECONDS = 604800;
/** Operator-facing explanation linked from every alert email. */
export const CREDIT_DOC_URL =
  "https://github.com/brockamer/trailscribe/blob/main/docs/credit-alerts.md";

/** What a failed provider call tells us about credit. */
export type CallTimeKind = "refusal" | "warning";

/** One alert to the operator. */
export type CreditAlert =
  | { provider: "openrouter"; kind: "low"; remainingUsd: number }
  | { provider: "openrouter"; kind: "refusal"; status: number }
  | { provider: "replicate"; kind: "warning" }
  | { provider: "replicate"; kind: "refusal" };

/**
 * Classify an OpenRouter error: a refusal when the account or key is out of
 * credit (402, or 403 whose message mentions credit, budget or limit).
 */
export function classifyOpenRouter(err: unknown): "refusal" | null {
  if (!(err instanceof LLMError)) return null;
  if (err.status === 402) return "refusal";
  if (err.status === 403 && /credit|budget|limit/i.test(err.message)) return "refusal";
  return null;
}

/**
 * Classify a Replicate error: 402 is a refusal; a 429 that mentions credit is
 * the low-credit rate-limit warning.
 */
export function classifyReplicate(err: unknown): CallTimeKind | null {
  if (!(err instanceof ImageGenError)) return null;
  if (err.status === 402) return "refusal";
  if (err.status === 429 && /credit/i.test(`${err.message} ${err.providerResponse ?? ""}`)) {
    return "warning";
  }
  return null;
}

/** Per-provider facts and classifier. */
export const CREDIT_PROVIDERS: Record<
  CreditProvider,
  {
    displayName: string;
    topUpUrl: string;
    stops: string;
    classify(err: unknown): CallTimeKind | null;
  }
> = {
  openrouter: {
    displayName: "OpenRouter",
    topUpUrl: "https://openrouter.ai/settings/credits",
    stops: "every command that writes with AI",
    classify: classifyOpenRouter,
  },
  replicate: {
    displayName: "Replicate",
    topUpUrl: "https://replicate.com/account/billing",
    stops: "the image in !postimg",
    classify: classifyReplicate,
  },
};

/** Dollars floored to cents, clamped at 0, two decimals. */
function usd(n: number): string {
  const cents = Math.floor(Math.max(0, Number.isFinite(n) ? n : 0) * 100 + 1e-9);
  return (cents / 100).toFixed(2);
}

const OPENROUTER_FAILS =
  "every command that writes with AI. !post, !postimg and track posts fail with an error reply and publish nothing; !ai, !camp and !brief answer with an error.";

/** The approved inReach text, email subject and email body for an alert. */
export function alertCopy(alert: CreditAlert): { sms: string; subject: string; body: string } {
  const more = `More: ${CREDIT_DOC_URL}`;
  const join = (...p: string[]) => p.join("\n\n");
  if (alert.provider === "openrouter" && alert.kind === "low") {
    // A low alert fires below the line, so never display the line itself.
    const n = usd(Math.min(alert.remainingUsd, LOW_WATER_USD - 0.01));
    return {
      sms: `TrailScribe alert: OpenRouter credit low, $${n} left on the key (alert under $5). Posts and AI replies stop at $0. Top up at openrouter.ai`,
      subject: `TrailScribe: OpenRouter credit low ($${n} left)`,
      body: join(
        `The OpenRouter key that TrailScribe uses has $${n} left under its limit. TrailScribe alerts when it falls under $5.`,
        `What stops at $0: ${OPENROUTER_FAILS}`,
        "What to do: raise the key's limit at https://openrouter.ai/settings/keys, or add credit at https://openrouter.ai/settings/credits.",
        "You will not get this alert again until the balance goes back to $5 or more and then falls under it again. TrailScribe checks every 6 hours.",
        more,
      ),
    };
  }
  if (alert.provider === "openrouter") {
    return {
      sms: "TrailScribe alert: OpenRouter refused a request for credit. AI replies and posts fail until you add credit at openrouter.ai",
      subject: "TrailScribe: OpenRouter refused a request for credit",
      body: join(
        `OpenRouter refused a TrailScribe request because the account or the key is out of credit (HTTP ${alert.status}).`,
        `What fails now: ${OPENROUTER_FAILS}`,
        "What to do: add credit at https://openrouter.ai/settings/credits, or raise the key's limit at https://openrouter.ai/settings/keys. Then send the command again.",
        "You will not get this alert again until an OpenRouter request succeeds, or for 7 days.",
        more,
      ),
    };
  }
  if (alert.kind === "warning") {
    return {
      sms: "TrailScribe alert: Replicate credit is under $10, so image requests are rate-limited. Top up at replicate.com before !postimg loses its images.",
      subject: "TrailScribe: Replicate credit is under $10",
      body: join(
        "Replicate limited an image request because the account has less than $10 in credit. Images still work for now, but at a reduced rate.",
        "What fails at $0: the image in !postimg. The post is still published, text only.",
        "What to do: add credit at https://replicate.com/account/billing.",
        "You will not get this alert again for 7 days.",
        more,
      ),
    };
  }
  return {
    sms: "TrailScribe alert: Replicate refused an image for credit. !postimg posts text only until you add credit at replicate.com",
    subject: "TrailScribe: Replicate refused an image for credit",
    body: join(
      "Replicate refused a TrailScribe image request because the account is out of credit (HTTP 402).",
      'What fails now: the image in !postimg. Each post is still published, text only, with "(no image — retry !postimg)".',
      "What to do: add credit at https://replicate.com/account/billing. Then send !postimg again.",
      "You will not get this alert again until an image succeeds, or for 7 days.",
      more,
    ),
  };
}

function allowlistedImeis(env: Env): string[] {
  return env.IMEI_ALLOWLIST.split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function alertEmails(env: Env): string[] {
  try {
    return resolve(env, "alerts");
  } catch {
    return [];
  }
}

/** A channel an alert can be delivered on. */
export type Channel = "email" | "inreach";

type Delivery = { channel: Channel; imei?: string; task: Promise<unknown> };

function startDeliveries(env: Env, copy: ReturnType<typeof alertCopy>, to: string[]): Delivery[] {
  const out: Delivery[] = to.map((addr) => ({
    channel: "email",
    task: sendEmail({ to: addr, subject: copy.subject, body: copy.body, env }),
  }));
  for (const imei of allowlistedImeis(env)) {
    out.push({ channel: "inreach", imei, task: sendReply(imei, [copy.sms], env) });
  }
  return out;
}

/**
 * Send one alert by email (the `alerts` alias) and inReach (every allowlisted
 * IMEI), in parallel. Outside production it only logs and delivers nothing.
 * Returns the channels that delivered at least once. Never throws.
 */
export async function sendAlert(env: Env, alert: CreditAlert): Promise<{ delivered: Channel[] }> {
  try {
    const copy = alertCopy(alert);
    if (env.TRAILSCRIBE_ENV !== "production") {
      log({
        event: "credit_alert_suppressed",
        level: "info",
        provider: alert.provider,
        kind: alert.kind,
        text: copy.sms,
      });
      return { delivered: [] };
    }
    const to = alertEmails(env);
    if (to.length === 0) {
      log({ event: "credit_alert_no_email", level: "warn", provider: alert.provider });
    }
    const deliveries = startDeliveries(env, copy, to);
    const results = await Promise.allSettled(deliveries.map((d) => d.task));
    const ok = new Set<Channel>();
    results.forEach((r, i) => {
      const d = deliveries[i];
      if (r.status === "fulfilled") {
        ok.add(d.channel);
        return;
      }
      log({
        event: "credit_alert_send_failed",
        level: "error",
        provider: alert.provider,
        kind: alert.kind,
        channel: d.channel,
        imei: d.imei,
        error: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
    });
    const channels = (["email", "inreach"] as const).filter((c) => ok.has(c));
    const fields = {
      provider: alert.provider,
      kind: alert.kind,
      ...(alert.kind === "low" ? { remaining: alert.remainingUsd } : {}),
    };
    if (channels.length === 0) {
      log({ event: "credit_alert_undelivered", level: "error", ...fields });
    } else {
      log({ event: "credit_alert_sent", level: "info", ...fields, channels });
    }
    return { delivered: channels };
  } catch (e) {
    log({
      event: "credit_alert_send_failed",
      level: "error",
      provider: alert.provider,
      kind: alert.kind,
      channel: "alert",
      error: e instanceof Error ? e.message : String(e),
    });
    return { delivered: [] };
  }
}

/**
 * Raise a call-time alert (refusal or warning) once per 7 days. The mute key is
 * written before sending and deleted again in production if no channel
 * delivered, so the next event retries. Never throws.
 */
export async function raiseCreditAlert(
  env: Env,
  alert: Exclude<CreditAlert, { kind: "low" }>,
): Promise<void> {
  const key =
    alert.kind === "refusal"
      ? `alert:credit-refused:${alert.provider}`
      : `alert:credit-warned:${alert.provider}`;
  try {
    if ((await env.TS_CACHE.get(key)) !== null) {
      log({
        event: "credit_alert_muted",
        level: "info",
        provider: alert.provider,
        kind: alert.kind,
      });
      return;
    }
    await env.TS_CACHE.put(key, String(Date.now()), { expirationTtl: ALERT_TTL_SECONDS });
  } catch (e) {
    log({
      event: "credit_alert_send_failed",
      level: "error",
      provider: alert.provider,
      kind: alert.kind,
      channel: "kv",
      error: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  const { delivered } = await sendAlert(env, alert);
  if (delivered.length === 0 && env.TRAILSCRIBE_ENV === "production") {
    try {
      await env.TS_CACHE.delete(key);
    } catch (e) {
      log({
        event: "credit_alert_send_failed",
        level: "error",
        provider: alert.provider,
        kind: alert.kind,
        channel: "kv",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

/** A success from `provider` ends its refusal mute. Warnings are not cleared. Never throws. */
export async function clearCreditRefusal(env: Env, provider: CreditProvider): Promise<void> {
  const key = `alert:credit-refused:${provider}`;
  try {
    if ((await env.TS_CACHE.get(key)) !== null) await env.TS_CACHE.delete(key);
  } catch (e) {
    log({
      event: "credit_alert_send_failed",
      level: "error",
      provider,
      kind: "refusal",
      channel: "kv",
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Build the observer an adapter notifies; work runs under `waitUntil`. Never throws. */
export function makeProviderWatch(
  env: Env,
  waitUntil: (p: Promise<unknown>) => void,
): ProviderWatch {
  return {
    creditError(provider, err) {
      try {
        const kind = CREDIT_PROVIDERS[provider].classify(err);
        if (kind === null) return;
        const alert: Exclude<CreditAlert, { kind: "low" }> | null =
          provider === "openrouter"
            ? err instanceof LLMError
              ? { provider, kind: "refusal", status: err.status }
              : null
            : { provider, kind };
        if (alert) waitUntil(raiseCreditAlert(env, alert));
      } catch {
        // an observer must never break the call it watches
      }
    },
    success(provider) {
      try {
        waitUntil(clearCreditRefusal(env, provider));
      } catch {
        // see above
      }
    },
  };
}

const LOW_KEY = "alert:credit-low:openrouter";

function checkFailed(status: number, reason: string): void {
  log({ event: "credit_check_failed", level: "warn", provider: "openrouter", status, reason });
}

/**
 * Scheduled OpenRouter balance check (#272). Reads the key's remaining limit
 * and alerts once when it falls under {@link LOW_WATER_USD}; the mute key has
 * no TTL and is deleted once the balance is back at or above the mark.
 * Never logs the API key or the response body. Never throws.
 */
export async function checkBalances(env: Env, fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    const url = `${env.LLM_BASE_URL.replace(/\/+$/, "")}/key`;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${env.LLM_API_KEY}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      checkFailed(0, e instanceof Error ? e.name : "fetch_error");
      return;
    }
    if (res.status !== 200) {
      checkFailed(res.status, "status");
      return;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      checkFailed(res.status, "not_json");
      return;
    }
    const data = (body as { data?: unknown } | null)?.data;
    if (typeof data !== "object" || data === null) {
      checkFailed(res.status, "no_data");
      return;
    }
    const remaining = (data as { limit_remaining?: unknown }).limit_remaining;
    if (remaining === null) {
      log({ event: "credit_check_uncapped", level: "info", provider: "openrouter" });
      return;
    }
    if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
      checkFailed(res.status, "bad_limit_remaining");
      return;
    }
    const muted = (await env.TS_CACHE.get(LOW_KEY)) !== null;
    if (remaining < LOW_WATER_USD) {
      if (!muted) {
        await env.TS_CACHE.put(LOW_KEY, String(Date.now()));
        const { delivered } = await sendAlert(env, {
          provider: "openrouter",
          kind: "low",
          remainingUsd: remaining,
        });
        if (delivered.length === 0 && env.TRAILSCRIBE_ENV === "production") {
          try {
            await env.TS_CACHE.delete(LOW_KEY);
          } catch (e) {
            log({
              event: "credit_alert_send_failed",
              level: "error",
              provider: "openrouter",
              kind: "low",
              channel: "kv",
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }
        return;
      }
    } else if (muted) {
      await env.TS_CACHE.delete(LOW_KEY);
    }
    log({
      event: "credit_check_ok",
      level: "info",
      provider: "openrouter",
      remaining,
      muted: remaining < LOW_WATER_USD,
    });
  } catch (e) {
    checkFailed(0, e instanceof Error ? e.name : "error");
  }
}

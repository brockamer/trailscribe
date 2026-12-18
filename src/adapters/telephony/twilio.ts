import { z } from "zod";
import type { CallConfig } from "../../core/call/config.js";
import { CallRefused } from "../../core/call/errors.js";
import { isTimeout } from "../../core/call/outcome.js";
import { destinationRefusal } from "../../core/call/policy.js";
import type { DestinationQuote } from "../../core/call/types.js";
const sidSchema = z.string().regex(/^CA[0-9a-fA-F]{32}$/);
function auth(c: CallConfig): string {
  return `Basic ${btoa(`${c.TWILIO_API_KEY_SID}:${c.TWILIO_API_KEY_SECRET}`)}`;
}
/** Twilio definitely refused a call create (HTTP 400, 401 or 403): no call exists. */
export class TwilioRejected extends Error {
  constructor(readonly status: 400 | 401 | 403) {
    super(`Twilio create rejected HTTP ${status}`);
    this.name = "TwilioRejected";
  }
}
async function request(
  url: string,
  c: CallConfig,
  init: RequestInit = {},
  rejectable = false,
): Promise<unknown> {
  try {
    const r = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(10000),
      headers: { Authorization: auth(c), ...init.headers },
    });
    if (rejectable && (r.status === 400 || r.status === 401 || r.status === 403))
      throw new TwilioRejected(r.status);
    if (!r.ok) throw new Error(`Twilio ${new URL(url).hostname} HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    if (e instanceof TwilioRejected) throw e;
    throw new Error(
      e instanceof Error && e.message.startsWith("Twilio ")
        ? e.message
        : isTimeout(e)
          ? `Twilio ${new URL(url).hostname} timeout`
          : "Twilio request failed",
      { cause: e },
    );
  }
}
/** Resolve US destination and account-specific per-minute rate without paid lookup fields. */
export async function lookupDestination(number: string, c: CallConfig): Promise<DestinationQuote> {
  const e164 = /^[2-9]\d{9}$/.test(number) ? `+1${number}` : number;
  if (!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(e164)) throw new Error("Unsupported US number");
  const refusal = destinationRefusal(e164);
  if (refusal) throw new CallRefused(refusal);
  const lookup = z
    .object({
      valid: z.literal(true),
      country_code: z.literal("US"),
      phone_number: z.literal(e164),
    })
    .safeParse(
      await request(`https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(e164)}`, c),
    );
  if (!lookup.success) throw new Error("Unsupported US number");
  const pricing = z
    .object({
      price_unit: z.literal("USD"),
      outbound_call_prices: z
        .array(z.object({ current_price: z.string().regex(/^\d+(\.\d+)?$/) }))
        .min(1),
    })
    .safeParse(
      await request(
        `https://pricing.twilio.com/v2/Voice/Numbers/${encodeURIComponent(e164)}?OriginationNumber=${encodeURIComponent(c.CALL_FROM_NUMBER)}`,
        c,
      ),
    );
  if (!pricing.success) throw new Error("Destination price unavailable");
  // Multiple routes can apply. Reserve the highest quoted rate, never the cheapest.
  const perMinuteUsd = Math.max(
    ...pricing.data.outbound_call_prices.map((p) => Number(p.current_price)),
  );
  if (!Number.isFinite(perMinuteUsd)) throw new Error("Destination price unavailable");
  return { e164, country: "US", perMinuteUsd, detectionUsd: 0.0075, verifiedAt: Date.now() };
}
/** Submit exactly one create request; the durable caller owns all recovery. */
export async function createCallOnce(
  args: { to: string; twimlUrl: string; statusUrl: string },
  c: CallConfig,
  signal: AbortSignal,
): Promise<{ sid: string }> {
  const body = new URLSearchParams({
    To: args.to,
    From: c.CALL_FROM_NUMBER,
    Url: args.twimlUrl,
    Method: "POST",
    StatusCallback: args.statusUrl,
    StatusCallbackMethod: "POST",
    // Many phones send to voicemail after ~30 s of ringing; 30 s here left no voicemail; 60 s per operator (#152, 2026-12-16).
    Timeout: "60",
    TimeLimit: "250",
    MachineDetection: "DetectMessageEnd",
    MachineDetectionTimeout: "59",
  });
  for (const event of ["initiated", "ringing", "answered", "completed"])
    body.append("StatusCallbackEvent", event);
  const data = z
    .object({ sid: sidSchema })
    .safeParse(
      await request(
        `https://api.twilio.com/2010-04-01/Accounts/${c.TWILIO_ACCOUNT_SID}/Calls.json`,
        c,
        { method: "POST", body, signal },
        true,
      ),
    );
  if (!data.success) throw new Error("Twilio invalid call response");
  return data.data;
}
export interface TwilioCallSnapshot {
  sid: string;
  status: string;
  priceUsd?: number;
}
/** Fetch known call status; a null price remains pending. */
export async function readCall(sid: string, c: CallConfig): Promise<TwilioCallSnapshot> {
  sidSchema.parse(sid);
  const data = z
    .object({
      sid: sidSchema,
      status: z.enum([
        "queued",
        "initiated",
        "ringing",
        "in-progress",
        "completed",
        "busy",
        "failed",
        "no-answer",
        "canceled",
      ]),
      price: z.string().nullable().optional(),
      price_unit: z.string().nullable().optional(),
    })
    .safeParse(
      await request(
        `https://api.twilio.com/2010-04-01/Accounts/${c.TWILIO_ACCOUNT_SID}/Calls/${sid}.json`,
        c,
      ),
    );
  if (!data.success || data.data.sid !== sid) throw new Error("Twilio invalid status");
  const d = data.data;
  const price = d.price == null ? undefined : Number(d.price);
  return {
    sid,
    status: d.status,
    ...(price !== undefined && Number.isFinite(price) && d.price_unit === "USD"
      ? { priceUsd: Math.abs(price) }
      : {}),
  };
}

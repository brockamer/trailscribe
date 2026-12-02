import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ImageGenError } from "../src/adapters/ai/replicate.js";
import { LLMError } from "../src/adapters/ai/openrouter.js";
import {
  CREDIT_DOC_URL,
  alertCopy,
  classifyOpenRouter,
  classifyReplicate,
  clearCreditRefusal,
  makeProviderWatch,
  raiseCreditAlert,
  sendAlert,
} from "../src/core/credit-alerts.js";
import type { Env } from "../src/env.js";
import { makeTestEnv } from "./helpers/env.js";

const originalFetch = globalThis.fetch;
const IMEI_A = "123456789012345";
const IMEI_B = "999999999999999";

type Req = { url: string; body: Record<string, unknown> };
let reqs: Req[];
let ipcStatus: (imei: string) => number;
let resendStatus: number;
let gate: Promise<void> | null;
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

const ipcReqs = () => reqs.filter((r) => r.url.includes("ipcinbound.inreachapp.com"));
const mailReqs = () => reqs.filter((r) => r.url === "https://api.resend.com/emails");
const recipient = (r: Req) =>
  (r.body.Messages as Array<{ Recipients: string[] }>)[0].Recipients[0] as string;
const message = (r: Req) => (r.body.Messages as Array<{ Message: string }>)[0].Message;

function loggedLines(): Array<Record<string, unknown>> {
  return [...logSpy.mock.calls, ...errSpy.mock.calls].map(
    (c) => JSON.parse(String(c[0])) as Record<string, unknown>,
  );
}
const logged = (event: string) => loggedLines().filter((l) => l.event === event);

function prodEnv(over: Partial<Env> = {}): Env {
  return makeTestEnv({
    TRAILSCRIBE_ENV: "production",
    IMEI_ALLOWLIST: `${IMEI_A},${IMEI_B}`,
    ADDRESS_BOOK_JSON: JSON.stringify({ aliases: { alerts: "operator@example.com" } }),
    ...over,
  });
}

beforeEach(() => {
  reqs = [];
  ipcStatus = () => 200;
  resendStatus = 200;
  gate = null;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  globalThis.fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    reqs.push({ url: u, body });
    if (u.includes("ipcinbound.inreachapp.com")) {
      if (gate) await gate;
      const st = ipcStatus(recipientOf(body));
      return st === 200
        ? new Response('{"count":1}', { status: 200 })
        : new Response('{"Message":"bad"}', { status: st });
    }
    if (u === "https://api.resend.com/emails") {
      return resendStatus === 200
        ? new Response('{"id":"email_test"}', { status: 200 })
        : new Response('{"message":"bad","name":"x"}', { status: resendStatus });
    }
    throw new Error(`unmatched fetch: ${u}`);
  }) as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  logSpy.mockRestore();
  errSpy.mockRestore();
});

function recipientOf(body: Record<string, unknown>): string {
  return (body.Messages as Array<{ Recipients: string[] }>)[0].Recipients[0] as string;
}

// Error bodies follow the documented provider shapes; the messages are synthetic.
const orErr = (status: number, m: string) =>
  new LLMError({ status, message: `HTTP ${status}: ${m}` });
const repBody = (status: number, detail: string) =>
  JSON.stringify({ title: "Error", detail, status });
const repErr = (status: number, detail: string) =>
  new ImageGenError({
    status,
    message: `Replicate prediction failed: HTTP ${status}`,
    providerResponse: repBody(status, detail),
  });
const CREDIT_429 =
  "Your rate limit for creating predictions is reduced to 60 requests per minute with a burst of 5 requests while you have less than $10.0 in credit.";

describe("classifiers", () => {
  test("classifyOpenRouter: 402 is a refusal", () =>
    expect(classifyOpenRouter(orErr(402, "Insufficient credits"))).toBe("refusal"));
  test("classifyOpenRouter: 403 with credit, budget or limit wording is a refusal", () => {
    for (const m of ["Key limit exceeded", "Budget exceeded", "Insufficient credits"])
      expect(classifyOpenRouter(orErr(403, m))).toBe("refusal");
  });
  test("classifyOpenRouter: other errors are null", () => {
    expect(classifyOpenRouter(orErr(403, "Input flagged by moderation"))).toBeNull();
    for (const s of [400, 401, 429, 500, 0])
      expect(classifyOpenRouter(orErr(s, "Insufficient credits"))).toBeNull();
    expect(classifyOpenRouter(repErr(402, "x"))).toBeNull();
    expect(classifyOpenRouter(new Error("402"))).toBeNull();
  });
  test("classifyReplicate: 402 is a refusal", () =>
    expect(classifyReplicate(repErr(402, "Insufficient credit"))).toBe("refusal"));
  test("classifyReplicate: 429 with the recorded credit text is a warning", () =>
    expect(classifyReplicate(repErr(429, CREDIT_429))).toBe("warning"));
  test("classifyReplicate: a 429 without credit wording is null", () =>
    expect(
      classifyReplicate(repErr(429, "Request was throttled. Expected available in 1 second.")),
    ).toBeNull());
  test("classifyReplicate: other errors are null", () => {
    expect(classifyReplicate(repErr(500, CREDIT_429))).toBeNull();
    expect(classifyReplicate(repErr(0, CREDIT_429))).toBeNull();
    expect(classifyReplicate(orErr(402, "x"))).toBeNull();
  });
});

const DOC = `More: ${CREDIT_DOC_URL}`;
const OR_FAILS =
  "every command that writes with AI. !post, !postimg and track posts fail with an error reply and publish nothing; !ai, !camp and !brief answer with an error.";

describe("alertCopy", () => {
  test("openrouter low: exact text", () => {
    const c = alertCopy({ provider: "openrouter", kind: "low", remainingUsd: 3.21 });
    expect(c.sms).toBe(
      "TrailScribe alert: OpenRouter credit low, $3.21 left on the key (alert under $5). Posts and AI replies stop at $0. Top up at openrouter.ai",
    );
    expect(c.sms).toHaveLength(138);
    expect(c.subject).toBe("TrailScribe: OpenRouter credit low ($3.21 left)");
    expect(c.body).toBe(
      [
        "The OpenRouter key that TrailScribe uses has $3.21 left under its limit. TrailScribe alerts when it falls under $5.",
        `What stops at $0: ${OR_FAILS}`,
        "What to do: raise the key's limit at https://openrouter.ai/settings/keys, or add credit at https://openrouter.ai/settings/credits.",
        "You will not get this alert again until the balance goes back to $5 or more and then falls under it again. TrailScribe checks every 6 hours.",
        DOC,
      ].join("\n\n"),
    );
  });
  test("openrouter refusal: exact text", () => {
    const c = alertCopy({ provider: "openrouter", kind: "refusal", status: 402 });
    expect(c.sms).toBe(
      "TrailScribe alert: OpenRouter refused a request for credit. AI replies and posts fail until you add credit at openrouter.ai",
    );
    expect(c.sms).toHaveLength(123);
    expect(c.subject).toBe("TrailScribe: OpenRouter refused a request for credit");
    expect(c.body).toBe(
      [
        "OpenRouter refused a TrailScribe request because the account or the key is out of credit (HTTP 402).",
        `What fails now: ${OR_FAILS}`,
        "What to do: add credit at https://openrouter.ai/settings/credits, or raise the key's limit at https://openrouter.ai/settings/keys. Then send the command again.",
        "You will not get this alert again until an OpenRouter request succeeds, or for 7 days.",
        DOC,
      ].join("\n\n"),
    );
  });
  test("openrouter refusal body carries the status", () =>
    expect(alertCopy({ provider: "openrouter", kind: "refusal", status: 403 }).body).toContain(
      "(HTTP 403).",
    ));
  test("replicate warning: exact text", () => {
    const c = alertCopy({ provider: "replicate", kind: "warning" });
    expect(c.sms).toBe(
      "TrailScribe alert: Replicate credit is under $10, so image requests are rate-limited. Top up at replicate.com before !postimg loses its images.",
    );
    expect(c.sms).toHaveLength(143);
    expect(c.subject).toBe("TrailScribe: Replicate credit is under $10");
    expect(c.body).toBe(
      [
        "Replicate limited an image request because the account has less than $10 in credit. Images still work for now, but at a reduced rate.",
        "What fails at $0: the image in !postimg. The post is still published, text only.",
        "What to do: add credit at https://replicate.com/account/billing.",
        "You will not get this alert again for 7 days.",
        DOC,
      ].join("\n\n"),
    );
  });
  test("replicate refusal: exact text", () => {
    const c = alertCopy({ provider: "replicate", kind: "refusal" });
    expect(c.sms).toBe(
      "TrailScribe alert: Replicate refused an image for credit. !postimg posts text only until you add credit at replicate.com",
    );
    expect(c.sms).toHaveLength(120);
    expect(c.subject).toBe("TrailScribe: Replicate refused an image for credit");
    expect(c.body).toBe(
      [
        "Replicate refused a TrailScribe image request because the account is out of credit (HTTP 402).",
        'What fails now: the image in !postimg. Each post is still published, text only, with "(no image — retry !postimg)".',
        "What to do: add credit at https://replicate.com/account/billing. Then send !postimg again.",
        "You will not get this alert again until an image succeeds, or for 7 days.",
        DOC,
      ].join("\n\n"),
    );
  });
  test("every inReach text fits one page with a worst-case amount", () => {
    for (const r of [4.99, 4.999, 0, -3.5, 3.21])
      expect(
        alertCopy({ provider: "openrouter", kind: "low", remainingUsd: r }).sms.length,
      ).toBeLessThanOrEqual(160);
  });
  test("a float-noise amount just under $5 never reads $5.00", () => {
    const sms = (r: number) =>
      alertCopy({ provider: "openrouter", kind: "low", remainingUsd: r }).sms;
    expect(sms(4.999999999999999)).toContain("$4.99 left");
    expect(sms(0.29)).toContain("$0.29 left");
    expect(sms(1.13)).toContain("$1.13 left");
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

const refusal = { provider: "openrouter", kind: "refusal", status: 402 } as const;

describe("sendAlert", () => {
  test("production: one email to the alerts alias and one inReach message per allowlisted IMEI", async () => {
    await sendAlert(prodEnv(), refusal);
    const copy = alertCopy(refusal);
    expect(mailReqs()).toHaveLength(1);
    expect(mailReqs()[0].body).toMatchObject({
      to: "operator@example.com",
      subject: copy.subject,
      text: copy.body,
    });
    expect(ipcReqs()).toHaveLength(2);
    expect(ipcReqs().map(recipient).sort()).toEqual([IMEI_A, IMEI_B]);
    for (const r of ipcReqs()) expect(message(r)).toBe(copy.sms);
    expect(logged("credit_alert_sent")[0]).toMatchObject({
      provider: "openrouter",
      kind: "refusal",
      channels: ["email", "inreach"],
    });
  });
  test("allowlist spaces and a trailing comma: one send per real IMEI", async () => {
    await sendAlert(prodEnv({ IMEI_ALLOWLIST: ` ${IMEI_A} , ${IMEI_B},` }), refusal);
    expect(ipcReqs().map(recipient).sort()).toEqual([IMEI_A, IMEI_B]);
  });
  test("missing alerts alias: no email, credit_alert_no_email, inReach still sent", async () => {
    for (const book of ["", JSON.stringify({ aliases: { home: "home@example.com" } })]) {
      reqs = [];
      await sendAlert(prodEnv({ ADDRESS_BOOK_JSON: book }), refusal);
      expect(mailReqs()).toHaveLength(0);
      expect(ipcReqs()).toHaveLength(2);
    }
    expect(logged("credit_alert_no_email")).toHaveLength(2);
  });
  test("one failing IMEI does not stop the others", async () => {
    ipcStatus = (imei) => (imei === IMEI_B ? 422 : 200);
    await sendAlert(prodEnv(), refusal);
    expect(ipcReqs().map(recipient)).toContain(IMEI_A);
    expect(logged("credit_alert_send_failed")).toEqual([
      expect.objectContaining({ channel: "inreach", imei: IMEI_B }),
    ]);
    expect(logged("credit_alert_sent")[0]).toMatchObject({
      channels: expect.arrayContaining(["inreach"]),
    });
  });
  test("email failure: resolves, logs credit_alert_send_failed, inReach still sent", async () => {
    resendStatus = 401;
    await expect(sendAlert(prodEnv(), refusal)).resolves.toEqual({ delivered: ["inreach"] });
    expect(logged("credit_alert_send_failed")[0]).toMatchObject({ channel: "email" });
    expect(ipcReqs()).toHaveLength(2);
  });
  test("never throws when both channels fail", async () => {
    ipcStatus = () => 422;
    resendStatus = 401;
    await expect(sendAlert(prodEnv(), refusal)).resolves.toEqual({ delivered: [] });
    expect(logged("credit_alert_sent")).toHaveLength(0);
    expect(logged("credit_alert_undelivered")[0]).toMatchObject({
      level: "error",
      provider: "openrouter",
      kind: "refusal",
    });
  });
  test("a refusal delivered on no channel deletes its key", async () => {
    ipcStatus = () => 422;
    resendStatus = 401;
    const env = prodEnv();
    await raiseCreditAlert(env, refusal);
    expect(await env.TS_CACHE.get("alert:credit-refused:openrouter")).toBeNull();
    expect(logged("credit_alert_undelivered")).toHaveLength(1);
  });
  test("a warning delivered on no channel deletes its key", async () => {
    ipcStatus = () => 422;
    resendStatus = 401;
    const env = prodEnv();
    await raiseCreditAlert(env, { provider: "replicate", kind: "warning" });
    expect(await env.TS_CACHE.get("alert:credit-warned:replicate")).toBeNull();
    expect(logged("credit_alert_undelivered")).toHaveLength(1);
  });
  test("a low alert logs the remaining amount", async () => {
    await sendAlert(prodEnv(), { provider: "openrouter", kind: "low", remainingUsd: 3.21 });
    expect(logged("credit_alert_sent")[0]).toMatchObject({ remaining: 3.21 });
  });
  test("staging, development and test send nothing and log credit_alert_suppressed", async () => {
    for (const e of ["staging", "development", "test"]) {
      logSpy.mockClear();
      await sendAlert(prodEnv({ TRAILSCRIBE_ENV: e as Env["TRAILSCRIBE_ENV"] }), refusal);
      expect(logged("credit_alert_suppressed")[0]).toMatchObject({
        provider: "openrouter",
        kind: "refusal",
        text: alertCopy(refusal).sms,
      });
      expect(logged("credit_alert_sent")).toHaveLength(0);
    }
    expect(reqs).toHaveLength(0);
  });
  test("dry-run: no request to the IPC host", async () => {
    await sendAlert(prodEnv({ IPC_INBOUND_DRY_RUN: "true" }), refusal);
    expect(ipcReqs()).toHaveLength(0);
    expect(logged("ipc_inbound_dry_run")).toHaveLength(2);
    expect(mailReqs()).toHaveLength(1);
  });
});

describe("de-duplication", () => {
  test("a refusal sets alert:credit-refused:<provider> for 7 days, then mutes", async () => {
    const env = prodEnv();
    const putSpy = vi.spyOn(env.TS_CACHE, "put");
    await raiseCreditAlert(env, refusal);
    expect(putSpy).toHaveBeenCalledWith("alert:credit-refused:openrouter", expect.any(String), {
      expirationTtl: 604800,
    });
    expect(ipcReqs()).toHaveLength(2);
    await raiseCreditAlert(env, refusal);
    expect(logged("credit_alert_muted")).toHaveLength(1);
    expect(ipcReqs()).toHaveLength(2);
  });
  test("a success clears the refusal mute", async () => {
    const env = prodEnv();
    await raiseCreditAlert(env, refusal);
    await clearCreditRefusal(env, "openrouter");
    expect(await env.TS_CACHE.get("alert:credit-refused:openrouter")).toBeNull();
    await raiseCreditAlert(env, refusal);
    expect(ipcReqs()).toHaveLength(4);
  });
  test("a warning mutes for 7 days and a success does not clear it", async () => {
    const env = prodEnv();
    const putSpy = vi.spyOn(env.TS_CACHE, "put");
    const w = { provider: "replicate", kind: "warning" } as const;
    await raiseCreditAlert(env, w);
    expect(putSpy).toHaveBeenCalledWith("alert:credit-warned:replicate", expect.any(String), {
      expirationTtl: 604800,
    });
    await clearCreditRefusal(env, "replicate");
    await raiseCreditAlert(env, w);
    expect(logged("credit_alert_muted")).toHaveLength(1);
    expect(await env.TS_CACHE.get("alert:credit-warned:replicate")).not.toBeNull();
  });
  test("refusal and warning mutes are independent", async () => {
    const env = prodEnv();
    await raiseCreditAlert(env, { provider: "replicate", kind: "warning" });
    await raiseCreditAlert(env, { provider: "replicate", kind: "refusal" });
    expect(ipcReqs()).toHaveLength(4);
  });
  test("the key is written before sending, so a refusal during the send is muted", async () => {
    const env = prodEnv();
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const first = raiseCreditAlert(env, refusal);
    await vi.waitFor(async () =>
      expect(await env.TS_CACHE.get("alert:credit-refused:openrouter")).not.toBeNull(),
    );
    await raiseCreditAlert(env, refusal);
    expect(logged("credit_alert_muted")).toHaveLength(1);
    release();
    await first;
    expect(ipcReqs()).toHaveLength(2);
  });
  test("outside production the keys are still written", async () => {
    const env = prodEnv({ TRAILSCRIBE_ENV: "staging" });
    await raiseCreditAlert(env, refusal);
    expect(await env.TS_CACHE.get("alert:credit-refused:openrouter")).not.toBeNull();
    expect(logged("credit_alert_suppressed")).toHaveLength(1);
    await raiseCreditAlert(env, refusal);
    expect(logged("credit_alert_muted")).toHaveLength(1);
  });
  test("a KV failure inside the raise resolves and sends nothing", async () => {
    const env = prodEnv();
    vi.spyOn(env.TS_CACHE, "put").mockRejectedValueOnce(new Error("KV 429"));
    await expect(raiseCreditAlert(env, refusal)).resolves.toBeUndefined();
    expect(logged("credit_alert_send_failed")[0]).toMatchObject({ channel: "kv" });
    expect(reqs).toHaveLength(0);
  });
});

describe("makeProviderWatch", () => {
  test("creditError with a credit error schedules one task and returns undefined", async () => {
    const env = prodEnv();
    const tasks: Array<Promise<unknown>> = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => void tasks.push(p));
    const w = makeProviderWatch(env, waitUntil);
    expect(w.creditError("openrouter", orErr(402, "Insufficient credits"))).toBeUndefined();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(tasks);
    expect(ipcReqs()).toHaveLength(2);
    expect(mailReqs()[0].body.text).toContain("(HTTP 402)");
  });
  test("a replicate warning is raised as a warning", async () => {
    const env = prodEnv();
    const tasks: Array<Promise<unknown>> = [];
    makeProviderWatch(env, (p) => void tasks.push(p)).creditError(
      "replicate",
      repErr(429, CREDIT_429),
    );
    await Promise.all(tasks);
    expect(message(ipcReqs()[0])).toBe(alertCopy({ provider: "replicate", kind: "warning" }).sms);
  });
  test("creditError with an unclassified error schedules nothing", () => {
    const waitUntil = vi.fn();
    makeProviderWatch(prodEnv(), waitUntil).creditError("openrouter", orErr(500, "boom"));
    expect(waitUntil).not.toHaveBeenCalled();
  });
  test("success schedules the refusal clear", async () => {
    const env = prodEnv();
    await env.TS_CACHE.put("alert:credit-refused:openrouter", "1");
    const tasks: Array<Promise<unknown>> = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => void tasks.push(p));
    makeProviderWatch(env, waitUntil).success("openrouter");
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(tasks);
    expect(await env.TS_CACHE.get("alert:credit-refused:openrouter")).toBeNull();
  });
});

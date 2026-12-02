import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { checkBalances } from "../src/core/credit-alerts.js";
import type { Env } from "../src/env.js";
import { makeTestEnv } from "./helpers/env.js";

const KEY = "alert:credit-low:openrouter";
const IMEI = "123456789012345";
const originalFetch = globalThis.fetch;

const fixture = (n: string) => readFileSync(resolve("tests/fixtures/openrouter", n), "utf8");
const okResponse = (body: string) => () => Promise.resolve(new Response(body, { status: 200 }));
const withLimit = (v: unknown) => JSON.stringify({ data: { limit_remaining: v } });

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let sends: string[];
let mailStatus: number;
let ipcStatus: (imei: string) => number;

function lines(): Array<Record<string, unknown>> {
  return [...logSpy.mock.calls, ...errSpy.mock.calls].map(
    (c) => JSON.parse(String(c[0])) as Record<string, unknown>,
  );
}
const logged = (e: string) => lines().filter((l) => l.event === e);

function prodEnv(over: Partial<Env> = {}): Env {
  return makeTestEnv({
    TRAILSCRIBE_ENV: "production",
    IMEI_ALLOWLIST: IMEI,
    ADDRESS_BOOK_JSON: JSON.stringify({ aliases: { alerts: "operator@example.com" } }),
    ...over,
  });
}

beforeEach(() => {
  sends = [];
  mailStatus = 200;
  ipcStatus = () => 200;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  globalThis.fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    if (u.includes("ipcinbound.inreachapp.com")) {
      const b = JSON.parse(String(init?.body)) as {
        Messages: Array<{ Message: string; Recipients: string[] }>;
      };
      const st = ipcStatus(b.Messages[0].Recipients[0]);
      if (st !== 200) return new Response("{}", { status: st });
      sends.push(`ipc:${b.Messages[0].Message}`);
      return new Response('{"count":1}', { status: 200 });
    }
    if (u === "https://api.resend.com/emails") {
      const b = JSON.parse(String(init?.body)) as { subject: string };
      if (mailStatus !== 200) return new Response("{}", { status: mailStatus });
      sends.push(`mail:${b.subject}`);
      return new Response('{"id":"e"}', { status: 200 });
    }
    throw new Error(`unmatched fetch: ${u}`);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe("checkBalances", () => {
  test("requests /key with the bearer key and a timeout", async () => {
    const f = vi.fn(okResponse(fixture("key-ok.json")));
    await checkBalances(makeTestEnv(), f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/key");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test-abcd");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test("low (3.21) with no key: writes it without TTL and sends the low alert", async () => {
    const env = prodEnv();
    const putSpy = vi.spyOn(env.TS_CACHE, "put");
    await checkBalances(env, vi.fn(okResponse(fixture("key-low.json"))) as unknown as typeof fetch);
    expect(putSpy).toHaveBeenCalledWith(KEY, expect.any(String));
    expect(putSpy.mock.calls[0][2]?.expirationTtl).toBeUndefined();
    expect(await env.TS_CACHE.get(KEY)).not.toBeNull();
    expect(sends.some((s) => s.startsWith("ipc:") && s.includes("$3.21"))).toBe(true);
    expect(sends).toContain("mail:TrailScribe: OpenRouter credit low ($3.21 left)");
    expect(logged("credit_alert_sent")[0]).toMatchObject({ provider: "openrouter", kind: "low" });
  });

  test("low, both channels failing: undelivered, key absent, next run alerts again", async () => {
    mailStatus = 401;
    ipcStatus = () => 422;
    const env = prodEnv({ IMEI_ALLOWLIST: `${IMEI},999999999999999` });
    const f = vi.fn(okResponse(fixture("key-low.json"))) as unknown as typeof fetch;
    await checkBalances(env, f);
    expect(logged("credit_alert_undelivered")[0]).toMatchObject({
      level: "error",
      provider: "openrouter",
      kind: "low",
      remaining: 3.21,
    });
    expect(logged("credit_alert_sent")).toHaveLength(0);
    expect(await env.TS_CACHE.get(KEY)).toBeNull();
    await checkBalances(env, f);
    expect(logged("credit_alert_undelivered")).toHaveLength(2);
  });

  test("low, email failing but one IMEI succeeding: sent via inreach, key present", async () => {
    mailStatus = 401;
    ipcStatus = (imei) => (imei === IMEI ? 200 : 422);
    const env = prodEnv({ IMEI_ALLOWLIST: `${IMEI},999999999999999` });
    await checkBalances(env, vi.fn(okResponse(fixture("key-low.json"))) as unknown as typeof fetch);
    expect(logged("credit_alert_sent")[0]).toMatchObject({ channels: ["inreach"] });
    expect(logged("credit_alert_undelivered")).toHaveLength(0);
    expect(await env.TS_CACHE.get(KEY)).not.toBeNull();
  });

  test("low with the key present: muted", async () => {
    const env = prodEnv();
    await env.TS_CACHE.put(KEY, "1");
    await checkBalances(env, vi.fn(okResponse(fixture("key-low.json"))) as unknown as typeof fetch);
    expect(sends).toHaveLength(0);
    expect(logged("credit_check_ok")[0]).toMatchObject({
      provider: "openrouter",
      remaining: 3.21,
      muted: true,
    });
  });

  test("ok (18.4) re-arms: deletes the key", async () => {
    const env = prodEnv();
    await env.TS_CACHE.put(KEY, "1");
    await checkBalances(env, vi.fn(okResponse(fixture("key-ok.json"))) as unknown as typeof fetch);
    expect(await env.TS_CACHE.get(KEY)).toBeNull();
    expect(sends).toHaveLength(0);
    expect(logged("credit_check_ok")[0]).toMatchObject({ remaining: 18.4, muted: false });
  });

  test("exactly 5 re-arms", async () => {
    const env = prodEnv();
    await env.TS_CACHE.put(KEY, "1");
    await checkBalances(env, vi.fn(okResponse(withLimit(5))) as unknown as typeof fetch);
    expect(await env.TS_CACHE.get(KEY)).toBeNull();
    expect(sends).toHaveLength(0);
  });

  test("crossing sequence: low, low, ok, low sends two alerts", async () => {
    const env = prodEnv();
    for (const n of ["key-low.json", "key-low.json", "key-ok.json", "key-low.json"]) {
      await checkBalances(env, vi.fn(okResponse(fixture(n))) as unknown as typeof fetch);
    }
    expect(sends.filter((s) => s.startsWith("mail:"))).toHaveLength(2);
    expect(sends.filter((s) => s.startsWith("ipc:"))).toHaveLength(2);
  });

  test("uncapped: credit_check_uncapped, no alert, key untouched", async () => {
    const env = prodEnv();
    await env.TS_CACHE.put(KEY, "1");
    await checkBalances(
      env,
      vi.fn(okResponse(fixture("key-uncapped.json"))) as unknown as typeof fetch,
    );
    expect(logged("credit_check_uncapped")).toHaveLength(1);
    expect(sends).toHaveLength(0);
    expect(await env.TS_CACHE.get(KEY)).not.toBeNull();
  });

  test("non-200, network error and timeout: credit_check_failed, no alert, key untouched", async () => {
    const cases: Array<[() => Promise<Response>, number]> = [
      [() => Promise.resolve(new Response("x", { status: 500 })), 500],
      [() => Promise.resolve(new Response("x", { status: 401 })), 401],
      [() => Promise.reject(new DOMException("timed out", "TimeoutError")), 0],
    ];
    for (const [impl, status] of cases) {
      logSpy.mockClear();
      errSpy.mockClear();
      const env = prodEnv();
      await env.TS_CACHE.put(KEY, "1");
      await checkBalances(env, vi.fn(impl) as unknown as typeof fetch);
      expect(logged("credit_check_failed")[0]).toMatchObject({ status });
      expect(sends).toHaveLength(0);
      expect(await env.TS_CACHE.get(KEY)).toBe("1");
    }
  });

  test("malformed 200: non-JSON, no data, string limit_remaining -> credit_check_failed, key untouched", async () => {
    for (const body of ["not json", "{}", withLimit("3")]) {
      logSpy.mockClear();
      errSpy.mockClear();
      const env = prodEnv();
      await env.TS_CACHE.put(KEY, "1");
      await checkBalances(env, vi.fn(okResponse(body)) as unknown as typeof fetch);
      expect(logged("credit_check_failed")).toHaveLength(1);
      expect(sends).toHaveLength(0);
      expect(await env.TS_CACHE.get(KEY)).toBe("1");
    }
  });

  test("staging: suppressed but the key is written", async () => {
    const env = makeTestEnv({ TRAILSCRIBE_ENV: "staging" });
    await checkBalances(env, vi.fn(okResponse(fixture("key-low.json"))) as unknown as typeof fetch);
    expect(logged("credit_alert_suppressed")).toHaveLength(1);
    expect(await env.TS_CACHE.get(KEY)).not.toBeNull();
    expect(sends).toHaveLength(0);
  });

  test("never logs the API key or the response body", async () => {
    const env = prodEnv();
    await checkBalances(env, vi.fn(okResponse(fixture("key-low.json"))) as unknown as typeof fetch);
    await checkBalances(env, vi.fn(okResponse("not json sk-test-abcd")) as unknown as typeof fetch);
    const all = JSON.stringify(lines());
    expect(all).not.toContain("sk-test-abcd");
    expect(all).not.toContain("user_redacted");
  });
});

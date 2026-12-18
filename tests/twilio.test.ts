import { it, expect, vi, afterEach } from "vitest";
import {
  createCallOnce,
  lookupDestination,
  readCall,
  TwilioRejected,
} from "../src/adapters/telephony/twilio.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { CallRefused } from "../src/core/call/errors.js";
import { callBindings } from "./helpers/call.js";
const config = () => parseCallConfig(callBindings())!;
afterEach(() => vi.unstubAllGlobals());
it("uses the API key for lookup, pricing, create and status while keeping the account in URLs", async () => {
  const seen: { url: string; authorization: string | null }[] = [];
  const replies = [
    { valid: true, country_code: "US", phone_number: "+12025550124" },
    { price_unit: "USD", outbound_call_prices: [{ current_price: "0.014" }] },
    { sid: "CA" + "1".repeat(32) },
    { sid: "CA" + "1".repeat(32), status: "completed", price: "-0.014", price_unit: "USD" },
  ];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    seen.push({ url, authorization: new Headers(init.headers).get("Authorization") });
    return Response.json(replies.shift());
  });
  const c = config();
  await lookupDestination("2025550124", c);
  const { sid } = await createCallOnce(
    { to: "+12025550124", twimlUrl: "https://example.test/t", statusUrl: "https://example.test/s" },
    c,
    new AbortController().signal,
  );
  await readCall(sid, c);
  expect(seen).toHaveLength(4);
  for (const request of seen) {
    expect(atob(request.authorization!.slice(6))).toBe(
      "SK" + "2".repeat(32) + ":test-api-secret-" + "3".repeat(32),
    );
  }
  expect(seen[2].url).toBe(
    "https://api.twilio.com/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json",
  );
});
it("fails closed on denied pricing without retrying with the primary token", async () => {
  const f = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ valid: true, country_code: "US", phone_number: "+12025550124" }),
    )
    .mockResolvedValueOnce(new Response("denied", { status: 403 }));
  vi.stubGlobal("fetch", f);
  await expect(lookupDestination("2025550124", config())).rejects.toThrow(
    "Twilio pricing.twilio.com HTTP 403",
  );
  expect(f).toHaveBeenCalledTimes(2);
});
it.each([new Error("PRIVATE"), new Response("PRIVATE", { status: 500 })])(
  "never repeats paid create",
  async (result) => {
    const f = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    vi.stubGlobal("fetch", f);
    await expect(
      createCallOnce(
        {
          to: "+12025550124",
          twimlUrl: "https://example.test/t",
          statusUrl: "https://example.test/s",
        },
        config(),
        new AbortController().signal,
      ),
    ).rejects.toThrow("Twilio");
    expect(f).toHaveBeenCalledTimes(1);
  },
);
it("sets bounded call parameters", async () => {
  const f = vi.fn().mockResolvedValue(Response.json({ sid: "CA" + "1".repeat(32) }));
  vi.stubGlobal("fetch", f);
  await createCallOnce(
    { to: "+12025550124", twimlUrl: "https://example.test/t", statusUrl: "https://example.test/s" },
    config(),
    new AbortController().signal,
  );
  const form = f.mock.calls[0][1].body as URLSearchParams;
  expect(form.get("Timeout")).toBe("60");
  expect(form.get("TimeLimit")).toBe("250");
  expect(form.get("MachineDetection")).toBe("DetectMessageEnd");
  expect(form.get("MachineDetectionTimeout")).toBe("59");
  expect(form.getAll("StatusCallbackEvent")).toContain("completed");
});
it("rejects non-US +1 before pricing", async () => {
  const f = vi
    .fn()
    .mockResolvedValue(
      Response.json({ valid: true, country_code: "CA", phone_number: "+14165550123" }),
    );
  vi.stubGlobal("fetch", f);
  await expect(lookupDestination("+14165550123", config())).rejects.toThrow();
  expect(f).toHaveBeenCalledTimes(1);
});
it("uses destination-specific price", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ valid: true, country_code: "US", phone_number: "+19075550123" }),
      )
      .mockResolvedValueOnce(
        Response.json({ price_unit: "USD", outbound_call_prices: [{ current_price: "0.0945" }] }),
      ),
  );
  expect((await lookupDestination("+19075550123", config())).perMinuteUsd).toBe(0.0945);
});
it("leaves unknown final price pending", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        sid: "CA" + "1".repeat(32),
        status: "completed",
        price: null,
        price_unit: "USD",
      }),
    ),
  );
  expect((await readCall("CA" + "1".repeat(32), config())).priceUsd).toBeUndefined();
});
it.each(["911", "+19005550123", "+19765550123"])(
  "rejects service destinations without fetching",
  async (number) => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expect(lookupDestination(number, config())).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  },
);
it.each(["+15215550123", "+17005550123", "+18805550123", "+12029761234"])(
  "refuses non-geographic and non-toll-free classes without fetching",
  async (number) => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const e = await lookupDestination(number, config()).catch((x) => x);
    expect(e).toBeInstanceOf(CallRefused);
    expect(e.reply).toBe("Call refused: only US landline, mobile and toll-free numbers.");
    expect(f).not.toHaveBeenCalled();
  },
);
it("names a timeout as a timeout", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("t", "TimeoutError")));
  await expect(lookupDestination("2025550124", config())).rejects.toThrow(
    /^Twilio lookups\.twilio\.com timeout$/,
  );
});
const createArgs = {
  to: "+12025550124",
  twimlUrl: "https://example.test/t",
  statusUrl: "https://example.test/s",
};
it.each([400, 401, 403])("create HTTP %i is a definite rejection", async (status) => {
  vi.stubGlobal("fetch", async () => new Response("PRIVATE", { status }));
  const e = await createCallOnce(createArgs, config(), new AbortController().signal).catch(
    (x) => x,
  );
  expect(e).toBeInstanceOf(TwilioRejected);
  expect(e.status).toBe(status);
  expect(e.message).not.toMatch(/PRIVATE/);
});
it.each([302, 404, 429, 500])("create HTTP %i stays ambiguous", async (status) => {
  vi.stubGlobal("fetch", async () => new Response("x", { status }));
  const e = await createCallOnce(createArgs, config(), new AbortController().signal).catch(
    (x) => x,
  );
  expect(e).not.toBeInstanceOf(TwilioRejected);
  expect(e.message).toMatch(/^Twilio/);
});
it.each([400, 401, 403])("a status fetch %i is not a create rejection", async (status) => {
  vi.stubGlobal("fetch", async () => new Response("x", { status }));
  const e = await readCall("CA" + "1".repeat(32), config()).catch((x) => x);
  expect(e).toBeInstanceOf(Error);
  expect(e).not.toBeInstanceOf(TwilioRejected);
});
it("a 401 on lookup is not a create rejection", async () => {
  vi.stubGlobal("fetch", async () => new Response("x", { status: 401 }));
  const e = await lookupDestination("2025550124", config()).catch((x) => x);
  expect(e).not.toBeInstanceOf(TwilioRejected);
});

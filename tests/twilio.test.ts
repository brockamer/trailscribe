import { it, expect, vi, afterEach } from "vitest";
import { createCallOnce, lookupDestination, readCall } from "../src/adapters/telephony/twilio.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { callBindings } from "./helpers/call.js";
const config = () => parseCallConfig(callBindings())!;
afterEach(() => vi.unstubAllGlobals());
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
  expect(form.get("TimeLimit")).toBe("250");
  expect(form.get("MachineDetection")).toBe("DetectMessageEnd");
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

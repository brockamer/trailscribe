import { describe, it, expect } from "vitest";
import { parseCallConfig } from "../src/core/call/config.js";
import { parseCommand, usageHint } from "../src/core/grammar.js";
describe("call contract", () => {
  it("is disabled without configuration", () => {
    expect(parseCallConfig({})).toBeUndefined();
    expect(parseCallConfig({ CALL_ENABLED: "false" })).toBeUndefined();
  });
  it("rejects malformed enablement", () =>
    expect(() => parseCallConfig({ CALL_ENABLED: "yes" })).toThrow("CALL_ENABLED"));
  it("reports missing names without secret values", () => {
    expect(() => parseCallConfig({ CALL_ENABLED: "true", TWILIO_AUTH_TOKEN: "PRIVATE" })).toThrow(
      "CALL_FROM_NUMBER",
    );
    try {
      parseCallConfig({ CALL_ENABLED: "true", TWILIO_AUTH_TOKEN: "PRIVATE" });
    } catch (e) {
      expect(String(e)).not.toContain("PRIVATE");
    }
  });
  it("parses a supplied phone and note", () =>
    expect(parseCommand("!call +12025550123 late Sunday")).toEqual({
      type: "call",
      number: "+12025550123",
      note: "late Sunday",
    }));
  it("accepts national syntax", () =>
    expect(parseCommand("!call 2025550123 hello")).toEqual({
      type: "call",
      number: "2025550123",
      note: "hello",
    }));
  it.each(["!call", "!call 2025550123", "!call (202)5550123 hello"])("gives usage for %s", (s) =>
    expect(usageHint(s)?.verb).toBe("call"),
  );
});

import { callBindings } from "./helpers/call.js";
it("accepts valid enabled settings and approved default budgets", () => {
  const c = parseCallConfig(callBindings());
  expect(c?.CALL_MAX_USD).toBe(1);
  expect(c?.CALL_DAILY_MAX_USD).toBe(5);
});
it.each([
  { CALL_MAX_USD: "1.01" },
  { CALL_DAILY_MAX_USD: "6" },
  { CALL_PUBLIC_ORIGIN: "http://example.test" },
  { CALL_PUBLIC_ORIGIN: "https://evil@example.test" },
  { CALL_PUBLIC_ORIGIN: "https://example.test/path" },
  { CALL_RATES_JSON: "PRIVATE" },
  { CALL_STYLE_JSON: "PRIVATE" },
  { TWILIO_API_KEY_SID: undefined },
  { TWILIO_API_KEY_SECRET: undefined },
  { TWILIO_API_KEY_SID: "AC" + "0".repeat(32) },
  { TWILIO_API_KEY_SECRET: "short" },
])("rejects invalid enabled configuration", (changes) =>
  expect(() => parseCallConfig({ ...callBindings(), ...changes })).toThrow(),
);

it("enabled Worker health fails closed without call infrastructure", async () => {
  const { checkEnv } = await import("../src/env.js");
  const { makeTestEnv } = await import("./helpers/env.js");
  const result = checkEnv(makeTestEnv({ ...callBindings() }));
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.problems.map((x) => x.variable)).toEqual(
      expect.arrayContaining(["TS_CALLS", "TS_CALL_AUDIO"]),
    );
});

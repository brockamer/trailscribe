import { it, expect } from "vitest";
import { admissionRefusal, estimateCallMicroUsd } from "../src/core/call/policy.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { callBindings } from "./helpers/call.js";
it("rejects unseen stale and future events", () => {
  expect(admissionRefusal(0, 86400001, false)).toBeDefined();
  expect(admissionRefusal(300001, 0, false)).toBeDefined();
  expect(admissionRefusal(0, 0, false)).toBeUndefined();
});
it("refuses concurrent distinct work", () => expect(admissionRefusal(1, 1, true)).toBeDefined());
it("reserves five billed minutes, synthesis and bounded LLM input", () => {
  const c = parseCallConfig(callBindings())!;
  const amount = estimateCallMicroUsd(1000, c, {
    e164: "+12025550123",
    country: "US",
    perMinuteUsd: 0.014,
    detectionUsd: 0.0075,
    verifiedAt: Date.now(),
  });
  expect(amount).toBe(622500);
});
it("rejects stale credit pricing", () => {
  const c = parseCallConfig(callBindings())!;
  c.rates.verifiedAt = 1;
  expect(() =>
    estimateCallMicroUsd(1000, c, {
      e164: "+12025550123",
      country: "US",
      perMinuteUsd: 0.014,
      detectionUsd: 0.0075,
      verifiedAt: Date.now(),
    }),
  ).toThrow();
});

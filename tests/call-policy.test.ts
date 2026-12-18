import { it, expect } from "vitest";
import {
  admissionRefusal,
  constantTimeEqual,
  destinationRefusal,
  estimateCallMicroUsd,
} from "../src/core/call/policy.js";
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

const REFUSAL = "Call refused: only US landline, mobile and toll-free numbers.";
it.each([
  202, 907, 808, 530, 531, 800, 833, 844, 855, 866, 877, 888, 212, 970, 559, 548, 551, 830, 843,
  810,
])("allows %i", (npa) => expect(destinationRefusal(`+1${npa}5550123`)).toBeUndefined());
it.each([
  // NANPA 5XX non-geographic list (read 2026-12-17) plus 500
  500, 521, 522, 523, 524, 525, 526, 527, 528, 529, 532, 533, 535, 538, 542, 543, 544, 545, 546,
  547, 549, 550, 552, 553, 554, 556, 558, 566, 569, 577, 578, 588, 589,
  // services, N11, N00, N9X, reserved, 8XX not on the toll-free list
  700, 710, 900, 211, 311, 411, 511, 611, 711, 811, 911, 456, 600, 290, 390, 990, 370, 371, 379,
  960, 965, 969, 880, 881, 887, 889, 950, 958, 959, 822, 899, 976,
])("refuses %i", (npa) => expect(destinationRefusal(`+1${npa}5550123`)).toBe(REFUSAL));
it("refuses exchange 976", () => expect(destinationRefusal("+12029765550")).toBe(REFUSAL));
it.each(["+1202555012", "2025550123"])("fails closed on malformed input %s", (n) =>
  expect(destinationRefusal(n)).toBe(REFUSAL),
);

it("constantTimeEqual compares equal, unequal and different-length strings", async () => {
  expect(await constantTimeEqual("abc", "abc")).toBe(true);
  expect(await constantTimeEqual("abc", "abd")).toBe(false);
  expect(await constantTimeEqual("abc", "abcd")).toBe(false);
  expect(await constantTimeEqual("", "")).toBe(true);
  expect(await constantTimeEqual("", "a")).toBe(false);
});

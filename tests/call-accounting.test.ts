import { it, expect } from "vitest";
import { usageTotals } from "../src/core/call/accounting.js";
import type { CallRecord } from "../src/core/call/types.js";
const record = (extra: Partial<CallRecord> = {}): CallRecord => ({
  key: "a",
  imei: "",
  number: "",
  note: "",
  eventAt: 0,
  receivedAt: 0,
  stage: "preparing_script",
  step: "script",
  claimed: false,
  generation: 1,
  deadline: 0,
  day: "2026-11-05",
  reservation: 900000,
  tokenReservation: 6000,
  costs: {},
  ...extra,
});
it("exposes reserved tokens and economic usage during preparation", () => {
  expect(usageTotals(record())).toMatchObject({ tokens: 6000, estimateUsd: 0.9, pending: 1 });
});
it("replaces a known price estimate without double counting credits", () => {
  const r = record({
    stage: "terminal",
    outcome: "sequence_finished",
    sid: "synthetic",
    quote: { e164: "", country: "US", perMinuteUsd: 0.02, detectionUsd: 0.0075, verifiedAt: 0 },
    costs: {
      script: {
        estimateUsd: 0.04,
        actualUsd: 0.03,
        promptTokens: 500,
        completionTokens: 300,
        source: "actual",
      },
      audio: { estimateUsd: 0.2, credits: 1000, source: "estimate" },
    },
  });
  expect(usageTotals(r).estimateUsd).toBeCloseTo(0.3375);
  r.costs.telephony = { estimateUsd: 0.02, actualUsd: 0.02, source: "actual" };
  expect(usageTotals(r)).toMatchObject({ actualUsd: 0.05, pending: 0, tokens: 800, credits: 1000 });
  expect(usageTotals(r).estimateUsd).toBeCloseTo(0.2575);
});
it("retains an unknown paid-stage reservation", () => {
  expect(
    usageTotals(record({ stage: "terminal", outcome: "preparation_uncertain" })),
  ).toMatchObject({ estimateUsd: 0.9, tokens: 6000, pending: 1 });
});
const quote: NonNullable<CallRecord["quote"]> = {
  e164: "",
  country: "US",
  perMinuteUsd: 0.02,
  detectionUsd: 0.0075,
  verifiedAt: 0,
};
it("a terminal failed call with a telephony price is no longer pending", () => {
  const r = record({
    stage: "terminal",
    outcome: "failed",
    sid: "synthetic",
    quote,
    costs: {
      script: { estimateUsd: 0.03, source: "estimate" },
      telephony: { estimateUsd: 0.01, source: "estimate" },
    },
  });
  const t = usageTotals(r);
  expect(t.pending).toBe(0);
  expect(t.estimateUsd).toBeCloseTo(0.04 + 0.0075, 6);
});
it("not_placed at script keeps the reservation only without a script cost", () => {
  const base = {
    stage: "terminal" as const,
    outcome: "not_placed" as const,
    failedStep: "script" as const,
  };
  expect(usageTotals(record(base))).toMatchObject({ estimateUsd: 0.9, pending: 1 });
  const paid = usageTotals(
    record({ ...base, costs: { script: { estimateUsd: 0.03, source: "estimate" } } }),
  );
  expect(paid.pending).toBe(0);
  expect(paid.estimateUsd).toBeCloseTo(0.03, 6);
});
it("a stale refusal before any paid request holds nothing and counts no tokens", () => {
  const base = {
    stage: "terminal" as const,
    outcome: "not_placed" as const,
    failedStep: "script" as const,
  };
  const clean = usageTotals(record({ ...base, stepNotStarted: true }));
  expect(clean).toMatchObject({ pending: 0, estimateUsd: 0, tokens: 0 });
  expect(usageTotals(record(base))).toMatchObject({ pending: 1, estimateUsd: 0.9, tokens: 6000 });
  expect(usageTotals(record({ ...base, failedStep: "audio", stepNotStarted: true }))).toMatchObject(
    { pending: 0, estimateUsd: 0 },
  );
});
it("the zero-token clause needs a not_placed outcome (M3)", () => {
  const t = usageTotals(
    record({
      stage: "terminal",
      outcome: "unknown",
      failedStep: "script",
      stepNotStarted: true,
    }),
  );
  expect(t.tokens).toBe(6000);
});
it("a stored audio file keeps its storage allowance in the settled cost (M4)", () => {
  const t = usageTotals(
    record({
      stage: "terminal",
      outcome: "sequence_finished",
      costs: {
        audio: { estimateUsd: 0.2, credits: 1000, source: "estimate" },
        storage: { estimateUsd: 0.001, source: "estimate" },
      },
    }),
  );
  expect(t.estimateUsd).toBeCloseTo(0.201, 6);
});

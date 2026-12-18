import { describe, it, expect } from "vitest";
import { nextWake } from "../src/core/call/schedule.js";
import type { CallRecord } from "../src/core/call/types.js";
const DAY = 86400000;
const now = 1_000_000_000_000;
function rec(extra: Partial<CallRecord> = {}): CallRecord {
  return {
    key: "a".repeat(64),
    imei: "",
    number: "",
    note: "",
    eventAt: now,
    receivedAt: now - 1000,
    stage: "terminal",
    step: "done",
    claimed: false,
    generation: 1,
    deadline: 0,
    day: "2026-12-17",
    reservation: 0,
    costs: {},
    reported: true,
    ...extra,
  };
}
describe("nextWake", () => {
  it("unclaimed non-terminal runs in 1 s", () => {
    expect(nextWake(rec({ stage: "admitted", step: "script" }), now)).toBe(now + 1000);
  });
  it("claimed non-terminal wakes at its deadline", () => {
    const r = rec({ stage: "dial_submitted", claimed: true, deadline: now + 30000 });
    expect(nextWake(r, now)).toBe(now + 30000);
  });
  it("terminal, unreported with imei wakes now", () => {
    expect(nextWake(rec({ imei: "123456789012345", reported: false }), now)).toBe(now);
  });
  it("audio still present backs off 10 min", () => {
    expect(nextWake(rec({ audioKey: "call/x.wav" }), now)).toBe(now + 600000);
  });
  it("not yet erased wakes at receivedAt + 24h", () => {
    const r = rec({ imei: "123456789012345" });
    expect(nextWake(r, now)).toBe(r.receivedAt + DAY);
  });
  it("price check due wakes at max(priceCheckAt, now)", () => {
    expect(nextWake(rec({ sid: "CA1", priceCheckAt: now + 5000 }), now)).toBe(now + 5000);
    expect(nextWake(rec({ sid: "CA1", priceCheckAt: now - 5000 }), now)).toBe(now);
  });
  it("price check is not due once priced, exhausted or past 24h", () => {
    const week = rec().receivedAt + 7 * DAY;
    const priced = rec({ sid: "CA1", costs: { telephony: { estimateUsd: 1, source: "actual" } } });
    expect(nextWake(priced, now)).toBe(week);
    expect(nextWake(rec({ sid: "CA1", priceChecks: 8 }), now)).toBe(week);
    expect(nextWake(rec({ sid: "CA1", receivedAt: now - 2 * DAY }), now)).toBe(
      now - 2 * DAY + 7 * DAY,
    );
  });
  it("an old record whose audio delete keeps failing backs off 10 min, not 7d past-due", () => {
    expect(nextWake(rec({ receivedAt: now - 8 * DAY, audioKey: "call/x.wav" }), now)).toBe(
      now + 600000,
    );
  });
  it("a non-terminal record ignores terminal-only duties", () => {
    const base = {
      imei: "123456789012345",
      reported: false,
      audioKey: "call/x.wav",
      sid: "CA1",
      receivedAt: now - 8 * DAY,
    };
    expect(
      nextWake(rec({ ...base, stage: "dial_submitted", claimed: true, deadline: now + 7000 }), now),
    ).toBe(now + 7000);
    expect(nextWake(rec({ ...base, stage: "admitted", claimed: false }), now)).toBe(now + 1000);
  });
  it("fully settled record wakes at receivedAt + 7d", () => {
    const r = rec();
    expect(nextWake(r, now)).toBe(r.receivedAt + 7 * DAY);
  });
});

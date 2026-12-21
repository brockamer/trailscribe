import { describe, it, expect } from "vitest";
import { nextWake, RETRY_MAX_MS, AUDIO_DELETE_BACKOFF_MS } from "../src/core/call/schedule.js";
import { usageTotals } from "../src/core/call/accounting.js";
import type { CallRecord } from "../src/core/call/types.js";
const DAY = 86400000;
const now = 1_000_000_000_000;
function rec(extra: Partial<CallRecord> = {}): CallRecord {
  const r: CallRecord = {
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
  // Settled as account() would leave it, unless a test says otherwise.
  if (!("accounted" in extra)) r.accounted = usageTotals(r);
  return r;
}
describe("nextWake, unfinished claimed record (#388)", () => {
  const live = (deadline: number) =>
    rec({ stage: "active", step: "monitor", claimed: true, deadline });
  it("wakes on time for a future deadline (a live call's monitor)", () => {
    expect(nextWake(live(now + 30000), now)).toBe(now + 30000);
  });
  it("backs off a past deadline: 1 s, then as long as it has been overdue, capped", () => {
    expect(nextWake(live(now - 1000), now)).toBe(now + 1000);
    expect(nextWake(live(now - 8000), now)).toBe(now + 8000);
    expect(nextWake(live(now - 3_600_000), now)).toBe(now + RETRY_MAX_MS);
  });
});
describe("nextWake", () => {
  it("unclaimed non-terminal runs in 1 s", () => {
    expect(nextWake(rec({ stage: "admitted", step: "script", deadline: now + 30000 }), now)).toBe(
      now + 1000,
    );
  });
  it("unclaimed non-terminal past its deadline backs off, capped (#388)", () => {
    const u = (deadline: number) => rec({ stage: "admitted", step: "script", deadline });
    expect(nextWake(u(now - 8000), now)).toBe(now + 8000);
    expect(nextWake(u(now - 3_600_000), now)).toBe(now + RETRY_MAX_MS);
  });
  it("claimed non-terminal wakes at its deadline", () => {
    const r = rec({ stage: "dial_submitted", claimed: true, deadline: now + 30000 });
    expect(nextWake(r, now)).toBe(now + 30000);
  });
  it("terminal, unreported with imei wakes now when it has just finished", () => {
    expect(nextWake(rec({ imei: "123456789012345", reported: false, terminalAt: now }), now)).toBe(
      now,
    );
  });
  it("an unsent result backs off by as long as it has been overdue (#373)", () => {
    const unsent = (ageMs: number) =>
      nextWake(rec({ imei: "123456789012345", reported: false, terminalAt: now - ageMs }), now);
    expect(unsent(1000)).toBe(now + 1000);
    expect(unsent(4000)).toBe(now + 4000);
    expect(unsent(60000)).toBe(now + 60000);
    // Capped at 10 min, however long it has been failing.
    expect(unsent(3 * 3600000)).toBe(now + RETRY_MAX_MS);
  });
  it("an unsent result without terminalAt measures from receivedAt (#373)", () => {
    const r = rec({ imei: "123456789012345", reported: false, receivedAt: now - 5000 });
    expect(nextWake(r, now)).toBe(now + 5000);
  });
  it("the backoff never delays the 24 h erasure (#373)", () => {
    // Overdue 10 min, but the erasure is due in 1 min: the erasure wins.
    const r = rec({
      imei: "123456789012345",
      reported: false,
      receivedAt: now - DAY + 60000,
      terminalAt: now - 600000,
      audioKey: undefined,
    });
    expect(nextWake(r, now)).toBe(now + 60000);
  });
  it("audio still present backs off 10 min", () => {
    expect(nextWake(rec({ audioKey: "call/x.wav" }), now)).toBe(now + 600000);
  });
  it("not yet erased wakes at receivedAt + 24h", () => {
    const r = rec({ imei: "123456789012345" });
    expect(nextWake(r, now)).toBe(r.receivedAt + DAY);
  });
  it("price check wakes at priceCheckAt, or backs off once past due", () => {
    expect(nextWake(rec({ sid: "CA1", priceCheckAt: now + 5000 }), now)).toBe(now + 5000);
    // Past due: it ran and failed to move priceCheckAt, so it backs off (#373).
    expect(nextWake(rec({ sid: "CA1", priceCheckAt: now - 5000 }), now)).toBe(now + 5000);
  });
  it("a dialled call whose price check cannot advance backs off, not 1 s (#373)", () => {
    const r = rec({ imei: "123456789012345", reported: false, sid: "CA1", terminalAt: now - 4000 });
    expect(nextWake(r, now)).toBe(now + 4000);
  });
  it("a past-due erasure retries with backoff; an on-time one runs at once (#373)", () => {
    const erase = (receivedAt: number) => rec({ imei: "123456789012345", receivedAt });
    expect(nextWake(erase(now - DAY), now)).toBe(now);
    expect(nextWake(erase(now - DAY - 4000), now)).toBe(now + 4000);
    expect(nextWake(erase(now - 2 * DAY), now)).toBe(now + RETRY_MAX_MS);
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
    expect(
      nextWake(rec({ ...base, stage: "admitted", claimed: false, deadline: now + 30000 }), now),
    ).toBe(now + 1000);
  });
  it("a past-due 7 d delete runs at once, then backs off up to 10 min (#377)", () => {
    const del = (receivedAt: number) => nextWake(rec({ receivedAt }), now);
    expect(del(now - 7 * DAY)).toBe(now);
    expect(del(now - 7 * DAY - 4000)).toBe(now + 4000);
    expect(del(now - 9 * DAY)).toBe(now + RETRY_MAX_MS);
    // While the audio is still there the delete is not yet a duty.
    // Overdue 4 s, so without the audioKey guard this would be now + 4000.
    expect(nextWake(rec({ receivedAt: now - 7 * DAY - 4000, audioKey: "call/x.wav" }), now)).toBe(
      now + AUDIO_DELETE_BACKOFF_MS,
    );
  });
  it("a record still owing accounting retries with backoff (#377)", () => {
    expect(nextWake(rec({ terminalAt: now - 4000, accounted: undefined }), now)).toBe(now + 4000);
    expect(nextWake(rec({ terminalAt: now - 3 * 3600000, accounted: undefined }), now)).toBe(
      now + RETRY_MAX_MS,
    );
  });
  it("fully settled record wakes at receivedAt + 7d", () => {
    const r = rec();
    expect(nextWake(r, now)).toBe(r.receivedAt + 7 * DAY);
  });
});

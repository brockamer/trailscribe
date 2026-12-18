import { describe, it, expect } from "vitest";
import { formatCallOutcome, classifyStepError, isTimeout } from "../src/core/call/outcome.js";
import { applyCreateResult, MONITOR_AFTER_DIAL_MS } from "../src/core/call/create-result.js";
import { CallNotPlaced, CallRefused } from "../src/core/call/errors.js";
import { CallScriptError } from "../src/core/call/script.js";
import { BUDGET_REJECTION_MESSAGE } from "../src/core/budget.js";
import type { CallOutcome, CallRecord } from "../src/core/call/types.js";

const outcomes: CallOutcome[] = [
  "refused",
  "not_placed",
  "preparation_uncertain",
  "busy",
  "no_answer",
  "failed",
  "sequence_finished",
  "voicemail_sequence_finished",
  "playback_unconfirmed",
  "unknown",
];
const rec = (outcome: CallOutcome, reason?: string) => ({ outcome, reason }) as CallRecord;

describe("formatCallOutcome", () => {
  it.each(outcomes)("%s text is at most 160 characters", (o) => {
    expect(formatCallOutcome(rec(o)).length).toBeLessThanOrEqual(160);
  });
  it("not_placed without a reason", () => {
    expect(formatCallOutcome(rec("not_placed"))).toBe(
      "No call placed: preparation failed. No automatic retry.",
    );
  });
  it("not_placed keeps its reason", () => {
    expect(formatCallOutcome(rec("not_placed", "No call placed: voice credits are low."))).toBe(
      "No call placed: voice credits are low.",
    );
  });
  it("preparation_uncertain says no call placed", () => {
    expect(formatCallOutcome(rec("preparation_uncertain"))).toBe(
      "No call placed: preparation timed out. No automatic retry.",
    );
  });
});

describe("classifyStepError", () => {
  it.each(["preflight", "script", "audio"] as const)("generic error at %s is not_placed", (s) => {
    expect(classifyStepError(new Error("x"), s)).toEqual({ outcome: "not_placed" });
  });
  it("generic error at dial is unknown", () => {
    expect(classifyStepError(new Error("x"), "dial").outcome).toBe("unknown");
  });
  it("monitor is treated as dial", () => {
    expect(classifyStepError(new Error("x"), "monitor").outcome).toBe("unknown");
  });
  it("CallNotPlaced keeps its reply as the reason", () => {
    const e = new CallNotPlaced("No call placed. " + BUDGET_REJECTION_MESSAGE);
    expect(classifyStepError(e, "preflight")).toEqual({
      outcome: "not_placed",
      reason: "No call placed. " + BUDGET_REJECTION_MESSAGE,
    });
    expect(("No call placed. " + BUDGET_REJECTION_MESSAGE).length).toBe(84);
  });
  it("CallRefused gives refused with its reply", () => {
    expect(classifyStepError(new CallRefused("nope"), "preflight")).toEqual({
      outcome: "refused",
      reason: "nope",
    });
  });
  const SHORTEN = "No call placed: message too long to speak. Shorten the note and resend.";
  it("too_long script error maps to the shorten reply", () => {
    expect(SHORTEN.length).toBeLessThanOrEqual(160);
    expect(classifyStepError(new CallScriptError("too_long"), "script")).toEqual({
      outcome: "not_placed",
      reason: SHORTEN,
    });
  });
  it("invalid script error stays generic not_placed", () => {
    expect(classifyStepError(new CallScriptError("invalid"), "script")).toEqual({
      outcome: "not_placed",
    });
  });
  it("audio too long maps to the shorten reply at the audio step", () => {
    expect(classifyStepError(new Error("ElevenLabs audio too long"), "audio")).toEqual({
      outcome: "not_placed",
      reason: SHORTEN,
    });
  });
  it("too-long errors never override unknown at dial, monitor or done", () => {
    for (const s of ["dial", "monitor", "done"] as const) {
      expect(classifyStepError(new Error("ElevenLabs audio too long"), s).outcome).toBe("unknown");
      expect(classifyStepError(new CallScriptError("too_long"), s).outcome).toBe("unknown");
    }
  });
});

describe("timeouts", () => {
  const timeout = new Error("ElevenLabs user timeout", {
    cause: new DOMException("t", "TimeoutError"),
  });
  const reply = "No call placed: a provider timed out. Resend if still needed.";
  it("isTimeout walks the cause chain by name", () => {
    expect(isTimeout(timeout)).toBe(true);
    expect(isTimeout(new CallScriptError("invalid", undefined, { cause: timeout }))).toBe(true);
    expect(isTimeout(new DOMException("a", "AbortError"))).toBe(true);
    expect(isTimeout(new Error("x"))).toBe(false);
    expect(isTimeout("x")).toBe(false);
  });
  it.each(["preflight", "script", "audio"] as const)("%s timeout is not placed", (step) => {
    expect(classifyStepError(timeout, step)).toEqual({ outcome: "not_placed", reason: reply });
  });
  it.each(["dial", "monitor", "done"] as const)("%s timeout stays unknown", (step) => {
    expect(classifyStepError(timeout, step)).toEqual({ outcome: "unknown" });
  });
});

describe("applyCreateResult", () => {
  const sid = "CA" + "1".repeat(32);
  const base = () => ({ stage: "dial_submitted", claimed: false }) as CallRecord;
  it("binds a returned sid and goes active", () => {
    const r = base();
    expect(applyCreateResult(r, { sid }, 1000)).toEqual({ action: "bound" });
    expect(r).toMatchObject({ sid, stage: "active", step: "monitor", claimed: true });
  });
  it("a rejection with no sid asks the caller to finish, and changes nothing", () => {
    const r = base();
    expect(applyCreateResult(r, { rejected: 403 }, 1000)).toEqual({
      action: "reject",
      status: 403,
    });
    expect(r).toEqual(base());
  });
  it("a rejection with a callback-bound sid does not finish", () => {
    const r = { ...base(), sid } as CallRecord;
    const d = applyCreateResult(r, { rejected: 403 }, 1000);
    expect(d.action).toBe("ambiguous");
    expect(r.step).toBe("monitor");
    expect(r.sid).toBe(sid);
  });
  it("ambiguous goes to monitor without a sid", () => {
    const r = base();
    expect(applyCreateResult(r, { ambiguous: true }, 1000).action).toBe("ambiguous");
    expect(r.step).toBe("monitor");
    expect(r.sid).toBeUndefined();
  });
  it("keeps an earlier callback deadline when the sid binds", () => {
    const r = {
      ...base(),
      sid,
      claimed: true,
      step: "monitor",
      terminalStatus: "busy",
      deadline: 1000 + 30000,
    } as CallRecord;
    applyCreateResult(r, { sid }, 1000);
    expect(r.deadline).toBe(31000);
  });
  it("keeps an earlier callback deadline on an ambiguous result", () => {
    const r = {
      ...base(),
      sid,
      claimed: true,
      step: "monitor",
      terminalStatus: "busy",
      deadline: 1000 + 30000,
    } as CallRecord;
    applyCreateResult(r, { ambiguous: true }, 1000);
    expect(r.deadline).toBe(31000);
  });
  it("a rejection after an early callback is the ambiguous tail and keeps the deadline", () => {
    const r = {
      ...base(),
      sid,
      claimed: true,
      step: "monitor",
      terminalStatus: "busy",
      deadline: 1000 + 30000,
    } as CallRecord;
    expect(applyCreateResult(r, { rejected: 403 }, 1000)).toEqual({ action: "ambiguous" });
    expect(r.deadline).toBe(31000);
    expect(r.sid).toBe(sid);
  });
  it("without a callback a bound sid gets now plus the monitor delay", () => {
    const r = { ...base(), deadline: 5 } as CallRecord;
    applyCreateResult(r, { sid }, 1000);
    expect(r.deadline).toBe(1000 + MONITOR_AFTER_DIAL_MS);
  });
  it("without a callback the deadline is now plus the monitor delay", () => {
    const r = { ...base(), deadline: 5 } as CallRecord;
    applyCreateResult(r, { ambiguous: true }, 1000);
    expect(r.deadline).toBe(1000 + MONITOR_AFTER_DIAL_MS);
  });
  it("leaves a terminal record or a different bound sid alone", () => {
    const t = { ...base(), stage: "terminal" } as CallRecord;
    expect(applyCreateResult(t, { sid }, 1).action).toBe("none");
    const o = { ...base(), sid: "CA" + "2".repeat(32) } as CallRecord;
    expect(applyCreateResult(o, { sid }, 1).action).toBe("none");
    expect(o.sid).toBe("CA" + "2".repeat(32));
  });
});

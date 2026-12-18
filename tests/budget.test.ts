import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import {
  checkBudget,
  BUDGET_REJECTION_MESSAGE,
  ESTIMATED_POST_TOKENS,
} from "../src/core/budget.js";
import { recordTransaction } from "../src/core/ledger.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";

let env: Env;

/** Example estimate for the gating-logic tests; independent of any command's constant. */
const EST = 400;

beforeEach(() => {
  env = makeTestEnv({ DAILY_TOKEN_BUDGET: "1000" });
});

describe("checkBudget — gating logic", () => {
  test("cold day: budget allows, remaining = full budget", async () => {
    const r = await checkBudget(env, EST);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(1000);
  });

  test("two 300-token transactions still under 1000-token budget; third (estimated 400) rejected", async () => {
    await recordTransaction({
      command: "post",
      usage: { prompt_tokens: 200, completion_tokens: 100 },
      env,
    });
    let r = await checkBudget(env, EST);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(1000 - 300);

    await recordTransaction({
      command: "post",
      usage: { prompt_tokens: 200, completion_tokens: 100 },
      env,
    });
    r = await checkBudget(env, EST);
    // 600 used + 400 estimated = 1000 — at the limit, still allowed
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(1000 - 600);

    // Third transaction would push us to 900 used + 400 estimated = 1300 — rejected
    await recordTransaction({
      command: "post",
      usage: { prompt_tokens: 200, completion_tokens: 100 },
      env,
    });
    r = await checkBudget(env, EST);
    expect(r.allowed).toBe(false);
    expect(r.remaining).toBe(1000 - 900);
  });

  test("DAILY_TOKEN_BUDGET=0 disables the gate (always allowed, remaining=Infinity)", async () => {
    env = makeTestEnv({ DAILY_TOKEN_BUDGET: "0" });
    await recordTransaction({
      command: "post",
      usage: { prompt_tokens: 99999, completion_tokens: 99999 },
      env,
    });
    const r = await checkBudget(env, EST);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(Number.POSITIVE_INFINITY);
  });

  test("non-AI commands count toward usage too — every recorded transaction's prompt+completion deducts", async () => {
    // Even though !ping has zero usage, the request itself doesn't deduct;
    // usage is what counts.
    await recordTransaction({
      command: "ping",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      env,
    });
    const r = await checkBudget(env, EST);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(1000);
  });

  test("rejection message is short and actionable (≤ 80 chars, fits in a single SMS)", () => {
    expect(BUDGET_REJECTION_MESSAGE.length).toBeLessThanOrEqual(80);
    expect(BUDGET_REJECTION_MESSAGE).toMatch(/budget|cap|limit/i);
  });

  test("ESTIMATED_POST_TOKENS is the measured Opus 5.5 post total, 1100 (#263, #265)", () => {
    expect(ESTIMATED_POST_TOKENS).toBe(1100);
  });
});

test("call token reservations reduce the existing command budget", async () => {
  env.TS_CALLS = {
    idFromName: () => ({}),
    get: () => ({ fetch: async () => Response.json({ tokens: 700 }) }),
  } as unknown as DurableObjectNamespace;
  expect(await checkBudget(env, 400)).toEqual({ allowed: false, remaining: 300 });
});

describe("checkBudget — one UTC day", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("an explicit day reads that day's ledger and call totals, not today's", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T23:59:59Z"));
    await recordTransaction({
      command: "post",
      usage: { prompt_tokens: 600, completion_tokens: 300 },
      env,
    });
    vi.setSystemTime(new Date("2026-12-17T00:00:01Z"));
    const periods: string[] = [];
    const callEnv = {
      ...env,
      TS_CALLS: {
        idFromName: () => "id",
        get: () => ({
          fetch: async (url: string) => {
            periods.push(new URL(url).searchParams.get("period") ?? "");
            return new Response(JSON.stringify({ tokens: 0 }));
          },
        }),
      },
    } as unknown as Env;
    const r = await checkBudget(callEnv, 400, "2026-12-16");
    expect(r.allowed).toBe(false);
    expect(r.remaining).toBe(100);
    expect(periods).toEqual(["2026-12-16"]);
    // Default day is today (UTC): the 12-16 spend is not counted.
    periods.length = 0;
    const t = await checkBudget(callEnv, 400);
    expect(t.allowed).toBe(true);
    expect(periods).toEqual(["2026-12-17"]);
  });
});

describe("checkBudget — call totals unavailable (#340 C5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a failing TS_CALLS store fails open with call tokens 0 and one warn line", async () => {
    await recordTransaction({
      command: "post",
      usage: { prompt_tokens: 200, completion_tokens: 100 },
      env,
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const callEnv = {
      ...env,
      TS_CALLS: {
        idFromName: () => "id",
        get: () => ({ fetch: async () => new Response("down", { status: 503 }) }),
      },
    } as unknown as Env;
    const r = await checkBudget(callEnv, 400);
    expect(r).toEqual({ allowed: true, remaining: 700 });
    const lines = err.mock.calls.map((c) => JSON.parse(String(c[0])));
    const warns = lines.filter((l) => l.event === "call_totals_unavailable");
    expect(warns).toHaveLength(1);
    expect(warns[0].level).toBe("warn");
    expect(warns[0].reason).toBe("Error");
  });

  test("a thrown fetch error also fails open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const callEnv = {
      ...env,
      TS_CALLS: {
        idFromName: () => "id",
        get: () => ({
          fetch: async () => {
            throw new Error("network");
          },
        }),
      },
    } as unknown as Env;
    expect(await checkBudget(callEnv, 400)).toEqual({ allowed: true, remaining: 1000 });
  });

  test("TS_CALLS undefined never calls fetch and logs nothing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const callEnv = { ...env, TS_CALLS: undefined } as unknown as Env;
    expect(await checkBudget(callEnv, 400)).toEqual({ allowed: true, remaining: 1000 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });
});

describe("checkBudget — malformed call totals (M5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  test("a totals response without a numeric tokens counts 0 and warns once", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const callEnv = {
      ...env,
      TS_CALLS: {
        idFromName: () => "id",
        get: () => ({ fetch: async () => new Response(JSON.stringify({ requests: 1 })) }),
      },
    } as unknown as Env;
    const r = await checkBudget(callEnv, 400);
    expect(r.allowed).toBe(true);
    expect(Number.isFinite(r.remaining)).toBe(true);
    const warns = err.mock.calls
      .map((c) => JSON.parse(String(c[0])))
      .filter((l) => l.event === "call_totals_unavailable");
    expect(warns).toHaveLength(1);
    expect(warns[0].reason).toBe("invalid_totals");
  });
});

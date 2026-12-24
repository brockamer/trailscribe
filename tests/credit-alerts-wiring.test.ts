/**
 * Task 3 wiring (#272): the request's `waitUntil` becomes a provider watch that
 * reaches every provider call, and an alert never delays the webhook's 200.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import { makeExecCtx } from "./helpers/exec-ctx.js";
import type { Env } from "../src/env.js";
import type { ProviderWatch } from "../src/core/types.js";
import { alertCopy } from "../src/core/credit-alerts.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
import * as orchestratorMod from "../src/core/orchestrator.js";
import * as openrouterMod from "../src/adapters/ai/openrouter.js";
import * as replicateMod from "../src/adapters/ai/replicate.js";
import * as narrativeMod from "../src/core/narrative.js";
import * as publishMod from "../src/adapters/publish/github-pages.js";
import { appendEntry } from "../src/core/fieldlog.js";
import { handleAi } from "../src/core/commands/ai.js";
import { handleCamp } from "../src/core/commands/camp.js";
import { handleBrief } from "../src/core/commands/brief.js";
import { handlePost } from "../src/core/commands/post.js";
import { startPostImg } from "../src/core/commands/postimg.js";
import { generateNarrative, generateTrackNarrative } from "../src/core/narrative.js";

vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn(),
}));
vi.mock("../src/core/orchestrator.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/orchestrator.js")>(
    "../src/core/orchestrator.js",
  );
  return { ...actual, orchestrate: vi.fn(actual.orchestrate) };
});

const sendReplyMock = vi.mocked(sendReply);
const orchestrateMock = vi.mocked(orchestratorMod.orchestrate);
const originalFetch = globalThis.fetch;
const IMEI_A = "123456789012345";
const IMEI_B = "999999999999999";
const OR_REFUSAL_SMS = alertCopy({ provider: "openrouter", kind: "refusal", status: 402 }).sms;

function prodEnv(): Env {
  return makeTestEnv({
    TRAILSCRIBE_ENV: "production",
    IMEI_ALLOWLIST: `${IMEI_A},${IMEI_B}`,
    ADDRESS_BOOK_JSON: JSON.stringify({ aliases: { alerts: "operator@example.com" } }),
  });
}

let ts = 1666666666000;
function aiEvent(): unknown {
  ts += 1000;
  return {
    Version: "4.0",
    Events: [{ imei: IMEI_A, messageCode: 3, freeText: "!ai why", timeStamp: ts }],
  };
}

let hangResend = false;
let resendCalls: Array<Record<string, unknown>>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resendCalls = [];
  hangResend = false;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  sendReplyMock.mockReset();
  sendReplyMock.mockResolvedValue({ count: 1 });
  orchestrateMock.mockClear();
  globalThis.fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    if (u.includes("/chat/completions")) {
      return new Response('{"error":{"code":402,"message":"Insufficient credits"}}', {
        status: 402,
      });
    }
    if (u === "https://api.resend.com/emails") {
      resendCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (hangResend) return new Promise<Response>(() => {});
      return new Response('{"id":"e"}', { status: 200 });
    }
    throw new Error(`unmatched fetch: ${u}`);
  }) as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function postIpc(env: Env, body: unknown, ctx?: ExecutionContext): Promise<Response> {
  return makeApp().request(
    "/garmin/ipc",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
      },
      body: JSON.stringify(body),
    },
    env,
    ctx,
  ) as Promise<Response>;
}

const sentAlerts = () =>
  sendReplyMock.mock.calls.filter((c) => String(c[1][0]).startsWith("TrailScribe alert:"));

describe("exec-ctx helper", () => {
  test("a detached waitUntil throws Illegal invocation", () => {
    const exec = makeExecCtx();
    const w = exec.ctx.waitUntil;
    expect(() => w(Promise.resolve())).toThrow(TypeError);
    expect(() => w(Promise.resolve())).toThrow("Illegal invocation");
    exec.ctx.waitUntil(Promise.resolve());
    expect(exec.count()).toBe(1);
  });
});

describe("route level", () => {
  test("the webhook answers before a hanging alert send", async () => {
    const env = prodEnv();
    sendReplyMock.mockImplementation((async (_imei: string, msgs: string[]) =>
      msgs[0].startsWith("TrailScribe alert:")
        ? new Promise(() => {})
        : { count: 1 }) as unknown as typeof sendReply);
    hangResend = true;
    const exec = makeExecCtx(); // never drained
    const res = await Promise.race([
      postIpc(env, aiEvent(), exec.ctx),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("route waited for the alert")), 2000),
      ),
    ]);
    expect(res.status).toBe(200);
    expect(exec.count()).toBeGreaterThan(0); // work went through ctx.waitUntil as a method
    await vi.waitFor(() =>
      expect(sendReplyMock).toHaveBeenCalledWith(IMEI_A, [OR_REFUSAL_SMS], expect.anything()),
    );
  });

  test("production 402 on !ai: usual error reply, one alert per IMEI and one email after drain, muted on repeat", async () => {
    const env = prodEnv();
    const exec = makeExecCtx();
    const res = await postIpc(env, aiEvent(), exec.ctx);
    expect(res.status).toBe(200);
    expect(sendReplyMock).toHaveBeenCalledWith(
      IMEI_A,
      [expect.stringMatching(/^AI failed: HTTP 402/)],
      expect.anything(),
      { key: expect.any(String) },
    );
    expect(exec.count()).toBeGreaterThan(0); // work went through ctx.waitUntil as a method
    await exec.drain();
    const toA = sentAlerts().filter((c) => c[0] === IMEI_A);
    const toB = sentAlerts().filter((c) => c[0] === IMEI_B);
    expect(toA).toHaveLength(1);
    expect(toB).toHaveLength(1);
    expect(toA[0][1]).toEqual([OR_REFUSAL_SMS]);
    expect(resendCalls).toHaveLength(1);
    expect(JSON.stringify(resendCalls[0])).toContain(
      "TrailScribe: OpenRouter refused a request for credit",
    );

    const sentBefore = sentAlerts().length;
    const exec2 = makeExecCtx();
    await postIpc(env, aiEvent(), exec2.ctx);
    await exec2.drain();
    expect(sentAlerts()).toHaveLength(sentBefore);
    expect(resendCalls).toHaveLength(1);
    const muted = [...logSpy.mock.calls, ...errSpy.mock.calls].some((c) =>
      String(c[0]).includes("credit_alert_muted"),
    );
    expect(muted).toBe(true);
  });

  test("with an execution context orchestrate gets a watch; without one it gets none", async () => {
    const env = prodEnv();
    const exec = makeExecCtx();
    await postIpc(env, aiEvent(), exec.ctx);
    await exec.drain();
    const ctxArg = orchestrateMock.mock.calls[0][1];
    expect(typeof ctxArg.watch?.creditError).toBe("function");
    expect(typeof ctxArg.watch?.success).toBe("function");

    orchestrateMock.mockClear();
    await postIpc(env, aiEvent());
    expect(orchestrateMock.mock.calls[0][1].watch).toBeUndefined();
  });
});

describe("call sites pass the watch", () => {
  const watch: ProviderWatch = { creditError: vi.fn(), success: vi.fn() };
  const base = () => ({
    env: makeTestEnv(),
    imei: IMEI_A,
    idemKey: "k",
    origin: "https://worker.example",
    watch,
  });
  const llm402 = () => new openrouterMod.LLMError({ status: 402, message: "HTTP 402: x" });

  test("!ai passes ctx.watch to chatCompletion", async () => {
    const spy = vi.spyOn(openrouterMod, "chatCompletion").mockRejectedValue(llm402());
    await handleAi({ type: "ai", question: "q" } as never, base());
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });

  test("!camp passes ctx.watch to chatCompletion", async () => {
    const spy = vi.spyOn(openrouterMod, "chatCompletion").mockRejectedValue(llm402());
    await handleCamp({ type: "camp", query: "q" } as never, base());
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });

  test("!brief passes ctx.watch to chatCompletion", async () => {
    const spy = vi.spyOn(openrouterMod, "chatCompletion").mockRejectedValue(llm402());
    const ctx = base();
    await appendEntry(ctx.env, IMEI_A, { id: "e1", ts: Date.now(), note: "n", source: "drop" });
    await handleBrief({ type: "brief" } as never, ctx);
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });

  test("!post passes ctx.watch to generateNarrative", async () => {
    const spy = vi.spyOn(narrativeMod, "generateNarrative").mockRejectedValue(new Error("x"));
    await handlePost({ type: "post", note: "n" } as never, base());
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });

  test("!postimg passes ctx.watch to generateNarrative", async () => {
    const spy = vi.spyOn(narrativeMod, "generateNarrative").mockRejectedValue(new Error("x"));
    await startPostImg({ type: "postimg", caption: "c" } as never, base());
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });

  test("!postimg passes ctx.watch to createPrediction", async () => {
    vi.spyOn(narrativeMod, "generateNarrative").mockResolvedValue({
      title: "T",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const spy = vi
      .spyOn(replicateMod, "createPrediction")
      .mockRejectedValue(new replicateMod.ImageGenError({ status: 402, message: "x" }));
    vi.spyOn(publishMod, "publishPost").mockResolvedValue({
      url: "https://example.test/p",
      path: "p",
      sha: "s",
    } as never);
    await startPostImg({ type: "postimg", caption: "c" } as never, base());
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });

  test("generateNarrative and generateTrackNarrative pass watch to chatCompletion", async () => {
    const spy = vi.spyOn(openrouterMod, "chatCompletion").mockRejectedValue(llm402());
    const env = makeTestEnv();
    await generateNarrative({ note: "n", env, watch }).catch(() => undefined);
    expect(spy.mock.calls[0][0].watch).toBe(watch);
    spy.mockClear();
    await generateTrackNarrative({
      metrics: {
        pingCount: 14,
        startedAt: Date.parse("2026-05-02T15:51:30Z"),
        closedAt: Date.parse("2026-05-02T16:24:30Z"),
        durationSeconds: 1980,
        movingSeconds: 1980,
        distanceKm: 2.5,
        pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
        elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
        routeShape: "out-and-back",
        activityHint: "mixed",
      },
      env,
      watch,
    }).catch(() => undefined);
    expect(spy.mock.calls[0][0].watch).toBe(watch);
  });
});

/**
 * #356 — the `/garmin/ipc` token check is constant-time.
 *
 * Timing cannot be asserted in a unit test, so these tests pin the behaviour
 * the swap must keep: every wrong token (missing, empty, shorter, longer, same
 * length, a prefix of the real one) gets the same answer as before — HTTP 200
 * "ok", one `auth_fail` line, no dispatch — and the right token still passes.
 * One more case pins that an unset secret never authenticates. (`TextEncoder`
 * encodes `undefined` as empty bytes, so only an empty header could match it,
 * and that is rejected first; the app also checks the secret explicitly.)
 */
import { describe, test, expect, beforeEach, vi, type MockInstance } from "vitest";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";
import freeTextPing from "./fixtures/garmin/free-text-ping.json";

import { orchestrate } from "../src/core/orchestrator.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";

vi.mock("../src/core/orchestrator.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/orchestrator.js")>()),
  orchestrate: vi.fn(),
}));
vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn(),
}));

const orchestrateMock = vi.mocked(orchestrate);
const sendReplyMock = vi.mocked(sendReply);

let app: ReturnType<typeof makeApp>;
let spies: Array<MockInstance<(...args: unknown[]) => void>>;

beforeEach(() => {
  app = makeApp();
  orchestrateMock.mockReset();
  orchestrateMock.mockResolvedValue({ body: "pong" });
  sendReplyMock.mockReset();
  sendReplyMock.mockResolvedValue({ count: 1 });
  spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
});

async function postIpc(env: Env, token: string | undefined): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers["x-outbound-auth-token"] = token;
  return app.request(
    "/garmin/ipc",
    { method: "POST", headers, body: JSON.stringify(freeTextPing) },
    env,
  );
}

function loggedEvents(): string[] {
  return spies
    .flatMap((spy) => spy.mock.calls)
    .flatMap((call) => {
      try {
        const parsed = JSON.parse(String(call[0])) as { event?: string };
        return parsed.event ? [parsed.event] : [];
      } catch {
        return [];
      }
    });
}

async function expectRejected(env: Env, token: string | undefined): Promise<void> {
  const res = await postIpc(env, token);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
  expect(loggedEvents()).toContain("auth_fail");
  expect(loggedEvents()).not.toContain("ipc_received");
  expect(orchestrateMock).not.toHaveBeenCalled();
}

describe("#356 — /garmin/ipc token check", () => {
  test("the right token passes and the event is dispatched", async () => {
    const env = makeTestEnv();
    const res = await postIpc(env, env.GARMIN_INBOUND_TOKEN);
    expect(res.status).toBe(200);
    expect(loggedEvents()).not.toContain("auth_fail");
    expect(orchestrateMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["missing header", undefined],
    ["empty header", ""],
  ])("%s is rejected as before", async (_label, token) => {
    await expectRejected(makeTestEnv(), token);
  });

  test("a same-length wrong token is rejected", async () => {
    const env = makeTestEnv();
    const right = env.GARMIN_INBOUND_TOKEN;
    const wrong = right.slice(0, -1) + (right.endsWith("x") ? "y" : "x");
    expect(wrong).toHaveLength(right.length);
    await expectRejected(env, wrong);
  });

  test("a prefix of the right token is rejected", async () => {
    const env = makeTestEnv();
    await expectRejected(env, env.GARMIN_INBOUND_TOKEN.slice(0, -1));
  });

  test("the right token with extra characters is rejected", async () => {
    const env = makeTestEnv();
    await expectRejected(env, env.GARMIN_INBOUND_TOKEN + "0");
  });

  test.each([
    ["undefined", "undefined"],
    ["empty", ""],
    ["missing", undefined],
  ])("an unset secret never authenticates (%s header)", async (_label, token) => {
    const env = makeTestEnv();
    // Simulate a missing binding at runtime (the type says string).
    (env as unknown as Record<string, unknown>).GARMIN_INBOUND_TOKEN = undefined;
    await expectRejected(env, token);
  });
});

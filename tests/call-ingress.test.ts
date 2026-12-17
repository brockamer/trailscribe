import { it, expect, vi, afterEach } from "vitest";
import { makeApp } from "../src/app.js";
import { makeTestEnv, kvSize } from "./helpers/env.js";
import { callBindings } from "./helpers/call.js";
import type { Env } from "../src/env.js";
import fixture from "./fixtures/garmin/free-text-ping.json";
vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));
afterEach(() => vi.restoreAllMocks());
it("admits calls before generic KV and without logging raw text", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ accepted: true }));
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  const body = structuredClone(fixture);
  body.Events[0].freeText = "!call 2025550123 PRIVATE_NOTE";
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const res = await makeApp().request(
    "/garmin/ipc",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
      },
      body: JSON.stringify(body),
    },
    env as Env,
  );
  expect(res.status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
  expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_NOTE");
});
it("does not log malformed call text", async () => {
  const env = makeTestEnv();
  const body = structuredClone(fixture);
  body.Events[0].freeText = "!call PRIVATE_NOTE";
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await makeApp().request(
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
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_NOTE");
});
it.each([
  "!call: 2025550123 PRIVATE_NOTE",
  "!call2025550123 PRIVATE_NOTE",
  "! call 2025550123 PRIVATE_NOTE",
  "!CALL 2025550123 PRIVATE_NOTE",
  "  !calll 2025550123 PRIVATE_NOTE",
])("never logs digits or note of loose call text %s", async (text) => {
  const env = makeTestEnv();
  const body = structuredClone(fixture);
  body.Events[0].freeText = text;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await makeApp().request(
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
  );
  const logged = JSON.stringify(log.mock.calls);
  expect(logged).not.toContain("PRIVATE_NOTE");
  expect(logged).not.toContain("2025550123");
});
it("still logs ordinary command text", async () => {
  const env = makeTestEnv();
  const body = structuredClone(fixture);
  body.Events[0].freeText = "!post hello";
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await makeApp().request(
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
  );
  expect(JSON.stringify(log.mock.calls)).toContain("!post hello");
});
it("does not admit a call refused while disabled when redelivered after enabling", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ accepted: true }));
  const env = makeTestEnv({ CALL_ENABLED: "false" });
  const body = structuredClone(fixture);
  body.Events[0].freeText = "!call 2025550123 PRIVATE_NOTE";
  const post = () =>
    makeApp().request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: JSON.stringify(body),
      },
      env as Env,
    );
  await post();
  Object.assign(env, callBindings(), {
    CALL_ENABLED: "true",
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const res = await post();
  expect(res.status).toBe(200);
  expect(fetch).not.toHaveBeenCalled();
  const lines = log.mock.calls.map((c) => String(c[0]));
  const skipped = lines.filter((l) => l.includes("call_replay_skipped"));
  expect(skipped).toHaveLength(1);
  expect(Object.keys(JSON.parse(skipped[0]!)).sort()).toEqual(
    ["event", "key", "level", "ts"].filter((k) => k in JSON.parse(skipped[0]!)),
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_NOTE");
  expect(JSON.stringify(log.mock.calls)).not.toContain("2025550123");
});

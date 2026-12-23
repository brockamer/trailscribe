import { it, expect, vi, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { makeApp } from "../src/app.js";
import { makeTestEnv, kvSize } from "./helpers/env.js";
import { callBindings } from "./helpers/call.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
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
it("still logs the text of an unknown command", async () => {
  const env = makeTestEnv();
  const body = structuredClone(fixture);
  body.Events[0].freeText = "!pst hello";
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
  expect(JSON.stringify(log.mock.calls)).toContain("!pst hello");
});
async function disabledThenEnabled(failFirstSend: boolean) {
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
  const send = vi.mocked(sendReply);
  send.mockClear();
  if (failFirstSend) send.mockRejectedValueOnce(new Error("send down"));
  await post();
  const afterFirst = send.mock.calls.length;
  const firstText = JSON.stringify(send.mock.calls);
  if (!failFirstSend) await post();
  const afterSecond = send.mock.calls.length;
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
  return { res, fetch, log, afterFirst, afterSecond, firstText };
}

it("does not admit a call refused while disabled when redelivered after enabling", async () => {
  const { res, fetch, log, afterFirst, afterSecond, firstText } = await disabledThenEnabled(false);
  expect(res.status).toBe(200);
  expect(fetch).not.toHaveBeenCalled();
  expect(afterFirst).toBe(1);
  expect(firstText).toContain("Calls are not available.");
  expect(afterSecond).toBe(1);
  const lines = log.mock.calls.map((c) => String(c[0]));
  const skipped = lines.filter((l) => l.includes("call_replay_skipped"));
  expect(skipped).toHaveLength(1);
  expect(Object.keys(JSON.parse(skipped[0]!)).sort()).toEqual(["event", "key", "level", "ts"]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_NOTE");
  expect(JSON.stringify(log.mock.calls)).not.toContain("2025550123");
});

it("a failed refusal send still blocks admission after enabling", async () => {
  const { res, fetch, log } = await disabledThenEnabled(true);
  expect(res.status).toBe(200);
  expect(fetch).not.toHaveBeenCalled();
  const lines = log.mock.calls.map((c) => String(c[0]));
  expect(lines.filter((l) => l.includes("call_replay_skipped"))).toHaveLength(1);
});

it("a call admitted while enabled gets the disabled reply, not a second admission, when redelivered after disabling", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ accepted: true }));
  const env = makeTestEnv({
    ...callBindings(),
    CALL_ENABLED: "true",
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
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
  vi.spyOn(console, "log").mockImplementation(() => {});
  const send = vi.mocked(sendReply);
  send.mockClear();
  await post();
  expect(fetch).toHaveBeenCalledTimes(1);
  Object.assign(env, { CALL_ENABLED: "false" });
  const res = await post();
  expect(res.status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(send.mock.calls)).toContain("Calls are not available.");
});

async function postCall(env: Env) {
  const body = structuredClone(fixture);
  body.Events[0].freeText = "!call 2025550123 PRIVATE_NOTE";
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
  );
}

it("a failed tombstone write is logged, the refusal still goes out, and the answer is 200", async () => {
  const env = makeTestEnv({ CALL_ENABLED: "false" });
  vi.spyOn(env.TS_IDEMPOTENCY, "put").mockRejectedValueOnce(new Error("PRIVATE_KV_ERR 2025550123"));
  const send = vi.mocked(sendReply);
  send.mockClear();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await postCall(env as Env);
  expect(res.status).toBe(200);
  expect(JSON.stringify(send.mock.calls)).toContain("Calls are not available.");
  const line = log.mock.calls
    .map((c) => String(c[0]))
    .find((l) => l.includes("call_tombstone_failed"))!;
  expect(Object.keys(JSON.parse(line)).sort()).toEqual(["event", "key", "level", "ts"]);
  expect(JSON.parse(line).level).toBe("error");
  const all = JSON.stringify(log.mock.calls);
  for (const s of ["PRIVATE_NOTE", "2025550123", "PRIVATE_KV_ERR"]) expect(all).not.toContain(s);
});

it("a failed replay-guard read fails closed: logged, 200, nothing admitted", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ accepted: true }));
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  vi.spyOn(env.TS_IDEMPOTENCY, "get").mockRejectedValue(new Error("PRIVATE_KV_ERR 2025550123"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await postCall(env as Env);
  expect(res.status).toBe(200);
  expect(fetch).not.toHaveBeenCalled();
  const line = log.mock.calls
    .map((c) => String(c[0]))
    .find((l) => l.includes("call_replay_check_failed"))!;
  expect(Object.keys(JSON.parse(line)).sort()).toEqual(["event", "key", "level", "ts"]);
  expect(JSON.parse(line).level).toBe("error");
  const all = JSON.stringify(log.mock.calls);
  for (const s of ["PRIVATE_NOTE", "2025550123", "PRIVATE_KV_ERR"]) expect(all).not.toContain(s);
});

function expectAdmissionLog(logs: string, reason: string) {
  const line = (JSON.parse(logs) as unknown[][])
    .map((c) => String(c[0]))
    .find((l) => l.includes("call_admission_failed"))!;
  expect(Object.keys(JSON.parse(line)).sort()).toEqual(["event", "key", "level", "reason", "ts"]);
  expect(JSON.parse(line).reason).toBe(reason);
}

async function admissionFailure(fetch: ReturnType<typeof vi.fn>) {
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  const send = vi.mocked(sendReply);
  send.mockClear();
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await postCall(env as Env);
  const logs = JSON.stringify([...out.mock.calls, ...err.mock.calls]);
  return { res, send, logs, fetch };
}

it("a rejected admission request replies that it is not confirmed", async () => {
  const { res, send, logs } = await admissionFailure(
    vi.fn().mockRejectedValue(new Error("PRIVATE_NET 2025550123")),
  );
  expect(res.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  const text = JSON.stringify(send.mock.calls);
  expect(text).toContain("Call request not confirmed; it may still run. Check before resending.");
  expect(text).not.toContain("No call placed");
  expectAdmissionLog(logs, "unconfirmed");
  for (const s of ["PRIVATE_NOTE", "2025550123", "PRIVATE_NET"]) expect(logs).not.toContain(s);
});

it("an HTTP 500 from admission is ambiguous, not a definite refusal", async () => {
  const { send } = await admissionFailure(
    vi.fn().mockResolvedValue(new Response(null, { status: 500 })),
  );
  expect(JSON.stringify(send.mock.calls)).toContain("Call request not confirmed");
});

it("an HTTP 400 from admission replies that no call was placed", async () => {
  const { res, send, logs } = await admissionFailure(
    vi.fn().mockResolvedValue(new Response(null, { status: 400 })),
  );
  expect(res.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(send.mock.calls)).toContain("No call placed: request not accepted.");
  expectAdmissionLog(logs, "rejected");
  for (const s of ["PRIVATE_NOTE", "2025550123"]) expect(logs).not.toContain(s);
});

it("a failed admission reply is checkpointed, so a redelivery is not re-admitted", async () => {
  const fetch = vi.fn().mockRejectedValue(new Error("down"));
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await postCall(env as Env);
  await postCall(env as Env);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("a failed admission reply send is logged, answers 200 and a redelivery is not re-admitted", async () => {
  const send = vi.mocked(sendReply);
  send.mockRejectedValueOnce(new Error("send down"));
  const fetch = vi.fn().mockRejectedValue(new Error("down"));
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await postCall(env as Env);
  expect(res.status).toBe(200);
  await postCall(env as Env);
  expect(fetch).toHaveBeenCalledTimes(1);
});

const SEVEN_DAYS = 7 * 86400;
function idemPuts(env: ReturnType<typeof makeTestEnv>) {
  const put = vi.spyOn(env.TS_IDEMPOTENCY, "put");
  return () => put.mock.calls.filter((c) => String(c[0]).startsWith("idem:"));
}

it("a disabled-calls refusal sends without transport retries, with one 7-day tombstone write", async () => {
  const env = makeTestEnv({ CALL_ENABLED: "false" });
  const puts = idemPuts(env);
  const send = vi.mocked(sendReply);
  send.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  const res = await postCall(env as Env);
  expect(res.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![3]).toMatchObject({ retryPolicy: "none" });
  expect(puts()).toHaveLength(1);
  expect(puts()[0]![2]).toMatchObject({ expirationTtl: SEVEN_DAYS });
});

it("an admission-failure reply sends without transport retries, with one 7-day tombstone write", async () => {
  const fetch = vi.fn().mockRejectedValue(new Error("down"));
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALL_AUDIO: {} as R2Bucket,
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  const puts = idemPuts(env);
  const send = vi.mocked(sendReply);
  send.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await postCall(env as Env);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![3]).toMatchObject({ retryPolicy: "none" });
  expect(puts()).toHaveLength(1);
  expect(puts()[0]![2]).toMatchObject({ expirationTtl: SEVEN_DAYS });
});

it.each(["GET", "HEAD"])("%s audio reaches the DO only for a 64-hex key", async (method) => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  const env = makeTestEnv({
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  const get = (key: string) =>
    makeApp().request(`/call/audio/${key}?token=t`, { method }, env as Env);
  const bad = ["a".repeat(63), "a".repeat(65), "A".repeat(64), "call%2Ftest.wav"];
  for (const key of bad) expect((await get(key)).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
  expect((await get("0f".repeat(32))).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("a signed Twilio form is still readable by the route; an oversized one never reaches the DO", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  const env = makeTestEnv({
    ...callBindings(),
    TS_CALLS: {
      idFromName: () => ({}),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  });
  const config = parseCallConfig(callBindings())!;
  const url = `${config.CALL_PUBLIC_ORIGIN}/twilio/call/status?key=k&token=t`;
  const post = async (fields: Record<string, string>) => {
    const content =
      url +
      Object.keys(fields)
        .sort()
        .map((k) => k + fields[k])
        .join("");
    const hmac = createHmac("sha1", config.TWILIO_AUTH_TOKEN).update(content).digest("base64");
    return makeApp().request(
      url,
      {
        method: "POST",
        headers: {
          "X-Twilio-Signature": hmac,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(fields).toString(),
      },
      env as Env,
    );
  };
  expect((await post({ CallStatus: "completed" })).status).toBe(204);
  const sent = JSON.parse(fetch.mock.calls[0]![1].body as string);
  expect(sent).toMatchObject({ CallStatus: "completed", key: "k", token: "t", kind: "status" });
  expect((await post({ Pad: "x".repeat(16384) })).status).toBe(403);
  expect(fetch).toHaveBeenCalledTimes(1);
});

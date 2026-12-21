import { sha256Hex } from "../src/core/idempotency.js";
import { env, runInDurableObject, fetchMock } from "cloudflare:test";
import { it, expect, afterEach, vi } from "vitest";
import type { Env } from "../src/env.js";
import type { CallRecord } from "../src/core/call/types.js";
import type { CallCoordinator } from "../src/core/call/coordinator.js";
const bindings = env as unknown as Env;
const stubs: DurableObjectStub[] = [];
function stub() {
  const s = bindings.TS_CALLS!.get(bindings.TS_CALLS!.newUniqueId());
  stubs.push(s);
  return s;
}
function record(): CallRecord {
  return {
    key: "a".repeat(64),
    imei: "123456789012345",
    number: "+12025550124",
    note: "hello",
    eventAt: Date.now(),
    receivedAt: Date.now(),
    stage: "dial_submitted",
    step: "dial",
    claimed: true,
    generation: 1,
    deadline: Date.now() + 30000,
    day: new Date().toISOString().slice(0, 10),
    reservation: 900000,
    costs: {},
    token: "test-correlation",
    mediaToken: "media",
    audioKey: "call/test.wav",
  };
}
async function seed(s: DurableObjectStub, r: CallRecord) {
  r.tokenHash = await sha256Hex(r.token ?? "");
  await runInDurableObject(s, async (_instance, state) => {
    await state.storage.put("call:" + r.key, r);
    await state.storage.put("active", r.key);
  });
}
async function read(s: DurableObjectStub) {
  return runInDurableObject(s, async (_instance, state) =>
    state.storage.get<CallRecord>("call:" + "a".repeat(64)),
  );
}
function event(s: DurableObjectStub, extra: Record<string, string> = {}) {
  return s.fetch("https://internal/event", {
    method: "POST",
    body: JSON.stringify({
      key: "a".repeat(64),
      token: "test-correlation",
      kind: "status",
      AccountSid: "AC" + "0".repeat(32),
      CallSid: "CA" + "1".repeat(32),
      To: "+12025550124",
      From: "+12025550123",
      CallStatus: "ringing",
      ...extra,
    }),
  });
}
afterEach(async () => {
  for (const s of stubs.splice(0))
    await runInDurableObject(s, async (_i, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  fetchMock.deactivate();
});
it("durably coalesces concurrent replay admissions", async () => {
  const s = stub();
  const r = record();
  const call = () => s.fetch("https://internal/admit", { method: "POST", body: JSON.stringify(r) });
  expect((await Promise.all([call(), call()])).map((r) => r.status)).toEqual([200, 200]);
  await runInDurableObject(s, async (_instance, state) => {
    expect((await state.storage.list({ prefix: "call:" })).size).toBe(1);
    await state.storage.deleteAlarm();
  });
});
it("binds an early signed callback and rejects a second SID", async () => {
  const s = stub();
  await seed(s, record());
  expect((await event(s)).status).toBe(200);
  expect((await read(s))?.sid).toBe("CA" + "1".repeat(32));
  expect((await event(s, { CallSid: "CA" + "2".repeat(32) })).status).toBe(403);
});
it("rejects callback account, destination and correlation mismatch", async () => {
  const s = stub();
  await seed(s, record());
  for (const e of [
    { AccountSid: "AC" + "2".repeat(32) },
    { To: "+12025550125" },
    { token: "bad" },
  ] as Record<string, string>[])
    expect((await event(s, e)).status).toBeGreaterThanOrEqual(400);
  expect((await read(s))?.sid).toBeUndefined();
});
it("only serves playback instructions once for a bound call", async () => {
  const s = stub();
  await seed(s, record());
  const first = await event(s, { kind: "twiml", AnsweredBy: "human" });
  expect(await first.text()).toContain("<Play>");
  expect(await (await event(s, { kind: "twiml", AnsweredBy: "human" })).text()).not.toContain(
    "<Play>",
  );
});
it.each([
  [80, '<Pause length="1"/><Play loop="2">'],
  [81, '<Pause length="1"/><Play>'],
  [undefined, '<Pause length="1"/><Play>'],
])("pauses then plays with loop by duration %s", async (audioSeconds, expected) => {
  const s = stub();
  await seed(s, { ...record(), audioSeconds });
  const xml = await (await event(s, { kind: "twiml", AnsweredBy: "human" })).text();
  expect(xml).toContain(expected);
  expect(xml).toContain("<Redirect");
  expect(xml).toContain("<Hangup/>");
});
it("logs only the AnsweredBy value", async () => {
  const s = stub();
  await seed(s, record());
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: unknown) => void lines.push(String(m));
  try {
    await event(s, { kind: "twiml", AnsweredBy: "human" });
  } finally {
    console.log = orig;
  }
  const line = lines.find((l) => l.includes("call_answered_by"))!;
  expect(JSON.parse(line)).toEqual({
    event: "call_answered_by",
    level: "info",
    key: "a".repeat(64),
    answeredBy: "human",
  });
  expect(line).not.toMatch(/\+\d|test-correlation|media|CA1/);
});
it("rejects media after terminal state", async () => {
  const s = stub();
  await seed(s, { ...record(), stage: "terminal" });
  expect(
    (await s.fetch("https://internal/media?key=" + "a".repeat(64) + "&token=media")).status,
  ).toBe(404);
});
it("does not retry an ambiguous create request on a repeated alarm", async () => {
  const s = stub();
  await seed(s, { ...record(), claimed: false, stage: "audio_ready" });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", method: "POST" })
    .replyWithError(new Error("response lost"));
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  const r = await read(s);
  expect(r?.claimed).toBe(true);
  expect(r?.step).toBe("monitor");
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  expect((await read(s))?.sid).toBeUndefined();
  fetchMock.assertNoPendingInterceptors();
});
it("a rejected Twilio create (400) ends as not placed and frees the slot", async () => {
  const s = stub();
  await seed(s, { ...record(), claimed: false, stage: "audio_ready" });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", method: "POST" })
    .reply(400, "PRIVATE-BODY");
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: unknown) => void lines.push(String(m));
  try {
    await runInDurableObject(s, async (instance, state) => {
      await (instance as CallCoordinator).alarm();
      expect(await state.storage.get("active")).toBeUndefined();
    });
  } finally {
    console.log = orig;
  }
  const r = await read(s);
  expect(r?.outcome).toBe("not_placed");
  expect(r?.failedStep).toBe("dial");
  expect(r?.reason).toBe("No call placed: the phone provider refused the call. No retry.");
  const line = lines.find((l) => l.includes("call_create_rejected"))!;
  const logged = JSON.parse(line);
  expect(Object.keys(logged).sort()).toEqual(["event", "key", "level", "status"]);
  expect(logged).toMatchObject({ event: "call_create_rejected", status: 400 });
  expect(line).not.toMatch(/PRIVATE/);
  fetchMock.assertNoPendingInterceptors();
});
it("a 503 Twilio create is not rejected and stays ambiguous at the monitor step", async () => {
  const s = stub();
  await seed(s, { ...record(), claimed: false, stage: "audio_ready" });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", method: "POST" })
    .reply(503, "x");
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  const r = await read(s);
  expect(r?.step).toBe("monitor");
  expect(r?.outcome).toBeUndefined();
  expect(r?.sid).toBeUndefined();
  fetchMock.assertNoPendingInterceptors();
});
it("does not dial when the audio is too old to play", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    claimed: false,
    stage: "audio_ready",
    receivedAt: Date.now() - 13 * 60000,
    deadline: Date.now() + 30000,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", method: "POST" })
    .reply(201, { sid: "CA" + "1".repeat(32) });
  await runInDurableObject(s, async (instance, state) => {
    await (instance as CallCoordinator).alarm();
    expect(await state.storage.get("active")).toBeUndefined();
  });
  const r = await read(s);
  expect(r?.outcome).toBe("not_placed");
  expect(r?.failedStep).toBe("dial");
  expect(r?.reason).toBe(
    "No call placed: the message got too old to play. Resend if still needed.",
  );
  expect(r?.sid).toBeUndefined();
  // The dial interceptor is still unconsumed: no Twilio request was made.
  expect(() => fetchMock.assertNoPendingInterceptors()).toThrow();
  // Drain it so it cannot leak into the next test.
  await fetch("https://api.twilio.com/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", {
    method: "POST",
  });
  fetchMock.assertNoPendingInterceptors();
});
it("a failed write of a successful create result leaves the call for the monitor and never redials", async () => {
  const s = stub();
  await seed(s, { ...record(), claimed: false, stage: "audio_ready" });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", method: "POST" })
    .reply(201, { sid: "CA" + "1".repeat(32) });
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: unknown) => void lines.push(String(m));
  try {
    await runInDurableObject(s, async (instance, state) => {
      const c = instance as unknown as {
        change: (key: string, fn: (r: CallRecord) => void) => Promise<CallRecord | undefined>;
      };
      const real = c.change.bind(c);
      let n = 0;
      c.change = (key, fn) => {
        n++;
        // Calls: 1 claim, 2 dial_submitted, 3 the create-result write.
        if (n === 3) return Promise.reject(new Error("PRIVATE storage failure"));
        return real(key, fn);
      };
      await (instance as CallCoordinator).alarm();
      expect(n).toBeGreaterThanOrEqual(3);
      expect(await state.storage.get("active")).toBe("a".repeat(64));
    });
  } finally {
    console.log = orig;
  }
  const r = await read(s);
  expect(r?.stage).toBe("dial_submitted");
  expect(r?.outcome).toBeUndefined();
  expect(r?.claimed).toBe(true);
  expect(r?.tokenHash).toBeDefined();
  const line = lines.find((l) => l.includes("call_create_result_write_failed"))!;
  expect(Object.keys(JSON.parse(line)).sort()).toEqual(["event", "key", "level", "step"]);
  expect(line).not.toMatch(/PRIVATE|2025550124/);
  // The alarm routes the record to the monitor once the deadline passes; no second POST.
  await runInDurableObject(s, async (instance, state) => {
    await state.storage.put("call:" + "a".repeat(64), { ...r, deadline: Date.now() - 1 });
    await (instance as CallCoordinator).alarm();
  });
  expect((await read(s))?.outcome).not.toBe("not_placed");
  fetchMock.assertNoPendingInterceptors();
});
it("a create-rejection finish with a bound SID still downgrades to unknown", async () => {
  const s = stub();
  await seed(s, { ...record(), sid: "CA" + "1".repeat(32), stage: "dial_submitted" });
  await runInDurableObject(s, async (instance) => {
    await (
      instance as unknown as {
        finish: (...a: unknown[]) => Promise<void>;
      }
    ).finish("a".repeat(64), "not_placed", "No call placed.", undefined, "dial", {
      createRejected: true,
    });
  });
  const r = await read(s);
  expect(r?.stage).toBe("terminal");
  expect(r?.outcome).toBe("unknown");
  expect(r?.reason).toBeUndefined();
});
it("dials when the audio is 5 minutes old (too old control)", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    claimed: false,
    stage: "audio_ready",
    receivedAt: Date.now() - 5 * 60000,
    deadline: Date.now() + 30000,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls.json", method: "POST" })
    .reply(201, { sid: "CA" + "1".repeat(32) });
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  expect((await read(s))?.sid).toBe("CA" + "1".repeat(32));
  fetchMock.assertNoPendingInterceptors();
});
it("expired preparation frees the active slot without a provider request", async () => {
  const s = stub();
  await seed(s, { ...record(), stage: "preparing_audio", step: "audio", deadline: Date.now() - 1 });
  await runInDurableObject(s, async (instance, state) => {
    await (instance as CallCoordinator).alarm();
    expect(await state.storage.get("active")).toBeUndefined();
  });
  expect((await read(s))?.outcome).toBe("preparation_uncertain");
});
it("atomically binds only one of two racing callback SIDs", async () => {
  const s = stub();
  await seed(s, record());
  const responses = await Promise.all([event(s), event(s, { CallSid: "CA" + "2".repeat(32) })]);
  expect(responses.map((x) => x.status).sort()).toEqual([200, 403]);
});
it("keeps reconciliation alive after playback finishes", async () => {
  const s = stub();
  await seed(s, { ...record(), twimlClaimed: true, mediaServed: true });
  expect((await event(s, { kind: "finished", CallStatus: "in-progress" })).status).toBe(200);
  const r = await read(s);
  expect(r?.sequenceFinished).toBe(true);
  expect(r?.stage).not.toBe("terminal");
  expect(r?.step).toBe("monitor");
});
it("playback finished without a served media GET leaves the marker unset", async () => {
  const s = stub();
  await seed(s, { ...record(), twimlClaimed: true });
  expect((await event(s, { kind: "finished", CallStatus: "in-progress" })).status).toBe(200);
  const r = await read(s);
  expect(r?.sequenceFinished).not.toBe(true);
  expect(r?.step).toBe("monitor");
});
it.each(["GET", "HEAD"])(
  "playback media %s sets the served marker only for GET",
  async (method) => {
    const s = stub();
    await seed(s, record());
    await runInDurableObject(s, async (instance) => {
      await (instance as unknown as { env: Env }).env.TS_CALL_AUDIO!.put("call/test.wav", "RIFF");
    });
    const res = await s.fetch(`https://internal/media?key=${"a".repeat(64)}&token=media`, {
      method,
    });
    expect(res.status).toBe(200);
    expect((await read(s))?.mediaServed === true).toBe(method === "GET");
  },
);
it.each([
  ["bytes=0-1", false],
  ["bytes=2-", true],
  ["bytes=-1", true],
  ["bytes=0-3", true],
])("a range %s sets the served marker: %s", async (range, marked) => {
  const s = stub();
  await seed(s, record());
  await bindings.TS_CALL_AUDIO!.put("call/test.wav", new Uint8Array([1, 2, 3, 4]));
  const res = await s.fetch(`https://internal/media?key=${"a".repeat(64)}&token=media`, {
    headers: { Range: range },
  });
  expect(res.status).toBe(206);
  expect((await read(s))?.mediaServed === true).toBe(marked);
  await bindings.TS_CALL_AUDIO!.delete("call/test.wav");
});
it.each(["completed", "ringing"])(
  "does not count playback finished when the call was already %s (hang-up mid-message)",
  async (status) => {
    const s = stub();
    await seed(s, { ...record(), twimlClaimed: true, mediaServed: true });
    const lines: string[] = [];
    const orig = console.log;
    console.log = (m: unknown) => void lines.push(String(m));
    try {
      expect((await event(s, { kind: "finished", CallStatus: status })).status).toBe(200);
    } finally {
      console.log = orig;
    }
    const r = await read(s);
    expect(r?.sequenceFinished).not.toBe(true);
    expect(r?.step).toBe("monitor");
    const line = lines.find((l) => l.includes("call_sequence_end"));
    expect(JSON.parse(line!)).toEqual({
      event: "call_sequence_end",
      level: "info",
      key: "a".repeat(64),
      callStatus: status,
    });
  },
);
it("reconciles a late price exactly once on the original month and day", async () => {
  const s = stub();
  const day = "2026-10-31";
  const sid = "CA" + "1".repeat(32);
  await seed(s, {
    ...record(),
    day,
    stage: "terminal",
    outcome: "sequence_finished",
    reported: true,
    sid,
    costs: { audio: { estimateUsd: 0.2, source: "estimate" } },
    quote: {
      e164: "+12025550124",
      country: "US",
      perMinuteUsd: 0.02,
      detectionUsd: 0.0075,
      verifiedAt: Date.now(),
    },
  });
  const totals = async (period: string) =>
    (await s.fetch("https://internal/totals?period=" + period)).json() as Promise<{
      estimateUsd: number;
      pending: number;
    }>;
  expect((await totals(day)).estimateUsd).toBeCloseTo(0.3075);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({
      path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls/" + sid + ".json",
      method: "GET",
    })
    .reply(200, { sid, status: "completed", price: "-0.02", price_unit: "USD" });
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
    await (instance as CallCoordinator).alarm();
  });
  expect((await totals(day)).estimateUsd).toBeCloseTo(0.2275);
  expect(await totals(day.slice(0, 7))).toEqual(await totals(day));
  expect((await totals(day)).pending).toBe(0);
  fetchMock.assertNoPendingInterceptors();
});
it("late synthesis cannot revive a timed-out attempt or retain audio", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    stage: "preparing_audio",
    step: "audio",
    claimed: false,
    script: "An automated message from Example. Hello.",
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const eleven = fetchMock.get("https://api.elevenlabs.io");
  eleven
    .intercept({ path: "/v1/user/subscription", method: "GET" })
    .reply(200, { status: "active", character_count: 0, character_limit: 10000 });
  eleven
    .intercept({ path: "/v1/voices/example", method: "GET" })
    .reply(200, { voice_id: "example" });
  eleven
    .intercept({ path: "/v1/models", method: "GET" })
    .reply(200, [{ model_id: "eleven_multilingual_v2", can_do_text_to_speech: true }]);
  eleven
    .intercept({ path: "/v1/text-to-speech/example?output_format=ulaw_8000", method: "POST" })
    .reply(200, "xx")
    .delay(150);
  const first = runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  await runInDurableObject(s, async (instance, state) => {
    const r = await state.storage.get<CallRecord>("call:" + "a".repeat(64));
    expect(r?.claimed).toBe(true);
    await state.storage.put("call:" + r!.key, { ...r, deadline: Date.now() - 1 });
    await (instance as CallCoordinator).alarm();
  });
  await first;
  expect((await read(s))?.stage).toBe("terminal");
  expect((await read(s))?.outcome).toBe("preparation_uncertain");
  expect(await bindings.TS_CALL_AUDIO!.get("call/" + "a".repeat(64) + ".wav")).toBeNull();
  fetchMock.assertNoPendingInterceptors();
});
it("the audio step stores the audio and writes the audio and storage costs", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    stage: "preparing_audio",
    step: "audio",
    claimed: false,
    script: "An automated message from Example. Hello.",
    deadline: Date.now() + 30000,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const eleven = fetchMock.get("https://api.elevenlabs.io");
  eleven
    .intercept({ path: "/v1/user/subscription", method: "GET" })
    .reply(200, { status: "active", character_count: 0, character_limit: 10000 });
  eleven
    .intercept({ path: "/v1/voices/example", method: "GET" })
    .reply(200, { voice_id: "example" });
  eleven
    .intercept({ path: "/v1/models", method: "GET" })
    .reply(200, [{ model_id: "eleven_multilingual_v2", can_do_text_to_speech: true }]);
  eleven
    .intercept({ path: "/v1/text-to-speech/example?output_format=ulaw_8000", method: "POST" })
    .reply(200, "xx");
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  const got = await read(s);
  expect(got?.stage).toBe("audio_ready");
  expect(got?.costs.audio?.source).toBe("estimate");
  expect(got?.costs.storage?.source).toBe("estimate");
  expect(got?.costs.storage?.estimateUsd).toBe(
    JSON.parse(bindings.CALL_RATES_JSON as string).storageAllowanceUsd,
  );
  fetchMock.assertNoPendingInterceptors();
});
it("erases sensitive fields after a day while keeping a replay tombstone", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    stage: "terminal",
    outcome: "refused",
    reported: true,
    receivedAt: Date.now() - 86400001,
    quote: {
      e164: "+12025550124",
      country: "US",
      perMinuteUsd: 0.02,
      detectionUsd: 0.0075,
      verifiedAt: 0,
    },
  });
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  const r = await read(s);
  expect(r?.note).toBe("");
  expect(r?.number).toBe("");
  expect(r?.imei).toBe("");
  expect(r?.quote?.e164).toBe("");
  expect(r?.key).toBe("a".repeat(64));
});
it("supports scoped audio GET, HEAD and byte ranges", async () => {
  const s = stub();
  await seed(s, record());
  await bindings.TS_CALL_AUDIO!.put("call/test.wav", new Uint8Array([1, 2, 3, 4]));
  const url = "https://internal/media?key=" + "a".repeat(64) + "&token=media";
  const head = await s.fetch(url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(head.headers.get("Content-Length")).toBe("4");
  const part = await s.fetch(url, { headers: { Range: "bytes=1-2" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("Content-Range")).toBe("bytes 1-2/4");
  expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([2, 3]);
  await bindings.TS_CALL_AUDIO!.delete("call/test.wav");
});
it("retains estimated telephony usage and pending count after private identifier erasure", async () => {
  const s = stub();
  const day = new Date().toISOString().slice(0, 10);
  await seed(s, {
    ...record(),
    stage: "terminal",
    outcome: "sequence_finished",
    reported: true,
    sid: "CA" + "1".repeat(32),
    receivedAt: Date.now() - 86400001,
    costs: { audio: { estimateUsd: 0.2, source: "estimate" } },
    quote: {
      e164: "+12025550124",
      country: "US",
      perMinuteUsd: 0.02,
      detectionUsd: 0.0075,
      verifiedAt: 0,
    },
  });
  const totals = async () => (await s.fetch("https://internal/totals?period=" + day)).json();
  const before = await totals();
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  expect((await read(s))?.sid).toBeUndefined();
  expect(await totals()).toEqual(before);
});
it.each(["busy", "no-answer", "completed"])(
  "uses signed terminal %s evidence when status polling fails",
  async (status) => {
    const s = stub();
    await seed(s, record());
    expect((await event(s, { CallStatus: status })).status).toBe(200);
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock
      .get("https://api.twilio.com")
      .intercept({
        path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls/CA" + "1".repeat(32) + ".json",
        method: "GET",
      })
      .replyWithError(new Error("unavailable"));
    await runInDurableObject(s, async (instance, state) => {
      const r = await state.storage.get<CallRecord>("call:" + "a".repeat(64));
      await state.storage.put("call:" + r!.key, {
        ...r,
        deadline: Date.now() - 1,
        monitorAttempt: 2,
      });
      await (instance as CallCoordinator).alarm();
    });
    expect((await read(s))?.outcome).toBe(
      status === "busy" ? "busy" : status === "no-answer" ? "no_answer" : "playback_unconfirmed",
    );
    fetchMock.assertNoPendingInterceptors();
  },
);
it("R2 deletion failures do not prevent result delivery or timed private-data erasure", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    stage: "terminal",
    outcome: "busy",
    reported: false,
    receivedAt: Date.now() - 86400001,
  });
  await runInDurableObject(s, async (instance, state) => {
    const coordinator = instance as CallCoordinator;
    // Replace only the R2 seam; storage, transactions and alarm execution remain real.
    const owner = coordinator as unknown as { env: Env };
    const original = owner.env;
    owner.env = {
      ...original,
      TS_CALL_AUDIO: {
        delete: async () => {
          throw new Error("R2 unavailable");
        },
      } as unknown as R2Bucket,
    };
    try {
      await coordinator.alarm();
    } finally {
      owner.env = original;
    }
    const r = await state.storage.get<CallRecord>("call:" + "a".repeat(64));
    expect(r?.reported).toBe(true);
    expect(r?.replyClaims?.[0]).toBe(true);
    expect(r?.note).toBe("");
    expect(r?.number).toBe("");
    expect(r?.imei).toBe("");
    expect(r?.audioKey).toBeDefined();
  });
});
it("accounting writes nothing when usage is unchanged and updates both aggregates once when it changes", async () => {
  const s = stub();
  const r = { ...record(), stage: "terminal" as const, outcome: "sequence_finished" as const };
  await seed(s, r);
  await runInDurableObject(s, async (instance, state) => {
    const puts: string[] = [];
    const original = state.storage.transaction.bind(state.storage);
    (state.storage as unknown as { transaction: unknown }).transaction = (
      closure: (tx: DurableObjectTransaction) => Promise<unknown>,
    ) =>
      original(async (tx: DurableObjectTransaction) =>
        closure(
          new Proxy(tx, {
            get(target, prop) {
              if (prop === "put")
                return (k: string, v: unknown) => {
                  puts.push(String(k));
                  return target.put(k, v);
                };
              const value = Reflect.get(target, prop) as unknown;
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        ),
      );
    const account = (instance as unknown as { account(r: CallRecord): Promise<void> }).account.bind(
      instance,
    );
    await account(r);
    // Two totals keys, the reservation release, and the record itself.
    expect(puts.length).toBe(4);
    expect(puts).toContain("reserved:" + r.day);
    puts.length = 0;
    await account(r);
    expect(puts).toEqual([]);
    const current = (await state.storage.get<CallRecord>("call:" + r.key))!;
    current.costs = { audio: { estimateUsd: 0.2, actualUsd: 0.2, source: "actual" } };
    await state.storage.put("call:" + r.key, current);
    await account(r);
    expect(puts.filter((k) => k.startsWith("totals:")).length).toBe(2);
    puts.length = 0;
    await account(r);
    expect(puts).toEqual([]);
  });
});
it("finishes a preflight failure as not placed", async () => {
  const s = stub();
  const r = { ...record(), stage: "admitted", step: "preflight", claimed: false } as CallRecord;
  await seed(s, r);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://lookups.twilio.com")
    .intercept({ path: /^\/v2\/PhoneNumbers\// })
    .reply(200, JSON.stringify({ valid: true, country_code: "US", phone_number: "+12025550124" }));
  fetchMock
    .get("https://pricing.twilio.com")
    .intercept({ path: /^\/v2\/Voice\/Numbers\// })
    .reply(
      200,
      JSON.stringify({ price_unit: "USD", outbound_call_prices: [{ current_price: "0.02" }] }),
    );
  fetchMock
    .get("https://api.elevenlabs.io")
    .intercept({ path: "/v1/user/subscription" })
    .reply(500, "{}");
  await runInDurableObject(s, async (instance) => {
    await (instance as CallCoordinator).alarm();
  });
  fetchMock.assertNoPendingInterceptors();
  const after = await read(s);
  expect(after?.outcome).toBe("not_placed");
  expect(after?.failedStep).toBe("preflight");
  await runInDurableObject(s, async (_i, state) => {
    expect(await state.storage.get("active")).toBeUndefined();
  });
});

async function expiredPreDial(
  extra: Partial<CallRecord>,
): Promise<{ r: CallRecord | undefined; lines: string[] }> {
  const s = stub();
  await seed(s, { ...record(), step: "audio", deadline: Date.now() - 1000, ...extra });
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: unknown) => void lines.push(String(m));
  try {
    await runInDurableObject(s, async (instance) => {
      await (instance as CallCoordinator).alarm();
    });
  } finally {
    console.log = orig;
  }
  return { r: await read(s), lines };
}
it("downgrade: a stored sid turns a pre-dial outcome into unknown", async () => {
  const { r, lines } = await expiredPreDial({
    stage: "dial_submitted",
    sid: "CA" + "1".repeat(32),
  });
  expect(r?.outcome).toBe("unknown");
  expect(r?.reason).toBeUndefined();
  const line = lines.find((l) => l.includes("call_outcome_downgraded"))!;
  const logged = JSON.parse(line);
  expect(Object.keys(logged).sort()).toEqual(["event", "from", "key", "level", "stage"]);
  expect(logged).toMatchObject({ level: "warn", from: "preparation_uncertain" });
  expect(logged.stage).toBe("dial_submitted");
});
it("downgrade: a stored sid alone (stage audio_ready) becomes unknown", async () => {
  const { r } = await expiredPreDial({ stage: "audio_ready", sid: "CA" + "1".repeat(32) });
  expect(r?.outcome).toBe("unknown");
});
it("downgrade: stage active without a sid becomes unknown", async () => {
  const { r } = await expiredPreDial({ stage: "active" });
  expect(r?.outcome).toBe("unknown");
  expect(r?.reason).toBeUndefined();
});
it("downgrade: stage dial_submitted without the rejection flag becomes unknown", async () => {
  const { r } = await expiredPreDial({ stage: "dial_submitted" });
  expect(r?.outcome).toBe("unknown");
});
it("downgrade control: stage audio_ready keeps a pre-dial outcome", async () => {
  const { r, lines } = await expiredPreDial({ stage: "audio_ready" });
  expect(r?.outcome).toBe("preparation_uncertain");
  expect(lines.some((l) => l.includes("call_outcome_downgraded"))).toBe(false);
});
async function reservedAfterAlarm(extra: Partial<CallRecord>, alarms = 1) {
  const s = stub();
  const r = { ...record(), stage: "terminal" as const, held: 900000, ...extra };
  await seed(s, r);
  await runInDurableObject(s, async (_i, state) => {
    await state.storage.put("reserved:" + r.day, 900000);
  });
  for (let i = 0; i < alarms; i++)
    await runInDurableObject(s, async (instance) => {
      await (instance as CallCoordinator).alarm();
    });
  return runInDurableObject(s, async (_i, state) => state.storage.get<number>("reserved:" + r.day));
}
const paidScript = { script: { estimateUsd: 0.03, source: "estimate" as const } };
it("reservation is released to the measured cost once, and not twice", async () => {
  const notPlaced = {
    outcome: "not_placed" as const,
    failedStep: "script" as const,
    costs: paidScript,
  };
  expect(await reservedAfterAlarm(notPlaced)).toBe(30000);
  expect(await reservedAfterAlarm(notPlaced, 2)).toBe(30000);
});
it("reservation is kept for an unknown outcome", async () => {
  expect(await reservedAfterAlarm({ outcome: "unknown", costs: paidScript })).toBe(900000);
});
it("an already-accounted record with unchanged totals still releases its reservation", async () => {
  const s = stub();
  const r = {
    ...record(),
    stage: "terminal" as const,
    outcome: "sequence_finished" as const,
    held: 900000,
  };
  await seed(s, r);
  await runInDurableObject(s, async (instance, state) => {
    await state.storage.put("reserved:" + r.day, 900000);
    const account = (instance as unknown as { account(r: CallRecord): Promise<void> }).account.bind(
      instance,
    );
    await account(r);
    await state.storage.put("reserved:" + r.day, 0);
    const cur = (await state.storage.get<CallRecord>("call:" + r.key))!;
    // Totals match, but the hold is stale: the release must still run.
    cur.held = 900000;
    await state.storage.put("call:" + r.key, cur);
    await state.storage.put("reserved:" + r.day, 900000);
    await account(r);
    expect(await state.storage.get<number>("reserved:" + r.day)).toBe(0);
    await account(r);
    expect(await state.storage.get<number>("reserved:" + r.day)).toBe(0);
  });
});
it("a billed but invalid script response records its spend and releases the reservation", async () => {
  const s = stub();
  const r = {
    ...record(),
    claimed: false,
    stage: "preparing_script" as const,
    step: "script" as const,
  };
  await seed(s, r);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://llm.test")
    .intercept({ path: "/chat/completions", method: "POST" })
    .reply(200, {
      choices: [{ message: { content: "not json" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost: 0.03 },
    });
  const reserved = await runInDurableObject(s, async (instance, state) => {
    Object.assign((instance as unknown as { env: Env }).env, {
      LLM_BASE_URL: "https://llm.test",
      LLM_API_KEY: "x",
      LLM_MODEL: "m",
      LLM_PROVIDER_HEADERS_JSON: "",
    });
    await state.storage.put("reserved:" + r.day, 900000);
    await (instance as CallCoordinator).alarm();
    await (instance as CallCoordinator).alarm();
    return state.storage.get<number>("reserved:" + r.day);
  });
  const after = await read(s);
  expect(after?.outcome).toBe("not_placed");
  expect(after?.failedStep).toBe("script");
  expect(after?.costs.script).toMatchObject({ actualUsd: 0.03, source: "actual" });
  expect(reserved).toBe(30000);
  fetchMock.assertNoPendingInterceptors();
});
it("a failed script cost write keeps the original script failure outcome", async () => {
  const s = stub();
  const r = {
    ...record(),
    claimed: false,
    stage: "preparing_script" as const,
    step: "script" as const,
  };
  await seed(s, r);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://llm.test")
    .intercept({ path: "/chat/completions", method: "POST" })
    .reply(200, {
      choices: [{ message: { content: "not json" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (m: unknown) => void lines.push(String(m));
  try {
    await runInDurableObject(s, async (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, {
        LLM_BASE_URL: "https://llm.test",
        LLM_API_KEY: "x",
        LLM_MODEL: "m",
        LLM_PROVIDER_HEADERS_JSON: "",
      });
      const co = instance as unknown as { change: (...a: unknown[]) => Promise<unknown> };
      const orig = co.change.bind(instance);
      let n = 0;
      co.change = async (...a: unknown[]) => {
        if (++n === 2) throw new Error("storage");
        return orig(...a);
      };
      await (instance as CallCoordinator).alarm();
      await (instance as CallCoordinator).alarm();
    });
  } finally {
    console.warn = warn;
  }
  const after = await read(s);
  expect(after?.outcome).toBe("not_placed");
  expect(after?.failedStep).toBe("script");
  expect(lines.some((l) => l.includes("call_script_cost_write_failed"))).toBe(true);
});
it("a 402 from the script request ends as not placed at the script step", async () => {
  const s = stub();
  const r = {
    ...record(),
    claimed: false,
    stage: "preparing_script" as const,
    step: "script" as const,
  };
  await seed(s, r);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://llm.test")
    .intercept({ path: "/chat/completions", method: "POST" })
    .reply(402, "no credit");
  await runInDurableObject(s, async (instance) => {
    Object.assign((instance as unknown as { env: Env }).env, {
      LLM_BASE_URL: "https://llm.test",
      LLM_API_KEY: "x",
      LLM_MODEL: "m",
      LLM_PROVIDER_HEADERS_JSON: "",
    });
    await (instance as CallCoordinator).alarm();
    await (instance as CallCoordinator).alarm();
  });
  const after = await read(s);
  expect(after?.outcome).toBe("not_placed");
  expect(after?.failedStep).toBe("script");
  fetchMock.assertNoPendingInterceptors();
});

it("preflight checks the budget for the record's admission day", async () => {
  const s = stub();
  const day = "2026-01-05";
  const r = {
    ...record(),
    stage: "admitted",
    step: "preflight",
    claimed: false,
    day,
  } as CallRecord;
  await seed(s, r);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://lookups.twilio.com")
    .intercept({ path: /^\/v2\/PhoneNumbers\// })
    .reply(200, JSON.stringify({ valid: true, country_code: "US", phone_number: "+12025550124" }));
  fetchMock
    .get("https://pricing.twilio.com")
    .intercept({ path: /^\/v2\/Voice\/Numbers\// })
    .reply(
      200,
      JSON.stringify({ price_unit: "USD", outbound_call_prices: [{ current_price: "0.02" }] }),
    );
  const eleven = fetchMock.get("https://api.elevenlabs.io");
  eleven
    .intercept({ path: "/v1/user/subscription", method: "GET" })
    .reply(200, { status: "active", character_count: 0, character_limit: 100000 });
  eleven
    .intercept({ path: "/v1/voices/example", method: "GET" })
    .reply(200, { voice_id: "example" });
  eleven
    .intercept({ path: "/v1/models", method: "GET" })
    .reply(200, [{ model_id: "eleven_multilingual_v2", can_do_text_to_speech: true }]);
  const keys: string[] = [];
  await runInDurableObject(s, async (instance) => {
    Object.assign((instance as unknown as { env: Env }).env, {
      DAILY_TOKEN_BUDGET: "50000",
      TS_LEDGER: {
        get: async (key: string) => {
          keys.push(key);
          return key === "ledger:" + day
            ? { period: day, prompt_tokens: 49000, completion_tokens: 900 }
            : null;
        },
      },
    });
    await (instance as CallCoordinator).alarm();
  });
  expect(keys).toEqual(["ledger:" + day]);
  const after = await read(s);
  expect(after?.outcome).toBe("not_placed");
  expect(after?.failedStep).toBe("preflight");
});
const TOO_OLD = "No call placed: the message got too old to play. Resend if still needed.";
async function tooOldAt(step: "script" | "audio", ageMin: number) {
  const s = stub();
  const r = {
    ...record(),
    claimed: false,
    stage: step === "script" ? ("preparing_script" as const) : ("preparing_audio" as const),
    step,
    script: step === "audio" ? "hello there" : undefined,
    held: 900000,
    receivedAt: Date.now() - ageMin * 60000,
    deadline: Date.now() + 30000,
  };
  await seed(s, r);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const llm = fetchMock.get("https://llm.test");
  llm.intercept({ path: "/chat/completions", method: "POST" }).reply(200, {});
  fetchMock
    .get("https://api.elevenlabs.io")
    .intercept({ path: /.*/, method: "POST" })
    .reply(200, "x");
  await runInDurableObject(s, async (instance, state) => {
    Object.assign((instance as unknown as { env: Env }).env, {
      LLM_BASE_URL: "https://llm.test",
      LLM_API_KEY: "x",
      LLM_MODEL: "m",
      LLM_PROVIDER_HEADERS_JSON: "",
    });
    await state.storage.put("reserved:" + r.day, 900000);
    await (instance as CallCoordinator).alarm();
  });
  return { s, r };
}
for (const step of ["script", "audio"] as const)
  it(`does not pay for the ${step} step when the message is too old`, async () => {
    const { s, r } = await tooOldAt(step, 13);
    const got = await read(s);
    expect(got?.outcome).toBe("not_placed");
    expect(got?.failedStep).toBe(step);
    expect(got?.reason).toBe(TOO_OLD);
    expect(got?.stepNotStarted).toBe(true);
    await runInDurableObject(s, async (_i, state) => {
      expect(await state.storage.get("active")).toBeUndefined();
    });
    const pending = fetchMock.pendingInterceptors();
    expect(pending.length).toBe(2);
    // Release happened in the same alarm's accounting pass.
    const reserved = await runInDurableObject(s, async (_i, state) =>
      state.storage.get<number>("reserved:" + r.day),
    );
    expect(reserved).toBe(0);
    await drainPaidInterceptors();
  });
async function drainPaidInterceptors() {
  const origins = fetchMock.pendingInterceptors().map((p) => p.origin);
  if (origins.includes("https://llm.test"))
    await fetch("https://llm.test/chat/completions", { method: "POST" });
  if (origins.includes("https://api.elevenlabs.io"))
    await fetch("https://api.elevenlabs.io/x", { method: "POST" });
  fetchMock.assertNoPendingInterceptors();
}
it("a message 5 minutes old still starts the script step (too old control)", async () => {
  const { s } = await tooOldAt("script", 5);
  expect((await read(s))?.reason).not.toBe(TOO_OLD);
  // The OpenRouter request was made (consumed); only the speech interceptor remains.
  const pending = fetchMock.pendingInterceptors();
  expect(pending.map((p) => p.origin)).toEqual(["https://api.elevenlabs.io"]);
  await drainPaidInterceptors();
});
it("a script step already claimed and past its deadline stays preparation_uncertain with its reservation", async () => {
  const s = stub();
  const r = {
    ...record(),
    stage: "preparing_script" as const,
    step: "script" as const,
    claimed: true,
    held: 900000,
    receivedAt: Date.now() - 13 * 60000,
    deadline: Date.now() - 1,
  };
  await seed(s, r);
  await runInDurableObject(s, async (instance, state) => {
    await state.storage.put("reserved:" + r.day, 900000);
    await (instance as CallCoordinator).alarm();
  });
  const got = await read(s);
  expect(got?.outcome).toBe("preparation_uncertain");
  expect(got?.stepNotStarted).toBeUndefined();
  const reserved = await runInDurableObject(s, async (_i, state) =>
    state.storage.get<number>("reserved:" + r.day),
  );
  expect(reserved).toBe(900000);
});
function llmOk(s: string) {
  fetchMock
    .get("https://llm.test")
    .intercept({ path: "/chat/completions", method: "POST" })
    .reply(200, {
      choices: [{ message: { content: JSON.stringify({ text: s }) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    });
}
const llmEnv = {
  LLM_BASE_URL: "https://llm.test",
  LLM_API_KEY: "x",
  LLM_MODEL: "m",
  LLM_PROVIDER_HEADERS_JSON: "",
};
it("a hanging alert promise does not stop the paid script being persisted (I1)", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    claimed: false,
    stage: "preparing_script",
    step: "script",
    held: 900000,
    reservation: 900000,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  llmOk("hello there");
  let release!: () => void;
  const gate = new Promise<null>((resolve) => (release = () => resolve(null)));
  let alarm!: Promise<void>;
  const got = await runInDurableObject(s, async (instance, state) => {
    Object.assign((instance as unknown as { env: Env }).env, llmEnv, {
      TS_CACHE: { get: () => gate, delete: async () => {} },
    });
    alarm = (instance as CallCoordinator).alarm();
    for (let i = 0; i < 100; i++) {
      const cur = await state.storage.get<CallRecord>("call:" + "a".repeat(64));
      if (cur?.step === "audio") return cur;
      await new Promise((r) => setTimeout(r, 20));
    }
    return undefined;
  });
  expect(got?.stage).toBe("preparing_audio");
  expect(got?.script).toContain("hello there");
  release();
  await alarm;
});
it("finish does not mark a claimed record stepNotStarted (M1)", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    claimed: true,
    stage: "preparing_script",
    step: "script",
  });
  await runInDurableObject(s, async (instance) => {
    await (instance as unknown as { finish: (...a: unknown[]) => Promise<void> }).finish(
      "a".repeat(64),
      "not_placed",
      "x",
      undefined,
      "script",
      { stepNotStarted: true },
    );
  });
  const after = await read(s);
  expect(after?.stage).toBe("terminal");
  expect(after?.stepNotStarted).toBeUndefined();
});
it("claim resets the stale flag at the start of each attempt (M2)", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    claimed: false,
    stage: "preparing_script",
    step: "script",
  });
  const calls: boolean[] = [];
  await runInDurableObject(s, async (instance) => {
    const rec = await (
      instance as unknown as { state: DurableObjectState }
    ).state.storage.get<CallRecord>("call:" + "a".repeat(64));
    await (instance as unknown as { claim: (...a: unknown[]) => Promise<unknown> }).claim(
      rec,
      1000,
      (stale: boolean) => calls.push(stale),
    );
  });
  expect(calls[0]).toBe(false);
  expect(calls).not.toContain(true);
});
it("audio step re-checks freshness after the quota lookup and does not synthesize (M6)", async () => {
  const s = stub();
  // 11 minutes old: fresh at claim (cutoff 12 min), stale once the quota call has "taken" 2 min.
  await seed(s, {
    ...record(),
    claimed: false,
    stage: "preparing_audio",
    step: "audio",
    script: "hello there",
    held: 900000,
    reservation: 900000,
    receivedAt: Date.now() - 11 * 60000,
    deadline: Date.now() + 30000,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const eleven = fetchMock.get("https://api.elevenlabs.io");
  let skew = 0;
  const realNow = Date.now.bind(Date);
  eleven.intercept({ path: "/v1/user/subscription", method: "GET" }).reply(200, () => {
    skew = 120000;
    return { status: "active", character_count: 0, character_limit: 10000 };
  });
  eleven
    .intercept({ path: "/v1/voices/example", method: "GET" })
    .reply(200, { voice_id: "example" });
  eleven
    .intercept({ path: "/v1/models", method: "GET" })
    .reply(200, [{ model_id: "eleven_multilingual_v2", can_do_text_to_speech: true }]);
  eleven.intercept({ path: /text-to-speech/, method: "POST" }).reply(200, "xx");
  Date.now = () => realNow() + skew;
  try {
    await runInDurableObject(s, async (instance) => {
      await (instance as CallCoordinator).alarm();
    });
  } finally {
    Date.now = realNow;
  }
  const got = await read(s);
  expect(got?.outcome).toBe("not_placed");
  expect(got?.failedStep).toBe("audio");
  expect(got?.reason).toBe(TOO_OLD);
  expect(got?.stepNotStarted).toBeUndefined();
  expect(fetchMock.pendingInterceptors().map((p) => String(p.path))).toEqual([
    String(/text-to-speech/),
  ]);
  await fetch("https://api.elevenlabs.io/text-to-speech", { method: "POST" });
});
it("a completed call keeps the storage allowance in the reservation after release (M4)", async () => {
  const s = stub();
  const r = {
    ...record(),
    stage: "terminal" as const,
    outcome: "sequence_finished" as const,
    claimed: false,
    reported: true,
    reservation: 900000,
    held: 900000,
    costs: {
      script: { estimateUsd: 0.04, source: "estimate" as const },
      audio: { estimateUsd: 0.2, credits: 1000, source: "estimate" as const },
      storage: { estimateUsd: 0.001, source: "estimate" as const },
    },
  };
  await seed(s, r);
  await runInDurableObject(s, async (instance, state) => {
    await state.storage.put("reserved:" + r.day, 900000);
    await (instance as CallCoordinator).alarm();
  });
  const reserved = await runInDurableObject(s, async (_i, state) =>
    state.storage.get<number>("reserved:" + r.day),
  );
  expect(reserved).toBe(241000);
});

function settled(extra: Partial<CallRecord> = {}): CallRecord {
  return {
    ...record(),
    imei: "",
    stage: "terminal",
    step: "done",
    claimed: false,
    reported: true,
    audioKey: undefined,
    reservation: 0,
    ...extra,
  };
}
async function runAlarm(s: DurableObjectStub, before?: (instance: unknown) => Promise<void>) {
  return runInDurableObject(s, async (instance, state) => {
    await state.storage.deleteAlarm();
    await before?.(instance);
    const start = Date.now();
    await (instance as CallCoordinator).alarm();
    return { start, alarm: await state.storage.getAlarm() };
  });
}
it("next deadline: a settled record sleeps until receivedAt + 7d, not 60 s", async () => {
  const s = stub();
  const r = settled({ receivedAt: Date.now() - 1000 });
  await seed(s, r);
  const { alarm } = await runAlarm(s);
  expect(alarm).toBe(r.receivedAt + 7 * 86400000);
});
it("next deadline: a past duty is floored at now + 1 s, not a hot loop", async () => {
  const s = stub();
  // The alarm finishes this record mid-run: it turns terminal, unreported, imei set,
  // so nextWake returns "now" and only the floor keeps the alarm from moving to the past.
  await seed(s, {
    ...record(),
    stage: "audio_ready",
    step: "script",
    claimed: true,
    deadline: Date.now() - 60000,
    sid: "CA" + "1".repeat(32),
  });
  const { start, alarm } = await runAlarm(s);
  expect(alarm).not.toBeNull();
  expect(alarm!).toBeGreaterThanOrEqual(start + 1000);
  expect(alarm!).toBeLessThan(start + 5000);
});
it("next deadline: keeps an earlier alarm set during the run", async () => {
  const s = stub();
  const r = settled({ receivedAt: Date.now() - 1000 });
  await seed(s, r);
  const soon = Date.now() + 5000;
  const out = await runInDurableObject(s, async (instance, state) => {
    await state.storage.deleteAlarm();
    const p = (instance as CallCoordinator).alarm();
    await state.storage.setAlarm(soon);
    await p;
    return state.storage.getAlarm();
  });
  expect(out).toBeLessThanOrEqual(soon);
});
it("next deadline: sets no alarm when no records exist", async () => {
  const s = stub();
  const { alarm } = await runAlarm(s);
  expect(alarm).toBeNull();
});
/**
 * #357 — with the cost suffix on, a failed ledger read must not withhold the
 * call result. Before the fix the read threw out of cleanupAndReport, the
 * record stayed unreported, and the alarm woke about once a second.
 */
async function reportWithSuffix(ledger: KVNamespace | "throws") {
  const s = stub();
  await seed(s, { ...settled({ imei: "123456789012345", reported: false }), outcome: "busy" });
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await runAlarm(s, async (instance) => {
      const owner = instance as unknown as { env: Env };
      owner.env = {
        ...owner.env,
        APPEND_COST_SUFFIX: "true",
        TS_LEDGER:
          ledger === "throws"
            ? ({
                get: async () => {
                  throw new Error("KV unavailable");
                },
              } as unknown as KVNamespace)
            : ledger,
      };
    });
    const lines = spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    const sent = lines.find((l) => l.event === "ipc_inbound_dry_run");
    return { ...result, lines, sent, r: await read(s) };
  } finally {
    spy.mockRestore();
  }
}
it("a failed ledger read still sends the call result, without the suffix, and does not loop (#357)", async () => {
  const { start, alarm, lines, sent, r } = await reportWithSuffix("throws");
  expect(r?.reported).toBe(true);
  expect(r?.replySent?.[0]).toBe(true);
  expect(sent).toBeDefined();
  expect(String((sent!.pages_text as string[]).join(""))).not.toMatch(/ · ~?\$\d/);
  const warn = lines.find((l) => l.event === "cost_suffix_unavailable");
  expect(warn).toMatchObject({ level: "warn", reason: "Error", source: "call" });
  expect(lines.some((l) => l.event === "call_step_failed")).toBe(false);
  // Reported records sleep until erasure, not the 1 s past-due floor.
  expect(alarm === null || alarm >= start + 60000).toBe(true);
});
it("control: a working ledger read puts the cost suffix on the call result (#357)", async () => {
  // The workers test config binds no TS_LEDGER; an empty rollup reads as $0.00.
  const empty = { get: async () => null } as unknown as KVNamespace;
  const { sent, lines, r } = await reportWithSuffix(empty);
  expect(r?.reported).toBe(true);
  expect(String((sent!.pages_text as string[]).join(""))).toMatch(/ · ~\$\d+\.\d\d/);
  expect(lines.some((l) => l.event === "cost_suffix_unavailable")).toBe(false);
});
/**
 * #373 — a result step that keeps failing must back off, not wake once a
 * second, and the closing accounting pass must never reject alarm() (a rejected
 * alarm is retried a few times and then dropped, stranding the record). The
 * fault is a storage write that keeps failing (`change`), so the backoff is
 * shown not to depend on any write succeeding.
 */
function failing(instance: unknown, method: "change" | "account") {
  (instance as Record<string, unknown>)[method] = async () => {
    throw new Error("storage write failed");
  };
}
it("a result step whose writes keep failing backs off and reports once the fault clears (#373)", async () => {
  const unsent = (ageMs: number) => ({
    ...settled({ imei: "123456789012345", reported: false }),
    // A dialled call: its unpriced telephony is a second duty that the failing
    // write cannot advance (Fable, PR #376).
    sid: "CA" + "1".repeat(32),
    outcome: "busy" as const,
    receivedAt: Date.now() - ageMs - 60000,
    terminalAt: Date.now() - ageMs,
  });
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    // Overdue 4 s: the next try is about 4 s out, not 1 s.
    const s1 = stub();
    await seed(s1, unsent(4000));
    const a = await runAlarm(s1, async (i) => failing(i, "change"));
    expect(a.alarm).not.toBeNull();
    expect(a.alarm!).toBeGreaterThanOrEqual(a.start + 3900);
    expect(a.alarm!).toBeLessThan(a.start + 5000);
    expect((await read(s1))?.reported).toBeFalsy();
    // Overdue 1 h: capped at 10 min.
    const s2 = stub();
    await seed(s2, unsent(3600000));
    const b = await runAlarm(s2, async (i) => failing(i, "change"));
    expect(b.alarm!).toBeGreaterThanOrEqual(b.start + 599000);
    expect(b.alarm!).toBeLessThanOrEqual(b.start + 600000 + 1000);
    // Fault cleared (drop the patch; the prototype's change is the real one).
    await runAlarm(s2, async (i) => {
      delete (i as Record<string, unknown>).change;
    });
    expect((await read(s2))?.reported).toBe(true);
  } finally {
    spy.mockRestore();
  }
});
it("a failing closing accounting pass does not reject alarm() or drop the next alarm (#373)", async () => {
  const s = stub();
  await seed(s, settled({ receivedAt: Date.now() - 1000 }));
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { alarm } = await runAlarm(s, async (i) => failing(i, "account"));
    expect(alarm).not.toBeNull();
    const events = spy.mock.calls.map(
      (c) => (JSON.parse(String(c[0])) as { event?: string }).event,
    );
    expect(events).toContain("call_account_failed");
  } finally {
    spy.mockRestore();
  }
});
it("a failed closing accounting pass is retried within 10 min, not at the 7 d delete (#377)", async () => {
  const s = stub();
  await seed(s, settled({ receivedAt: Date.now() - 1000, terminalAt: Date.now() - 4000 }));
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const a = await runAlarm(s, async (i) => failing(i, "account"));
    expect(a.alarm).not.toBeNull();
    expect(a.alarm!).toBeLessThanOrEqual(a.start + 600000 + 1000);
    expect((await read(s))?.accounted).toBeUndefined();
    // Fault cleared: accounted now, so it sleeps until the 7 d delete again.
    const b = await runAlarm(s, async (i) => {
      delete (i as Record<string, unknown>).account;
    });
    expect((await read(s))?.accounted).toBeDefined();
    expect(b.alarm!).toBeGreaterThan(b.start + 86400000);
  } finally {
    spy.mockRestore();
  }
});
it("a real accounting pass that releases a reservation leaves nothing owed, so the alarm sleeps (#377)", async () => {
  const s = stub();
  const r = settled({
    receivedAt: Date.now() - 1000,
    terminalAt: Date.now() - 4000,
    reservation: 900000,
    held: 900000,
  });
  await seed(s, r);
  await runInDurableObject(s, async (_i, state) => {
    await state.storage.put("reserved:" + r.day, 900000);
  });
  const { alarm, start } = await runAlarm(s);
  const stored = await read(s);
  expect(stored?.held).toBeCloseTo(0); // ceil() yields -0
  expect(stored?.accounted).toBeDefined();
  expect(alarm!).toBeGreaterThan(start + 86400000);
});
it("a finish() that rejects for a non-terminal record does not reject alarm() (#377)", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    stage: "admitted",
    step: "preflight",
    claimed: false,
    reservation: 0,
    generation: 0,
    sid: undefined,
    audioKey: undefined,
  });
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { alarm } = await runAlarm(s, async (i) => {
      const o = i as Record<string, unknown>;
      o.run = async () => {
        throw new Error("step failed");
      };
      o.finish = async () => {
        throw new Error("storage write failed");
      };
    });
    expect(alarm).not.toBeNull();
    const lines = spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(lines.find((l) => l.event === "call_finish_failed")).toMatchObject({ level: "error" });
  } finally {
    spy.mockRestore();
  }
});
it("a claimed record whose finish() keeps rejecting backs off, then finishes once storage recovers (#388)", async () => {
  const s = stub();
  const t0 = Date.now();
  await seed(s, {
    ...record(),
    stage: "dial_submitted",
    step: "script",
    claimed: true,
    deadline: t0 - 60000,
    reservation: 0,
    generation: 0,
    sid: undefined,
    audioKey: undefined,
  });
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { alarm, start } = await runAlarm(s, async (i) => {
      const o = i as Record<string, unknown>;
      o.finish = async () => {
        throw new Error("storage write failed");
      };
    });
    // Overdue 60 s: retry in about 60 s, not 1 s.
    expect(alarm!).toBeGreaterThan(start + 30000);
    expect(alarm!).toBeLessThanOrEqual(start + 600000 + 5000);
  } finally {
    spy.mockRestore();
  }
  // Storage recovers: a normal alarm finishes the record.
  await runAlarm(s, async (i) => {
    delete (i as Record<string, unknown>).finish;
  });
  expect((await read(s))?.stage).toBe("terminal");
});
it("an unclaimed record whose run() and finish() keep rejecting backs off, then progresses on recovery (#388)", async () => {
  const s = stub();
  const t0 = Date.now();
  await seed(s, {
    ...record(),
    stage: "admitted",
    step: "preflight",
    claimed: false,
    deadline: t0 - 60000,
    reservation: 0,
    generation: 0,
    sid: undefined,
    audioKey: undefined,
  });
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const { alarm, start } = await runAlarm(s, async (i) => {
      const o = i as Record<string, unknown>;
      o.run = async () => {
        throw new Error("claim failed");
      };
      o.finish = async () => {
        throw new Error("storage write failed");
      };
    });
    expect(alarm!).toBeGreaterThan(start + 30000);
    expect(alarm!).toBeLessThanOrEqual(start + 600000 + 5000);
  } finally {
    spy.mockRestore();
  }
  await runAlarm(s, async (i) => {
    delete (i as Record<string, unknown>).run;
    delete (i as Record<string, unknown>).finish;
  });
  const after = await read(s);
  expect(after?.stage === "terminal" || after?.step !== "preflight" || after?.claimed).toBe(true);
});
/**
 * #367 — the production stop procedure sets CALL_ENABLED=false. A call that has
 * not been dialled yet must be refused with no provider request and no charge;
 * one already dialled must still finish and report.
 */
async function withCallsOff<T>(s: DurableObjectStub, fn: () => Promise<T>) {
  await runInDurableObject(s, async (instance) => {
    const owner = instance as unknown as { env: Env };
    owner.env = { ...owner.env, CALL_ENABLED: "false" };
  });
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await fn();
    const lines = spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    const sent = lines.filter((l) => l.event === "ipc_inbound_dry_run");
    const failed = lines.some((l) => l.event === "call_step_failed");
    return { result, sent, failed };
  } finally {
    spy.mockRestore();
  }
}
const twice = (s: DurableObjectStub) =>
  runInDurableObject(s, async (instance) => {
    // First wake moves the call to terminal; the next one sends the result.
    await (instance as CallCoordinator).alarm();
    await (instance as CallCoordinator).alarm();
  });
it("calls off: an admitted call not yet dialled is refused, with no provider request and no charge (#367)", async () => {
  const s = stub();
  await seed(s, {
    ...record(),
    stage: "admitted",
    step: "preflight",
    claimed: false,
    // As admit() leaves it: no hold and generation 0 (Opus review, PR #378).
    reservation: 0,
    generation: 0,
    sid: undefined,
    audioKey: undefined,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect(); // any Twilio or ElevenLabs request would fail the step
  const { sent, failed } = await withCallsOff(s, () => twice(s));
  const r = await read(s);
  expect(failed).toBe(false); // a blocked provider request would log call_step_failed
  expect(r?.stage).toBe("terminal");
  expect(r?.outcome).toBe("refused");
  expect(r?.reason).toBe("Calls disabled. No call placed.");
  expect(r?.sid).toBeUndefined();
  expect(r?.costs).toEqual({});
  expect(r?.reported).toBe(true);
  expect(sent).toHaveLength(1);
  expect((sent[0]!.pages_text as string[]).join("")).toContain("Calls disabled. No call placed.");
  const [day, held] = await runInDurableObject(s, async (_i, state) => [
    await state.storage.get<{ estimateUsd: number }>("totals:" + r!.day),
    await state.storage.get<number>("reserved:" + r!.day),
  ]);
  expect((day as { estimateUsd: number } | undefined)?.estimateUsd ?? 0).toBe(0);
  expect((held as number | undefined) ?? 0).toBe(0);
});
it("calls off: a call already dialled still finishes and reports (#367)", async () => {
  const s = stub();
  const sid = "CA" + "1".repeat(32);
  await seed(s, {
    ...record(),
    stage: "active",
    step: "monitor",
    claimed: true,
    deadline: Date.now() - 1000,
    sid,
  });
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.twilio.com")
    .intercept({ path: "/2010-04-01/Accounts/AC" + "0".repeat(32) + "/Calls/" + sid + ".json" })
    .reply(200, JSON.stringify({ sid, status: "completed", price: "-0.0140", price_unit: "USD" }));
  const { sent } = await withCallsOff(s, () => twice(s));
  const r = await read(s);
  expect(r?.stage).toBe("terminal");
  expect(r?.outcome).toBe("playback_unconfirmed");
  expect(r?.reported).toBe(true);
  expect(r?.costs.telephony?.source).toBe("actual");
  expect(sent).toHaveLength(1);
  expect((sent[0]!.pages_text as string[]).join("")).not.toContain("Calls disabled");
});

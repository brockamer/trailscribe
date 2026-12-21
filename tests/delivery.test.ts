import { beforeEach, describe, expect, test, vi } from "vitest";
import { deliver } from "../src/adapters/outbound/deliver.js";
import { deliverCommandResult } from "../src/core/delivery.js";
import { readRecord, writeRecord } from "../src/core/idempotency.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
import { sendMedia } from "../src/adapters/outbound/garmin-ipc-media.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";

vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", async (orig) => ({
  ...(await orig<typeof import("../src/adapters/outbound/garmin-ipc-inbound.js")>()),
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));
vi.mock("../src/adapters/outbound/garmin-ipc-media.js", () => ({
  sendMedia: vi.fn().mockResolvedValue({ count: 1, mediaId: "m" }),
}));
const sendReplyMock = vi.mocked(sendReply);
const sendMediaMock = vi.mocked(sendMedia);

let env: Env;
beforeEach(() => {
  env = makeTestEnv();
  sendReplyMock.mockReset();
  sendReplyMock.mockResolvedValue({ count: 1 });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("deliver — media seam (#268)", () => {
  test("pages go to sendReply", async () => {
    await deliver("123456789012345", { pages: ["hello"] }, env);
    expect(sendReplyMock).toHaveBeenCalledWith("123456789012345", ["hello"], env, {
      key: undefined,
    });
  });

  test("the idempotency key is passed through to sendReply (#319)", async () => {
    await deliver("123456789012345", { pages: ["hello"] }, env, { key: "k1" });
    expect(sendReplyMock).toHaveBeenCalledWith("123456789012345", ["hello"], env, { key: "k1" });
  });

  test("media goes to sendMedia, not sendReply", async () => {
    const media = { mimeType: "image/avif" as const, data: new ArrayBuffer(1), caption: "c" };
    const r = await deliver("123456789012345", { pages: ["ignored"], media }, env, { key: "k2" });
    expect(r).toEqual({ count: 1, mediaId: "m" });
    expect(sendMediaMock).toHaveBeenCalledWith("123456789012345", media, env, { key: "k2" });
    expect(sendReplyMock).not.toHaveBeenCalled();
  });
});

describe("deliverCommandResult (#268)", () => {
  test("builds the reply, sends it, and completes the record", async () => {
    await writeRecord(env, "k", { status: "processing", receivedAt: 1 });
    const ok = await deliverCommandResult(env, "k", "123456789012345", { body: "pong" });
    expect(ok).toBe(true);
    expect(sendReplyMock).toHaveBeenCalledWith("123456789012345", ["pong"], env, { key: "k" });
    expect((await readRecord(env, "k"))?.status).toBe("completed");
  });

  test("a send failure returns false and leaves the record not completed", async () => {
    await writeRecord(env, "k", { status: "processing", receivedAt: 1 });
    sendReplyMock.mockRejectedValueOnce(new Error("IPC 503"));
    const ok = await deliverCommandResult(env, "k", "123456789012345", { body: "pong" });
    expect(ok).toBe(false);
    expect((await readRecord(env, "k"))?.status).toBe("processing");
  });

  test("a second call after a sent reply does not send again (reply checkpoint)", async () => {
    await deliverCommandResult(env, "k", "123456789012345", { body: "pong" });
    await deliverCommandResult(env, "k", "123456789012345", { body: "pong" });
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
  });
});

describe("deliverCommandResult — cost suffix unavailable (I2)", () => {
  test("an unreadable call total omits the suffix and still sends the reply", async () => {
    const e = {
      ...makeTestEnv(),
      APPEND_COST_SUFFIX: "true",
      TS_CALLS: {
        idFromName: () => "id",
        get: () => ({ fetch: async () => new Response("down", { status: 503 }) }),
      },
    } as unknown as Env;
    const ok = await deliverCommandResult(e, "k-i2", "123456789012345", { body: "hello" });
    expect(ok).toBe(true);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
    const pages = sendReplyMock.mock.calls[0][1] as string[];
    expect(pages.join("")).toContain("hello");
    expect(pages.join("")).not.toContain("$");
    const lines = vi
      .mocked(console.error)
      .mock.calls.map((c) => String(c[0]))
      .concat(vi.mocked(console.log).mock.calls.map((c) => String(c[0])));
    expect(lines.filter((l) => l.includes("cost_suffix_unavailable"))).toHaveLength(1);
  });
});

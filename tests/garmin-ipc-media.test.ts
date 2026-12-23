import { describe, test, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import {
  sendMedia,
  IpcMediaError,
  type DeviceMedia,
} from "../src/adapters/outbound/garmin-ipc-media.js";
import { makeTestEnv } from "./helpers/env.js";
import ok200 from "./fixtures/garmin-ipc/media-200.json";
import err422 from "./fixtures/garmin-ipc/media-422.json";
import type { Env } from "../src/env.js";

let env: Env;
let fetchSpy: MockInstance<typeof fetch>;
let logSpy: MockInstance<(...args: unknown[]) => void>;

beforeEach(() => {
  env = makeTestEnv();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  fetchSpy.mockRestore();
  logSpy.mockRestore();
});

const IMEI = "123456789012345";
const media = (over: Partial<DeviceMedia> = {}): DeviceMedia => ({
  mimeType: "image/avif",
  data: new Uint8Array([1, 2, 3, 4]).buffer,
  caption: "hello",
  ...over,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("sendMedia", () => {
  test("posts multipart with the right fields, header and URL", async () => {
    fetchSpy.mockResolvedValueOnce(json(200, ok200));
    const r = await sendMedia(IMEI, media(), env, { key: "k" });
    expect(r).toEqual({ count: 1, mediaId: ok200.mediaId });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe(`${env.GARMIN_IPC_INBOUND_BASE_URL}/api/Messaging/Media`);
    const i = init as RequestInit;
    expect(i.method).toBe("POST");
    const headers = i.headers as Record<string, string>;
    expect(headers["X-API-Key"]).toBe(env.GARMIN_IPC_INBOUND_API_KEY);
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("content-type");
    const form = i.body as FormData;
    expect(form.get("Recipients")).toBe(IMEI);
    expect(form.get("Sender")).toBe(env.IPC_INBOUND_SENDER);
    expect(form.get("Message")).toBe("hello");
    const ts = String(form.get("Timestamp"));
    expect(new Date(ts).toISOString()).toBe(ts);
    const file = form.get("Media") as unknown as File;
    expect(file.type).toBe("image/avif");
    expect(file.name).toBe("image.avif");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const sent = logSpy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(sent.find((l) => l.event === "ipc_inbound_media_sent")).toMatchObject({
      key: "k",
      count: 1,
      bytes: 4,
      mediaId: ok200.mediaId,
    });
  });

  test("422 fixture surfaces code and description; one attempt only", async () => {
    fetchSpy.mockResolvedValueOnce(json(422, err422));
    const e = await sendMedia(IMEI, media(), env).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(IpcMediaError);
    expect(e).toMatchObject({ status: 422, code: 17, description: err422.Description });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("200 with a non-JSON body still counts as sent, with a warn line", async () => {
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchSpy.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    expect(await sendMedia(IMEI, media(), env, { key: "k" })).toEqual({ count: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const lines = [...logSpy.mock.calls, ...warnSpy.mock.calls].map(
      (c) => JSON.parse(String(c[0])) as Record<string, unknown>,
    );
    expect(lines.find((l) => l.event === "ipc_inbound_media_body_unreadable")).toMatchObject({
      level: "warn",
      key: "k",
      imei: IMEI,
    });
    warnSpy.mockRestore();
  });

  test("a non-JSON error body keeps the status and leaves code undefined", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("<html>bad gateway</html>", { status: 502 }));
    const e = await sendMedia(IMEI, media(), env).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(IpcMediaError);
    expect(e).toMatchObject({ status: 502 });
    expect((e as IpcMediaError).code).toBeUndefined();
  });

  test("a network error is status 0 and is not retried", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("boom"));
    await expect(sendMedia(IMEI, media(), env)).rejects.toMatchObject({ status: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("dry run: no fetch, count 0, logs the dry-run line", async () => {
    env = makeTestEnv({ IPC_INBOUND_DRY_RUN: "true" });
    expect(await sendMedia(IMEI, media(), env, { key: "k" })).toEqual({ count: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    const lines = logSpy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(lines.find((l) => l.event === "ipc_inbound_media_dry_run")).toMatchObject({
      bytes: 4,
      captionChars: 5,
    });
  });

  test.each([
    ["wrong mime", media({ mimeType: "image/png" as "image/avif" })],
    ["empty", media({ data: new ArrayBuffer(0) })],
    ["over 1,000,000 bytes", media({ data: new ArrayBuffer(1_000_001) })],
    ["161-char caption", media({ caption: "a".repeat(161) })],
  ])("guard: %s throws status 0 without fetching", async (_n, m) => {
    await expect(sendMedia(IMEI, m, env)).rejects.toMatchObject({ status: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["160 chars", "a".repeat(160)],
    ["160 emoji", "😀".repeat(160)],
    ["empty caption", ""],
  ])("guard accepts %s", async (_n, caption) => {
    fetchSpy.mockResolvedValueOnce(json(200, ok200));
    await sendMedia(IMEI, media({ caption }), env);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("exactly 1,000,000 bytes is accepted", async () => {
    fetchSpy.mockResolvedValueOnce(json(200, ok200));
    await sendMedia(IMEI, media({ data: new ArrayBuffer(1_000_000) }), env);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

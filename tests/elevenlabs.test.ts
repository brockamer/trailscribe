import { it, expect, vi, afterEach } from "vitest";
import { synthesizeOnce, inspectSubscription } from "../src/adapters/ai/elevenlabs.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { callBindings } from "./helpers/call.js";
const config = () => parseCallConfig(callBindings())!;
afterEach(() => vi.unstubAllGlobals());
it("does not retry a synthesis timeout or leak upstream text", async () => {
  const f = vi.fn().mockRejectedValue(new Error("PRIVATE"));
  vi.stubGlobal("fetch", f);
  await expect(synthesizeOnce("Hello", config(), new AbortController().signal)).rejects.toThrow(
    "ElevenLabs request failed",
  );
  expect(f).toHaveBeenCalledTimes(1);
});
it("requests bounded mu-law and reports unknown credits honestly", async () => {
  const f = vi.fn().mockResolvedValue(new Response(new Uint8Array([0xff, 0xff])));
  vi.stubGlobal("fetch", f);
  const result = await synthesizeOnce("Hello", config(), new AbortController().signal);
  expect(f.mock.calls[0][0]).toContain("output_format=ulaw_8000");
  expect(result.credits).toBeUndefined();
  expect(result.ulaw.length).toBe(2);
});
it("reports exhausted credit quota as zero remaining before dialing", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ character_count: 100, character_limit: 100, status: "active" }),
      ),
  );
  expect((await inspectSubscription(config())).remainingCredits).toBe(0);
});
it("rejects malformed account quota", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: "active" })));
  await expect(inspectSubscription(config())).rejects.toThrow();
});
it.each([{}, { model_id: "other", can_do_text_to_speech: true }])(
  "rejects unavailable configured model",
  async (model) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ status: "active", character_count: 0, character_limit: 10000 }),
        )
        .mockResolvedValueOnce(Response.json({ voice_id: "example" }))
        .mockResolvedValueOnce(Response.json([model])),
    );
    await expect(inspectSubscription(config())).rejects.toThrow();
  },
);
it("does not retry a synthesis server error and reports only its status", async () => {
  const f = vi.fn().mockResolvedValue(new Response("PRIVATE", { status: 503 }));
  vi.stubGlobal("fetch", f);
  await expect(synthesizeOnce("hello", config(), new AbortController().signal)).rejects.toThrow(
    /^ElevenLabs tts HTTP 503$/,
  );
  expect(f).toHaveBeenCalledTimes(1);
});
it("names the audio length cap", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(new Uint8Array(1440001), { status: 200 })),
  );
  await expect(synthesizeOnce("hello", config(), new AbortController().signal)).rejects.toThrow(
    /^ElevenLabs audio too long$/,
  );
});
it("names a timeout as a timeout", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("t", "TimeoutError")));
  await expect(inspectSubscription(config())).rejects.toThrow(/^ElevenLabs user timeout$/);
});
it("names a synthesis timeout as tts", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("t", "TimeoutError")));
  await expect(synthesizeOnce("hello", config(), new AbortController().signal)).rejects.toThrow(
    /^ElevenLabs tts timeout$/,
  );
});
it("reports an exhausted quota as zero remaining, not a failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ character_count: 100, character_limit: 100, status: "active" }),
        ),
      ),
  );
  expect((await inspectSubscription(config())).remainingCredits).toBe(0);
});
it("keeps malformed subscription data a generic failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ x: 1 }))));
  await expect(inspectSubscription(config())).rejects.toThrow(/^ElevenLabs credits unavailable$/);
});

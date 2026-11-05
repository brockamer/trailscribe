import { it, expect, vi, afterEach } from "vitest";
import { generateCallScript } from "../src/core/call/script.js";
import { chatCompletion } from "../src/adapters/ai/openrouter.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { callBindings } from "./helpers/call.js";
import { makeTestEnv as makeEnv } from "./helpers/env.js";
afterEach(() => vi.unstubAllGlobals());
it("uses no retries for ambiguous LLM calls", async () => {
  const f = vi.fn().mockRejectedValue(new Error("private"));
  vi.stubGlobal("fetch", f);
  await expect(
    chatCompletion({
      req: { model: "example", messages: [] },
      env: makeEnv(),
      retryPolicy: "none",
    }),
  ).rejects.toThrow();
  expect(f).toHaveBeenCalledTimes(1);
});
it("does not repeat filtered responses in no-retry mode", async () => {
  const f = vi.fn().mockResolvedValue(
    Response.json({
      choices: [{ message: { content: "" }, finish_reason: "content_filter" }],
      usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
    }),
  );
  vi.stubGlobal("fetch", f);
  await chatCompletion({
    req: { model: "example", messages: [] },
    env: makeEnv(),
    retryPolicy: "none",
  });
  expect(f).toHaveBeenCalledTimes(1);
});
it("adds disclosure outside the model and preserves usage", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        choices: [
          {
            message: { content: JSON.stringify({ text: "I will arrive Sunday." }) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
    ),
  );
  const r = await generateCallScript(
    "arrive Sunday",
    parseCallConfig(callBindings())!,
    makeEnv(),
    new AbortController().signal,
  );
  expect(r.text).toBe("An automated message from Example. I will arrive Sunday.");
  expect(r.usage.total_tokens).toBe(20);
});
it("rejects oversized output before synthesis", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        choices: [
          {
            message: { content: JSON.stringify({ text: "x".repeat(2400) }) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    ),
  );
  await expect(
    generateCallScript(
      "hello",
      parseCallConfig(callBindings())!,
      makeEnv(),
      new AbortController().signal,
    ),
  ).rejects.toThrow();
});
it("no-retry mode does not retry a server error", async () => {
  const f = vi.fn().mockResolvedValue(new Response("PRIVATE", { status: 503 }));
  vi.stubGlobal("fetch", f);
  await expect(
    generateCallScript(
      "hello",
      parseCallConfig(callBindings())!,
      makeEnv(),
      new AbortController().signal,
    ),
  ).rejects.toThrow("Call script preparation failed");
  expect(f).toHaveBeenCalledTimes(1);
});

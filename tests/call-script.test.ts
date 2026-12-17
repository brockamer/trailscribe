import { it, expect, vi, afterEach } from "vitest";
import { generateCallScript, CallScriptError } from "../src/core/call/script.js";
import { classifyStepError } from "../src/core/call/outcome.js";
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
  ).rejects.toMatchObject({
    name: "CallScriptError",
    kind: "too_long",
    usage: { total_tokens: 2 },
  });
});
it("treats finish_reason length as too_long with usage", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: '{"text":"cut' }, finish_reason: "length" }],
        usage: { prompt_tokens: 1, completion_tokens: 3000, total_tokens: 3001 },
      }),
    ),
  );
  const e = await generateCallScript(
    "hello",
    parseCallConfig(callBindings())!,
    makeEnv(),
    new AbortController().signal,
  ).catch((x) => x);
  expect(e).toBeInstanceOf(CallScriptError);
  expect(e).toMatchObject({ kind: "too_long", usage: { total_tokens: 3001 } });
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
it("maps a fetch timeout in the script step to the timeout reply", async () => {
  const f = vi.fn().mockRejectedValue(new DOMException("t", "TimeoutError"));
  vi.stubGlobal("fetch", f);
  const err = await generateCallScript(
    "arrive Sunday",
    parseCallConfig(callBindings())!,
    makeEnv(),
    new AbortController().signal,
  ).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CallScriptError);
  expect(classifyStepError(err, "script").reason).toBe(
    "No call placed: a provider timed out. Resend if still needed.",
  );
  expect(f).toHaveBeenCalledTimes(1);
});
it("does not retry after the caller signal aborted", async () => {
  const f = vi.fn().mockRejectedValue(new DOMException("t", "AbortError"));
  vi.stubGlobal("fetch", f);
  const ac = new AbortController();
  ac.abort();
  await expect(
    chatCompletion({ req: { model: "m", messages: [] }, env: makeEnv(), signal: ac.signal }),
  ).rejects.toThrow();
  expect(f).toHaveBeenCalledTimes(1);
});

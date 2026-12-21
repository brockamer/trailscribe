/**
 * P2-07 — End-to-end integration tests for !ai pipeline.
 *
 * Asserts:
 *   - Short reply happy path: device reply is the LLM content; ledger captures
 *     real OpenRouter usage; no email send.
 *   - Long reply email path: device reply is the canned overflow pointer;
 *     full LLM output goes to the operator email via Resend.
 *   - Budget gate: short-circuits before any LLM call.
 *   - Idempotency: replay does not double-bill the LLM or double-send email.
 *   - Empty question: rejected upstream by the grammar; handler not invoked.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";
import { monthlyTotals, recordTransaction } from "../src/core/ledger.js";

import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";

vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));

const sendReplyMock = vi.mocked(sendReply);

let app: ReturnType<typeof makeApp>;
let env: Env;
let fetchSpy: ReturnType<typeof vi.fn>;
const originalFetch = globalThis.fetch;
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function chatCompletionResponse(
  content: string,
  prompt = 50,
  completion = 100,
  finishReason = "stop",
) {
  return {
    id: "chatcmpl-test",
    choices: [{ message: { role: "assistant", content }, finish_reason: finishReason }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  };
}

function envelope(freeText: string, opts: { ts?: number } = {}) {
  return {
    Version: "2.0",
    Events: [
      {
        imei: "123456789012345",
        messageCode: 3,
        freeText,
        timeStamp: opts.ts ?? 1700000000000,
        point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0 },
      },
    ],
  };
}

async function postIpc(body: unknown): Promise<Response> {
  return app.request(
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

function makeFetchRouter(
  routes: Array<{ match: (url: string) => boolean; respond: () => Response | Promise<Response> }>,
) {
  return vi.fn(async (url: URL | RequestInfo) => {
    const u = typeof url === "string" ? url : url.toString();
    for (const r of routes) {
      if (r.match(u)) return await r.respond();
    }
    throw new Error(`unmatched fetch: ${u}`);
  });
}

beforeEach(() => {
  app = makeApp();
  env = makeTestEnv({
    LLM_INPUT_COST_PER_1K: "0.003",
    LLM_OUTPUT_COST_PER_1K: "0.015",
  });
  sendReplyMock.mockReset();
  sendReplyMock.mockResolvedValue({ count: 1 });
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe("P2-07 !ai — short reply happy path", () => {
  test("short LLM content goes straight to the device; no email send", async () => {
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () =>
          jsonResponse(
            chatCompletionResponse("Granite is an igneous rock formed from cooled magma."),
          ),
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["Granite is an igneous rock formed from cooled magma."]);

    const calls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.some((u) => u.includes("api.resend.com"))).toBe(false);

    const snap = await monthlyTotals(env);
    expect(snap.requests).toBe(1);
    expect(snap.by_command["ai"].requests).toBe(1);
    expect(snap.prompt_tokens).toBe(50);
    expect(snap.completion_tokens).toBe(100);
  });
});

describe("P2-07 !ai — long reply email path", () => {
  test("LLM content > 1600 bytes: device gets pointer; Resend gets full answer", async () => {
    const longAnswer = "x".repeat(1601);
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse(longAnswer)),
      },
      {
        match: (u) => u.includes("api.resend.com"),
        respond: () => jsonResponse({ id: "re_msg_long" }),
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai explain mineralogy in great detail"));

    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["Long answer sent by email."]);

    const resendCall = fetchSpy.mock.calls.find(
      (c: unknown[]) => typeof c[0] === "string" && c[0].includes("api.resend.com"),
    );
    expect(resendCall).toBeDefined();
    const sentBody = JSON.parse((resendCall![1] as RequestInit).body as string) as {
      to: string;
      subject: string;
      text: string;
    };
    expect(sentBody.to).toBe(env.RESEND_FROM_EMAIL);
    expect(sentBody.subject).toContain("TrailScribe !ai");
    expect(sentBody.subject).toContain("explain mineralogy");
    expect(sentBody.text).toContain(longAnswer);
    expect(sentBody.text).toContain("Question:");
  });
});

describe("P2-07 !ai — budget gate", () => {
  test("daily budget exhausted: short-circuits before any LLM call", async () => {
    // Seed today's daily ledger past the 50,000-token budget.
    const overBudgetUsage = { prompt_tokens: 40000, completion_tokens: 12000 };
    await recordTransaction({ command: "post", usage: overBudgetUsage, env });

    fetchSpy = vi.fn(async () => {
      throw new Error("should not have called fetch");
    });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai test budget"));

    expect(fetchSpy).not.toHaveBeenCalled();
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages[0]).toContain("Daily AI budget reached");
  });
});

describe("P2-07 !ai — idempotency", () => {
  test("replay of the same event hits LLM once and emails once", async () => {
    const longAnswer = "y".repeat(1601);
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse(longAnswer)),
      },
      {
        match: (u) => u.includes("api.resend.com"),
        respond: () => jsonResponse({ id: "re_msg_replay" }),
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    const ev = envelope("!ai replay test", { ts: 9876 });
    await postIpc(ev);
    await postIpc(ev);

    const calls = fetchSpy.mock.calls.map((c) => String(c[0]));
    const llmCalls = calls.filter(
      (u) => u.includes("openrouter") || u.includes("/chat/completions"),
    );
    const emailCalls = calls.filter((u) => u.includes("api.resend.com"));
    expect(llmCalls).toHaveLength(1);
    expect(emailCalls).toHaveLength(1);
  });
});

describe("P2-07 !ai — empty question", () => {
  test("rejected at parse time; LLM never called", async () => {
    fetchSpy = vi.fn(async () => {
      throw new Error("should not have called fetch");
    });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai"));

    expect(fetchSpy).not.toHaveBeenCalled();
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual([
      "!ai needs a question. Example: !ai how cold is a Sierra lake in October",
    ]);
  });
});

describe("P2-07 !ai — output cap (#265)", () => {
  // With no max_tokens, OpenRouter reserves credit for 65,536 completion tokens
  // (about $1.31 on Opus 5.5) and returns 402 when the balance is lower.
  function llmRequestBody(): { max_tokens?: number } {
    const call = fetchSpy.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes("/chat/completions"),
    );
    return JSON.parse((call![1] as RequestInit).body as string) as { max_tokens?: number };
  }

  function llmRouter(finishReason: string) {
    return makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse("Short answer.", 50, 100, finishReason)),
      },
    ]);
  }

  test("sends max_tokens 3000, room for a long answer that overflows to email", async () => {
    fetchSpy = llmRouter("stop");
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    expect(llmRequestBody().max_tokens).toBe(3000);
  });

  test("an answer cut off at the cap logs llm_finish_reason labelled ai and is still delivered", async () => {
    fetchSpy = llmRouter("length");
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const warnLines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(
      warnLines.some(
        (l: string) => l.includes('"event":"llm_finish_reason"') && l.includes('"label":"ai"'),
      ),
    ).toBe(true);
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["Short answer."]);
  });

  test("a complete answer logs no llm_finish_reason", async () => {
    fetchSpy = llmRouter("stop");
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const warnLines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warnLines.some((l: string) => l.includes('"event":"llm_finish_reason"'))).toBe(false);
  });

  // #270: the provider's safety filter stops about 1 in 20 identical requests
  // with no content. The adapter retries once; a second block gets its own reply.
  function filterRouter(outcomes: Array<"filter" | "ok">) {
    let n = 0;
    return makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () =>
          outcomes[n++] === "filter"
            ? jsonResponse(chatCompletionResponse("", 100, 314, "content_filter"))
            : jsonResponse(chatCompletionResponse("Short answer.", 100, 150, "stop")),
      },
    ]);
  }

  test("an answer filtered once is retried and delivered (#270)", async () => {
    fetchSpy = filterRouter(["filter", "ok"]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["Short answer."]);
  });

  test("an answer filtered twice tells the device the provider's filter blocked it (#270)", async () => {
    fetchSpy = filterRouter(["filter", "filter"]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["AI answer blocked by the provider's filter. Try again."]);
    expect(messages).not.toEqual(["AI returned empty reply. Try rephrasing."]);
  });
});

describe("P2-07 !ai — plain text (#271)", () => {
  // The device shows Markdown emphasis as literal asterisks and they use reply
  // budget. The prompt asks for plain text; stripping is the backstop.
  function systemPrompt(): string {
    const call = fetchSpy.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes("/chat/completions"),
    );
    const body = JSON.parse((call![1] as RequestInit).body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    return body.messages.find((m) => m.role === "system")!.content;
  }

  test("the system prompt asks for plain text, no Markdown", async () => {
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse("Granite is an igneous rock.")),
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const prompt = systemPrompt().toLowerCase();
    expect(prompt).toContain("plain text");
    expect(prompt).toContain("asterisks");
  });

  test("paired ** in the answer is stripped before the device reply", async () => {
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse("**Granite** is an __igneous__ rock.")),
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["Granite is an igneous rock."]);
  });

  test("markers are stripped before the length check, so a clean answer that fits is not emailed", async () => {
    // 54 bold one-letter words: 323 chars with markers (over the 320 budget, so
    // it would overflow to email), 107 without (one SMS page).
    const marked = Array.from({ length: 54 }, () => "**a**").join(" ");
    const clean = Array.from({ length: 54 }, () => "a").join(" ");
    expect(marked.length).toBeGreaterThan(320);
    expect(clean.length).toBeLessThanOrEqual(320);
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse(marked)),
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual([clean]);
    const calls = fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(calls.some((u: string) => u.includes("api.resend.com"))).toBe(false);
  });
});

describe("ai — OpenRouter actual cost reaches the ledger (#162)", () => {
  test("usage.cost is recorded instead of the env-rate estimate", async () => {
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => {
          const res = chatCompletionResponse("Granite is an igneous rock.");
          return jsonResponse({ ...res, usage: { ...res.usage, cost: 0.0421 } });
        },
      },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await postIpc(envelope("!ai what is granite"));

    const snap = await monthlyTotals(env);
    expect(snap.by_command["ai"]?.usd_cost).toBe(0.0421);
  });
});

describe("P2-07 !ai — one-message long reply, capped by UTF-8 bytes (D16, #336)", () => {
  async function ask(answer: string, envOverrides: Partial<Env> = {}): Promise<boolean> {
    env = makeTestEnv({ ...envOverrides });
    fetchSpy = makeFetchRouter([
      {
        match: (u) => u.includes("openrouter.ai") || u.includes("/chat/completions"),
        respond: () => jsonResponse(chatCompletionResponse(answer)),
      },
      { match: (u) => u.includes("api.resend.com"), respond: () => jsonResponse({ id: "re_d16" }) },
    ]);
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
    await postIpc(envelope("!ai tell me about the Sierra"));
    return fetchSpy.mock.calls.some((c) => String(c[0]).includes("api.resend.com"));
  }

  test("exactly 1600 ASCII bytes: one whole message, no paging, no email", async () => {
    const answer = "word ".repeat(320).trimEnd() + "s"; // 1600 bytes
    expect(new TextEncoder().encode(answer).length).toBe(1600);
    expect(await ask(answer)).toBe(false);
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual([answer]);
  });

  test("1600 bytes of non-ASCII (800 'é') arrives whole as one message", async () => {
    const answer = "é".repeat(800);
    expect(await ask(answer)).toBe(false);
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual([answer]);
  });

  test("801 'é' is 801 characters but 1602 bytes: email, not the device", async () => {
    expect(await ask("é".repeat(801))).toBe(true);
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toEqual(["Long answer sent by email."]);
  });

  test("an emoji counts 4 bytes: 399 trees + 5 ASCII = 1601 bytes goes to email", async () => {
    expect(await ask("🌲".repeat(399) + "abcde")).toBe(true);
  });

  test("cost suffix on: the suffix reserve counts, so 1590 bytes goes to email", async () => {
    expect(await ask("a".repeat(1590), { APPEND_COST_SUFFIX: "true" })).toBe(true);
  });

  test("cost suffix on: an answer within the reserve gets the suffix on the same message", async () => {
    const answer = "a".repeat(1584);
    expect(await ask(answer, { APPEND_COST_SUFFIX: "true" })).toBe(false);
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages).toHaveLength(1);
    expect(messages[0].startsWith(answer + " · ")).toBe(true);
    expect(new TextEncoder().encode(messages[0]).length).toBeLessThanOrEqual(1600);
  });

  test("the system prompt asks for at most about 1,400 characters", async () => {
    await ask("short");
    const llmCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes("chat/completions"));
    const req = JSON.parse((llmCall![1] as RequestInit).body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(req.messages[0].content).toContain("1,400 characters");
    expect(req.messages[0].content).not.toContain("280");
  });
});

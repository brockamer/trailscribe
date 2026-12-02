import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import worker from "../src/index.js";
import { makeTestEnv } from "./helpers/env.js";
import { makeExecCtx } from "./helpers/exec-ctx.js";

const originalFetch = globalThis.fetch;
let fetchMock: ReturnType<typeof vi.fn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
const controller = { cron: "0 */6 * * *", scheduledTime: 0 } as unknown as ScheduledController;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { limit_remaining: 20 } })));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  logSpy.mockRestore();
  errSpy.mockRestore();
});

test("valid env: schedules checkBalances once", async () => {
  const exec = makeExecCtx();
  worker.scheduled(controller, makeTestEnv(), exec.ctx);
  expect(exec.count()).toBe(1);
  await exec.drain();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toBe("https://openrouter.ai/api/v1/key");
});

test("invalid env: logs env_invalid with path scheduled and schedules nothing", () => {
  const exec = makeExecCtx();
  worker.scheduled(controller, makeTestEnv({ LLM_API_KEY: "" }), exec.ctx);
  const line = errSpy.mock.calls
    .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
    .find((l) => l.event === "env_invalid");
  expect(line).toMatchObject({ path: "scheduled" });
  expect(line?.variables).toContain("LLM_API_KEY");
  expect(exec.count()).toBe(0);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("wrangler.toml declares the cron for production only", () => {
  const toml = readFileSync(resolve("wrangler.toml"), "utf8");
  expect(toml).toContain('[env.production.triggers]\ncrons = ["0 */6 * * *"]');
  expect(toml).not.toMatch(/^\[triggers\]/m);
  expect(toml).not.toMatch(/^\[env\.staging\.triggers\]/m);
});

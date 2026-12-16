import { it, expect, vi } from "vitest";
// @ts-expect-error The operator CLI is native Node JavaScript.
import { uploadStyle, validateStyle } from "../scripts/set-call-style.mjs";
import { parseStyleGuide } from "../src/core/call/style.js";
const raw = JSON.stringify({
  version: 1,
  tone: ["PRIVATE_GUIDE"],
  phrasing: [],
  spoken_rules: [],
  avoid: [],
  examples: [],
});
it("passes guide only on child stdin and checks health", async () => {
  const spawn = vi.fn((_command: string, _args: string[], _options: { input: string }) => ({
    status: 0,
  }));
  const fetch = vi.fn(async () => Response.json({ env_ok: true }));
  await uploadStyle(raw, "staging", "https://example.test", { spawn, fetch });
  expect(spawn.mock.calls[0][1]).toEqual([
    "exec",
    "wrangler",
    "secret",
    "put",
    "CALL_STYLE_JSON",
    "--env",
    "staging",
  ]);
  expect(JSON.stringify(spawn.mock.calls[0].slice(0, 2))).not.toContain("PRIVATE_GUIDE");
  expect(spawn.mock.calls[0][2].input).toContain("PRIVATE_GUIDE");
  expect(fetch).toHaveBeenCalledWith("https://example.test/health", expect.anything());
});
it("invalid guide and target spawn nothing", async () => {
  const spawn = vi.fn();
  for (const [text, target] of [
    [raw, "unknown"],
    ["PRIVATE_BAD", "production"],
  ])
    await expect(
      uploadStyle(text, target, "https://example.test", { spawn, fetch: vi.fn() }),
    ).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
});
it.each([
  raw,
  "PRIVATE_BAD",
  JSON.stringify({ version: 2 }),
  JSON.stringify({ ...JSON.parse(raw), examples: null }),
  JSON.stringify({ ...JSON.parse(raw), extra: "secret" }),
  JSON.stringify({ ...JSON.parse(raw), tone: Array(4).fill("界".repeat(900)) }),
])("CLI and Worker validators agree", (text) => {
  let worker = true,
    cli = true;
  try {
    parseStyleGuide(text);
  } catch {
    worker = false;
  }
  try {
    validateStyle(text);
  } catch {
    cli = false;
  }
  expect(cli).toBe(worker);
});
it("refuses development and spawns nothing", async () => {
  const spawn = vi.fn();
  await expect(
    uploadStyle(raw, "development", "https://example.test", { spawn, fetch: vi.fn() }),
  ).rejects.toThrow(/\.dev\.vars/);
  expect(spawn).not.toHaveBeenCalled();
});

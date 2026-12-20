import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { parseCallConfig } from "../src/core/call/config.js";

/** The [env.production.vars] block of wrangler.toml as plain string values. */
function productionVars(): Record<string, string> {
  const config = readFileSync("wrangler.toml", "utf8");
  const block = /\[env\.production\.vars\]([^[]*)/.exec(config)?.[1] ?? "";
  const vars: Record<string, string> = {};
  for (const m of block.matchAll(/^([A-Z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gm))
    vars[m[1]!] = m[2] ?? m[3]!;
  return vars;
}

it("production call limits and dated prices parse once calls are enabled (#340)", () => {
  const vars = productionVars();
  // Either value is valid (a stop PR sets "false"); the rest must parse as if on.
  expect(["true", "false"]).toContain(vars.CALL_ENABLED);
  // The parser defaults to these, so check the committed strings too.
  expect(vars.CALL_MAX_USD).toBe("1");
  expect(vars.CALL_DAILY_MAX_USD).toBe("5");
  // Stand-in secrets; only the committed vars are under test.
  const cfg = parseCallConfig({
    ...vars,
    CALL_ENABLED: "true",
    CALL_FROM_NUMBER: "+15555550100",
    ELEVENLABS_VOICE_ID: "voice",
    TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "x".repeat(32),
    TWILIO_API_KEY_SID: `SK${"0".repeat(32)}`,
    TWILIO_API_KEY_SECRET: "x".repeat(32),
    ELEVENLABS_API_KEY: "x".repeat(32),
  })!;
  expect(cfg.CALL_MAX_USD).toBe(1);
  expect(cfg.CALL_DAILY_MAX_USD).toBe(5);
  expect(cfg.rates.llmInputPer1k).toBe(Number(vars.LLM_INPUT_COST_PER_1K));
  expect(cfg.rates.llmOutputPer1k).toBe(Number(vars.LLM_OUTPUT_COST_PER_1K));
  expect(cfg.rates.verifiedAt).toBeGreaterThan(Date.UTC(2026, 11, 1));
});

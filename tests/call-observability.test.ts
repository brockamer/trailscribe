import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
it("suppresses automatic URL invocation logs on staging only, keeping explicit structured logs", () => {
  const config = readFileSync("wrangler.toml", "utf8");
  expect(config).toMatch(/\[env\.staging\.observability\.logs\][^[]*invocation_logs\s*=\s*false/);
  expect(config).toMatch(/\[env\.staging\.observability\.logs\][^[]*enabled\s*=\s*true/);
  // Production keeps default invocation logs until calls are activated there.
  expect(config.match(/invocation_logs/g)?.length).toBe(1);
  expect(config).not.toMatch(/\[observability\.logs\]/);
  expect(config).not.toMatch(/\[env\.production\.observability/);
  expect(config).not.toMatch(/invocation_logs\s*=\s*true/);
});

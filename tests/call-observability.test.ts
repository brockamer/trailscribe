import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
it("suppresses automatic URL invocation logs while retaining explicit structured logs", () => {
  const config = readFileSync("wrangler.toml", "utf8");
  expect(config).toMatch(/\[observability\.logs\][^[]*invocation_logs\s*=\s*false/);
  expect(config).toMatch(/\[observability\.logs\][^[]*enabled\s*=\s*true/);
  // Environment overrides must not silently reinstate automatic request URLs.
  expect(config).not.toMatch(/invocation_logs\s*=\s*true/);
});

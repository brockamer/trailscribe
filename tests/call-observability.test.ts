import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
it("suppresses automatic URL invocation logs on staging and production, keeping explicit structured logs", () => {
  const config = readFileSync("wrangler.toml", "utf8");
  for (const env of ["staging", "production"]) {
    const block = new RegExp(`\\[env\\.${env}\\.observability\\.logs\\]([^[]*)`).exec(config)?.[1];
    expect(block, env).toMatch(/invocation_logs\s*=\s*false/);
    expect(block, env).toMatch(/enabled\s*=\s*true/);
    const parent = new RegExp(`\\[env\\.${env}\\.observability\\]([^[]*)`).exec(config)?.[1];
    expect(parent, env).toMatch(/enabled\s*=\s*true/);
  }
  expect(config.match(/invocation_logs/g)?.length).toBe(2);
  expect(config).not.toMatch(/\[observability\.logs\]/);
  expect(config).not.toMatch(/invocation_logs\s*=\s*true/);
});

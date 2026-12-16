#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
/** Mirrors the Worker schema; shared conformance tests prevent drift. */
export function validateStyle(raw) {
  try {
    if (Buffer.byteLength(raw, "utf8") > 8192) throw new Error();
    const value = JSON.parse(raw);
    const fields = ["tone", "phrasing", "spoken_rules", "avoid", "examples"];
    if (
      !value ||
      value.version !== 1 ||
      Object.keys(value).some((k) => !["version", ...fields].includes(k))
    )
      throw new Error();
    for (const field of fields) {
      const list = value[field] === undefined && field === "examples" ? [] : value[field];
      if (
        !Array.isArray(list) ||
        list.length > 12 ||
        list.some((x) => typeof x !== "string" || x.length > 1000)
      )
        throw new Error();
      value[field] = list;
    }
    return value;
  } catch {
    throw new Error("Invalid call style guide");
  }
}
/** Upload via stdin, suppress child output, then verify the configured Worker. */
export async function uploadStyle(
  raw,
  target,
  origin,
  deps = { spawn: spawnSync, fetch: globalThis.fetch },
) {
  const guide = validateStyle(raw);
  if (target === "development")
    throw new Error(
      "development is not uploadable: the default Worker name is the production Worker. Put CALL_STYLE_JSON in .dev.vars for local development.",
    );
  if (!["staging", "production"].includes(target)) throw new Error("Invalid target environment");
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("CALL_PUBLIC_ORIGIN must be an HTTPS origin");
  const args = ["exec", "wrangler", "secret", "put", "CALL_STYLE_JSON", "--env", target];
  const result = deps.spawn("pnpm", args, {
    input: JSON.stringify(guide),
    stdio: ["pipe", "ignore", "ignore"],
    shell: false,
  });
  if (result.status !== 0) throw new Error("Style upload failed");
  const health = await deps.fetch(new URL("/health", url).href, {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!health.ok || (await health.json()).env_ok !== true)
    throw new Error("Style uploaded; Worker health check failed");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [path, flag, target] = process.argv.slice(2);
    if (!path || flag !== "--env" || process.argv.length !== 5) throw new Error();
    await uploadStyle(readFileSync(path, "utf8"), target, process.env.CALL_PUBLIC_ORIGIN);
    console.log("Private call style uploaded; Worker environment is healthy.");
  } catch {
    console.error(
      "Usage: set-call-style.mjs <file> --env staging|production. For local development put CALL_STYLE_JSON in .dev.vars; this script cannot target it.\n" +
        "Call style setup failed. Verify the local file, --env target, CALL_PUBLIC_ORIGIN, Wrangler access and Worker health.",
    );
    process.exitCode = 1;
  }
}

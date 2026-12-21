import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

import { buildReply } from "../src/core/reply.js";
import { makeTestEnv } from "./helpers/env.js";

/**
 * Golden outputs of the paged `buildReply` path (#336). Recorded from the tree
 * before D16 changed anything, so every command that does not opt into the long
 * path keeps its reply byte-for-byte. Never edit `reply-golden.json` by hand:
 * a diff there means a short-path reply changed. Re-record only for an approved
 * change to the 320/160 contract, with `GOLDEN_WRITE=1 pnpm vitest run tests/reply-golden.test.ts`.
 */
const GOLDEN = resolve(__dirname, "fixtures/reply-golden.json");

const JOURNAL =
  "https://brockamer.github.io/trailscribe-journal/2026/12/21/a-long-slug-for-a-journal-post-title-here/";
const MAPS = "https://www.google.com/maps/search/?api=1&query=37.74210,-119.59310";
const SHARE = "https://share.garmin.com/trailscribe";

function body(n: number, seed = "abcdefghij"): string {
  return seed.repeat(Math.ceil(n / seed.length)).slice(0, n);
}

interface Case {
  name: string;
  body: string;
  journalUrl?: string;
  links?: string[];
  cost?: number;
  estimated?: boolean;
  suffix: boolean;
}

const LENGTHS = [0, 1, 150, 151, 152, 159, 160, 161, 200, 310, 315, 320, 321, 400];
const CASES: Case[] = [];
for (const n of LENGTHS) {
  CASES.push({ name: `plain ${n}`, body: body(n), suffix: false });
  CASES.push({ name: `suffix ${n}`, body: body(n), cost: 1.234, suffix: true });
  CASES.push({ name: `suffix-est ${n}`, body: body(n), cost: 12.5, estimated: true, suffix: true });
  CASES.push({ name: `journal ${n}`, body: body(n), journalUrl: JOURNAL, suffix: false });
  CASES.push({
    name: `journal+suffix ${n}`,
    body: body(n),
    journalUrl: JOURNAL,
    cost: 0.5,
    suffix: true,
  });
  CASES.push({ name: `links ${n}`, body: body(n), links: [MAPS, SHARE], suffix: false });
  CASES.push({
    name: `links+suffix ${n}`,
    body: body(n),
    links: [MAPS, SHARE],
    cost: 3,
    suffix: true,
  });
}
// Non-ASCII on the paged path: `.length` counts UTF-16 units; pinned as-is.
CASES.push({ name: "non-ascii 170", body: body(170, "é°’—🌲"), suffix: false });
CASES.push({ name: "multiline", body: "line one\nline two\nline three", suffix: false });

function run(c: Case): string[] | string {
  try {
    return buildReply({
      body: c.body,
      journalUrl: c.journalUrl,
      links: c.links,
      costUsdMtd: c.cost,
      costEstimated: c.estimated,
      env: makeTestEnv({ APPEND_COST_SUFFIX: c.suffix ? "true" : "false" }),
    });
  } catch (e) {
    return `THROWS: ${e instanceof Error ? e.message : String(e)}`;
  }
}

describe("buildReply — paged path golden outputs (#336)", () => {
  if (process.env.GOLDEN_WRITE === "1") {
    test("record", () => {
      const out = Object.fromEntries(CASES.map((c) => [c.name, run(c)]));
      writeFileSync(GOLDEN, JSON.stringify(out, null, 2) + "\n");
    });
    return;
  }
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, string[] | string>;
  test("golden covers every case", () => {
    expect(Object.keys(golden).sort()).toEqual(CASES.map((c) => c.name).sort());
  });
  for (const c of CASES) {
    test(c.name, () => {
      expect(run(c)).toEqual(golden[c.name]);
    });
  }
});

import { describe, it, expect } from "vitest";
import { parseStyleGuide } from "../src/core/call/style.js";
const guide = { version: 1, tone: [], phrasing: [], spoken_rules: [], avoid: [], examples: [] };
describe("private style guide", () => {
  it("accepts an empty template", () =>
    expect(parseStyleGuide(JSON.stringify(guide))).toEqual(guide));
  it.each([
    { ...guide, version: 2 },
    { ...guide, extra: "PRIVATE" },
    { ...guide, tone: [1] },
    { ...guide, examples: Array(13).fill("x") },
  ])("rejects invalid structure without echoing content", (value) => {
    expect(() => parseStyleGuide(JSON.stringify(value))).toThrow("Invalid call style guide");
  });
  it("bounds bytes, not only characters", () =>
    expect(() =>
      parseStyleGuide(JSON.stringify({ ...guide, tone: Array(4).fill("界".repeat(900)) })),
    ).toThrow());
  it("does not expose malformed JSON", () =>
    expect(() => parseStyleGuide("PRIVATE")).toThrow("Invalid call style guide"));
});

import { it, expect } from "vitest";
import { pcmToWav } from "../src/core/call/audio.js";
it("measures 180 seconds from samples, excluding WAV header", () => {
  const result = pcmToWav(new Uint8Array(5760000));
  expect(result.durationSeconds).toBe(180);
  expect(result.bytes.length).toBe(5760044);
  const v = new DataView(result.bytes.buffer);
  expect(v.getUint32(24, true)).toBe(16000);
  expect(v.getUint16(22, true)).toBe(1);
  expect(v.getUint16(34, true)).toBe(16);
});
it.each([0, 1, 5760002])("rejects invalid or overlong audio %i", (length) =>
  expect(() => pcmToWav(new Uint8Array(length))).toThrow(),
);

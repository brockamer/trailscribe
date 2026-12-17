import { it, expect } from "vitest";
import { normalizeUlaw, ulawDecode, ulawEncode, ulawToWav } from "../src/core/call/audio.js";
const peak = (u: Uint8Array) => Math.max(...[...u].map((b) => Math.abs(ulawDecode(b))));
it("measures 180 seconds from samples and writes a mu-law WAV header", () => {
  const result = ulawToWav(new Uint8Array(1440000));
  expect(result.durationSeconds).toBe(180);
  expect(result.bytes.length).toBe(1440058);
  const v = new DataView(result.bytes.buffer);
  expect(v.getUint32(4, true)).toBe(result.bytes.length - 8);
  expect(v.getUint32(16, true)).toBe(18);
  expect(v.getUint16(20, true)).toBe(7);
  expect(v.getUint16(22, true)).toBe(1);
  expect(v.getUint32(24, true)).toBe(8000);
  expect(v.getUint32(28, true)).toBe(8000);
  expect(v.getUint16(32, true)).toBe(1);
  expect(v.getUint16(34, true)).toBe(8);
  expect(v.getUint16(36, true)).toBe(0);
  expect(v.getUint32(42, true)).toBe(4);
  expect(v.getUint32(46, true)).toBe(1440000);
  expect(v.getUint32(54, true)).toBe(1440000);
});
it("rejects empty audio", () =>
  expect(() => ulawToWav(new Uint8Array(0))).toThrow("Invalid call audio duration"));
it("rejects overlong audio with the too-long message", () =>
  expect(() => ulawToWav(new Uint8Array(1440001))).toThrow("ElevenLabs audio too long"));
it("round-trips known mu-law values", () => {
  expect(ulawDecode(0xff)).toBe(0);
  expect(ulawDecode(0x80)).toBe(32124);
  expect(ulawDecode(0x00)).toBe(-32124);
  expect(ulawEncode(0)).toBe(0xff);
  expect(ulawEncode(32124)).toBe(0x80);
  expect(ulawEncode(-32124)).toBe(0x00);
  for (let b = 0; b < 256; b++) if (b !== 0x7f) expect(ulawEncode(ulawDecode(b))).toBe(b);
});
it("raises a quiet signal without exceeding the target peak", () => {
  const quiet = new Uint8Array([ulawEncode(1000), ulawEncode(-2000), 0xff]);
  const out = normalizeUlaw(quiet);
  expect(peak(out)).toBeGreaterThan(peak(quiet));
  expect(peak(out)).toBeLessThanOrEqual(29160 * 1.04);
});
it("leaves loud audio and silence unchanged", () => {
  const loud = new Uint8Array([ulawEncode(31000), ulawEncode(-100)]);
  expect(normalizeUlaw(loud)).toBe(loud);
  const silence = new Uint8Array([0xff, 0xff]);
  expect(normalizeUlaw(silence)).toBe(silence);
});
it("caps gain at 4x", () => {
  const out = normalizeUlaw(new Uint8Array([ulawEncode(500)]));
  expect(ulawDecode(out[0])).toBeGreaterThan(1900);
  expect(ulawDecode(out[0])).toBeLessThan(2100);
});

it("pads an odd-length data chunk with mu-law silence and counts the pad in RIFF size", () => {
  const result = ulawToWav(new Uint8Array(3).fill(0x10));
  const v = new DataView(result.bytes.buffer);
  expect(result.bytes.length).toBe(62);
  expect(v.getUint32(4, true)).toBe(result.bytes.length - 8);
  expect(v.getUint32(54, true)).toBe(3);
  expect(result.bytes[61]).toBe(0xff);
  expect(result.durationSeconds).toBe(3 / 8000);
});

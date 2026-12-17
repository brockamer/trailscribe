import { AUDIO_TOO_LONG } from "./errors.js";
const MAX_ULAW_BYTES = 1440000;
const TARGET_PEAK = Math.round(0.89 * 32767);
const MAX_GAIN = 4;

/** Decode one G.711 mu-law byte to linear 16-bit. */
export function ulawDecode(byte: number): number {
  const u = ~byte & 0xff;
  const magnitude = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return u & 0x80 ? 0x84 - magnitude : magnitude - 0x84;
}

/** Encode one linear 16-bit sample as a G.711 mu-law byte. */
export function ulawEncode(sample: number): number {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  s = Math.min(s, 32635) + 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * Peak-normalize mu-law audio to about -1 dBFS. Gain is capped at 4x (+12 dB),
 * never attenuates, and leaves silence unchanged.
 */
export function normalizeUlaw(ulaw: Uint8Array): Uint8Array {
  let peak = 0;
  for (const b of ulaw) peak = Math.max(peak, Math.abs(ulawDecode(b)));
  if (!peak) return ulaw;
  const gain = Math.min(TARGET_PEAK / peak, MAX_GAIN);
  if (gain <= 1) return ulaw;
  return ulaw.map((b) => ulawEncode(ulawDecode(b) * gain));
}

/** Wrap bounded 8 kHz mono mu-law in a WAV (format tag 7) without estimating from text. */
export function ulawToWav(ulaw: Uint8Array): { bytes: Uint8Array; durationSeconds: number } {
  if (ulaw.length > MAX_ULAW_BYTES) throw new Error(AUDIO_TOO_LONG);
  if (!ulaw.length) throw new Error("Invalid call audio duration");
  const pad = ulaw.length % 2; // RIFF chunks are word-aligned; pad an odd data chunk.
  const bytes = new Uint8Array(58 + ulaw.length + pad);
  const v = new DataView(bytes.buffer);
  const text = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  v.setUint32(4, 50 + ulaw.length + pad, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 18, true);
  v.setUint16(20, 7, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true);
  v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  v.setUint16(36, 0, true);
  text(38, "fact");
  v.setUint32(42, 4, true);
  v.setUint32(46, ulaw.length, true);
  text(50, "data");
  v.setUint32(54, ulaw.length, true);
  bytes.set(ulaw, 58);
  if (pad) bytes[58 + ulaw.length] = 0xff; // mu-law silence
  return { bytes, durationSeconds: ulaw.length / 8000 };
}

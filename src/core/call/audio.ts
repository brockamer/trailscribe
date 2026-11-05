/** Wrap bounded 16 kHz mono signed-16 PCM in WAV without estimating from text. */
export function pcmToWav(pcm: Uint8Array): { bytes: Uint8Array; durationSeconds: number } {
  if (!pcm.length || pcm.length % 2 || pcm.length > 5760000)
    throw new Error("Invalid call audio duration");
  const bytes = new Uint8Array(44 + pcm.length);
  const v = new DataView(bytes.buffer);
  const text = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  v.setUint32(4, 36 + pcm.length, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, pcm.length, true);
  bytes.set(pcm, 44);
  return { bytes, durationSeconds: pcm.length / 32000 };
}

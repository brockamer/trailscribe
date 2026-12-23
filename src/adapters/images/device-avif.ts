/** Device media byte limit (Garmin IPC Inbound Media: images ≤ 1 MB). */
export const DEVICE_MEDIA_MAX_BYTES = 1_000_000;

export type DeviceAvifResult =
  | { ok: true; data: ArrayBuffer; quality: 75 | 50; bytes: number }
  | { ok: false; reason: "too_large"; bytes: number }
  | { ok: false; reason: "not_avif"; contentType: string };

/** A fresh single-use stream over `source`. */
function streamOf(source: ArrayBuffer): ReadableStream<Uint8Array> {
  return new Response(source).body as ReadableStream<Uint8Array>;
}

type Attempt = { ok: true; data: ArrayBuffer } | { ok: false; contentType: string };

async function encode(
  images: ImagesBinding,
  source: ArrayBuffer,
  quality: number,
): Promise<Attempt> {
  const res = await images
    .input(streamOf(source))
    .transform({ width: 1080, height: 1080, fit: "scale-down" })
    .output({ format: "image/avif", quality });
  const contentType = res.contentType();
  if (contentType !== "image/avif") return { ok: false, contentType };
  return { ok: true, data: await new Response(res.image()).arrayBuffer() };
}

/**
 * Convert an image to AVIF within the device limit: 1080x1080 max, quality 75,
 * one retry at 50. Binding errors (ImagesError) propagate to the caller.
 */
export async function toDeviceAvif(
  images: ImagesBinding,
  source: ArrayBuffer,
): Promise<DeviceAvifResult> {
  let bytes = 0;
  for (const quality of [75, 50] as const) {
    const attempt = await encode(images, source, quality);
    if (!attempt.ok) {
      return { ok: false, reason: "not_avif", contentType: attempt.contentType };
    }
    bytes = attempt.data.byteLength;
    if (bytes <= DEVICE_MEDIA_MAX_BYTES) {
      return { ok: true, data: attempt.data, quality, bytes };
    }
  }
  return { ok: false, reason: "too_large", bytes };
}

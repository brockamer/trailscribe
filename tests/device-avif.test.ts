import { describe, expect, it } from "vitest";
import { DEVICE_MEDIA_MAX_BYTES, toDeviceAvif } from "../src/adapters/images/device-avif";
import { fakeImages, imagesError } from "./helpers/images";

const src = new Uint8Array([1, 2, 3]).buffer;
const avif = (bytes: number) => ({ contentType: "image/avif", bytes });

describe("toDeviceAvif", () => {
  it("accepts q75 under the limit", async () => {
    const f = fakeImages([avif(500_000)]);
    const r = await toDeviceAvif(f.binding, src);
    expect(r).toMatchObject({ ok: true, quality: 75, bytes: 500_000 });
    expect(f.attempts).toHaveLength(1);
  });

  it("retries at q50 when q75 is over", async () => {
    const f = fakeImages([avif(1_200_000), avif(800_000)]);
    const r = await toDeviceAvif(f.binding, src);
    expect(r).toMatchObject({ ok: true, quality: 50, bytes: 800_000 });
  });

  it("reports too_large with the q50 bytes", async () => {
    const f = fakeImages([avif(1_200_000), avif(1_100_000)]);
    expect(await toDeviceAvif(f.binding, src)).toEqual({
      ok: false,
      reason: "too_large",
      bytes: 1_100_000,
    });
  });

  it("rejects non-AVIF output without retrying", async () => {
    const f = fakeImages([{ contentType: "image/webp", bytes: 10 }]);
    expect(await toDeviceAvif(f.binding, src)).toEqual({
      ok: false,
      reason: "not_avif",
      contentType: "image/webp",
    });
    expect(f.attempts).toHaveLength(1);
  });

  it("accepts exactly the limit", async () => {
    const f = fakeImages([avif(DEVICE_MEDIA_MAX_BYTES)]);
    expect(await toDeviceAvif(f.binding, src)).toMatchObject({
      ok: true,
      quality: 75,
    });
  });

  it("lets binding errors propagate", async () => {
    const f = fakeImages([{ error: imagesError(9422) }]);
    await expect(toDeviceAvif(f.binding, src)).rejects.toMatchObject({
      code: 9422,
    });
  });

  it("uses the device transform and output options, fresh stream each attempt", async () => {
    const f = fakeImages([avif(1_200_000), avif(10)]);
    await toDeviceAvif(f.binding, src);
    const t = { width: 1080, height: 1080, fit: "scale-down" };
    expect(f.attempts.map((a) => a.transform)).toEqual([t, t]);
    expect(f.attempts.map((a) => a.output)).toEqual([
      { format: "image/avif", quality: 75 },
      { format: "image/avif", quality: 50 },
    ]);
    expect(f.attempts[0].stream).not.toBe(f.attempts[1].stream);
  });
});

import { it, expect, vi } from "vitest";
import { settleWithin } from "../src/core/call/settle.js";
it("returns after rejected work without timing out", async () => {
  const t = vi.fn();
  await settleWithin([Promise.reject(new Error("x")), Promise.resolve(1)], 50, t);
  expect(t).not.toHaveBeenCalled();
});
it("gives up on work that never settles and reports once", async () => {
  const t = vi.fn();
  await settleWithin([new Promise(() => {})], 20, t);
  expect(t).toHaveBeenCalledTimes(1);
});
it("never throws even if the timeout callback does", async () => {
  await expect(
    settleWithin([new Promise(() => {})], 10, () => {
      throw new Error("x");
    }),
  ).resolves.toBeUndefined();
});

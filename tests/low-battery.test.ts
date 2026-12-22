import { beforeEach, describe, expect, test, vi } from "vitest";
import { makeTestEnv } from "./helpers/env.js";
import type { GarminEvent } from "../src/core/types.js";
import {
  LOW_BATTERY_WRITE_GAP_MS,
  lowBatteryDuring,
  recordLowBattery,
} from "../src/core/low-battery.js";

const IMEI = "300052030374220";
const START = Date.parse("2026-12-02T15:00:00Z");
const MIN = 60_000;
const at = (min: number, lowBattery?: number, messageCode = 0): GarminEvent => ({
  imei: IMEI,
  messageCode,
  timeStamp: START + min * MIN,
  status: { lowBattery },
});

let env: ReturnType<typeof makeTestEnv>;
beforeEach(() => {
  env = makeTestEnv();
});

describe("low battery during an outing (#400)", () => {
  test("a report during the outing is found at the Stop", async () => {
    await recordLowBattery(env, at(30, 1));
    expect(await lowBatteryDuring(env, START, at(60, 0, 12))).toBe(START + 30 * MIN);
  });

  test.each([[0], [2], [undefined]])("flag %s is not a low battery", async (flag) => {
    const get = vi.spyOn(env.TS_TRACKS, "get");
    await recordLowBattery(env, at(30, flag));
    expect(get).not.toHaveBeenCalled();
    expect(await lowBatteryDuring(env, START, at(60, flag, 12))).toBeNull();
  });

  test("an event with no status block is not a low battery", async () => {
    await recordLowBattery(env, { ...at(30), status: undefined });
    expect(await lowBatteryDuring(env, START, { ...at(60), status: undefined })).toBeNull();
  });

  test("the Stop's own flag counts", async () => {
    expect(await lowBatteryDuring(env, START, at(60, 1, 12))).toBe(START + 60 * MIN);
  });

  test("reports before the start or after the Stop belong to another outing", async () => {
    await recordLowBattery(env, at(-1, 1));
    expect(await lowBatteryDuring(env, START, at(60, 0, 12))).toBeNull();
    await recordLowBattery(env, at(90, 1));
    expect(await lowBatteryDuring(env, START, at(60, 0, 12))).toBeNull();
  });

  test("reports close together are written once; an older one never replaces a newer one", async () => {
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await recordLowBattery(env, at(30, 1));
    await recordLowBattery(env, at(32, 1));
    await recordLowBattery(env, at(5, 1));
    expect(put).toHaveBeenCalledTimes(1);
    await recordLowBattery(env, at(30 + LOW_BATTERY_WRITE_GAP_MS / MIN, 1));
    expect(put).toHaveBeenCalledTimes(2);
  });
});

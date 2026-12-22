import type { Env } from "../env.js";
import { getJSON, putJSON } from "../adapters/storage/kv.js";
import type { GarminEvent } from "./types.js";

/**
 * The device's low-battery flag during an outing (#400), so the track record can
 * say why a track ended early. One key per device holds the latest report.
 */

/** A week, like the tracking event history: longer than any session or Garmin retry. */
const LOW_BATTERY_TTL_SECONDS = 7 * 86_400;
/** A low battery stays low, so reports closer than this to the stored one are not written (KV writes are limited per day). */
export const LOW_BATTERY_WRITE_GAP_MS = 10 * 60_000;

interface LowBatteryRecord {
  /** Device time of the latest stored report (ms epoch). */
  lastAt: number;
}

export const lowBatteryKey = (imei: string): string => `track_low_battery:${imei}`;

/** Garmin sends 0 (not low), 1 (low, under 25%) or 2 (not reported on this message). Only 1 counts. */
export const reportsLowBattery = (event: GarminEvent): boolean => event.status?.lowBattery === 1;

/** Store a low-battery report. No read or write for any other event; an older report never replaces a newer one. */
export async function recordLowBattery(env: Env, event: GarminEvent): Promise<void> {
  if (!reportsLowBattery(event) || !Number.isFinite(event.timeStamp)) return;
  const key = lowBatteryKey(event.imei);
  const stored = await getJSON<LowBatteryRecord>(env.TS_TRACKS, key);
  if (stored && event.timeStamp < stored.lastAt + LOW_BATTERY_WRITE_GAP_MS) return;
  await putJSON(env.TS_TRACKS, key, { lastAt: event.timeStamp } satisfies LowBatteryRecord, {
    expirationTtl: LOW_BATTERY_TTL_SECONDS,
  });
}

/**
 * When the device last reported a low battery between `startedAt` and the Stop
 * Track event, or null. The Stop's own flag is read from the event, so it counts
 * even when its report was too close to the last one to be stored.
 */
export async function lowBatteryDuring(
  env: Env,
  startedAt: number,
  stop: GarminEvent,
): Promise<number | null> {
  if (reportsLowBattery(stop)) return stop.timeStamp;
  const stored = await getJSON<LowBatteryRecord>(env.TS_TRACKS, lowBatteryKey(stop.imei));
  if (!stored || stored.lastAt < startedAt || stored.lastAt > stop.timeStamp) return null;
  return stored.lastAt;
}

import type { Env } from "../../env.js";
import { sendReply } from "./garmin-ipc-inbound.js";
import { sendMedia, type DeviceMedia } from "./garmin-ipc-media.js";

/** A media attachment for IPC Inbound `/api/Messaging/Media` (#285, #337). */
export type OutboundMedia = DeviceMedia;

/**
 * Deliver text pages or one media item to the device (#268 media seam).
 * Pages go to `sendReply` (`/api/Messaging/Message`). A media payload sends
 * only the media via `sendMedia` (`/api/Messaging/Media`); its pages are
 * ignored, so callers send any text first.
 * `opts.key` is the idempotency key of the message being answered; it is
 * logged on the send lines (#319).
 */
export async function deliver(
  imei: string,
  payload: { pages: string[]; media?: OutboundMedia },
  env: Env,
  opts: { key?: string; retryPolicy?: "default" | "none" } = {},
): Promise<{ count: number }> {
  if (payload.media !== undefined) {
    return sendMedia(imei, payload.media, env, { key: opts.key });
  }
  return sendReply(imei, payload.pages, env, {
    key: opts.key,
    ...(opts.retryPolicy ? { retryPolicy: opts.retryPolicy } : {}),
  });
}

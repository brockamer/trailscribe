import type { Env } from "../../env.js";
import { ipcInboundDryRun } from "../../env.js";
import { log } from "../logging/worker-logs.js";

/** IPC Inbound 3.1.4: image ≤ 1 MB, treated as 1,000,000 bytes. */
const MEDIA_MAX_BYTES = 1_000_000;
/** Caption limit in code points. */
const CAPTION_MAX_CHARS = 160;
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Typed error from `sendMedia`. `status: 0` means no HTTP response was
 * received: a guard failed before any request, or the network failed or timed out.
 */
export class IpcMediaError extends Error {
  public readonly status: number;
  public readonly code?: number;
  public readonly description?: string;

  constructor(opts: { status: number; message: string; code?: number; description?: string }) {
    super(opts.message);
    this.name = "IpcMediaError";
    this.status = opts.status;
    this.code = opts.code;
    this.description = opts.description;
  }
}

/** An image for the device (#337): AVIF only. */
export interface DeviceMedia {
  mimeType: "image/avif";
  data: ArrayBuffer;
  caption: string;
}

interface MediaErrorBody {
  Code?: number;
  Description?: string;
  Message?: string;
}

/**
 * Send one image to an inReach device via IPC Inbound `POST /api/Messaging/Media`
 * (multipart/form-data, #285/#337). One attempt, no retries: a retry could put
 * the image on the device twice. Never logs the bytes or the API key.
 */
export async function sendMedia(
  imei: string,
  media: DeviceMedia,
  env: Env,
  opts: { key?: string; timeoutMs?: number } = {},
): Promise<{ count: number; mediaId?: string }> {
  const bytes = media.data.byteLength;
  const captionChars = [...media.caption].length;
  if ((media.mimeType as string) !== "image/avif") {
    throw new IpcMediaError({ status: 0, message: `unsupported media type ${media.mimeType}` });
  }
  if (bytes < 1 || bytes > MEDIA_MAX_BYTES) {
    throw new IpcMediaError({
      status: 0,
      message: `image of ${bytes} bytes is outside 1..${MEDIA_MAX_BYTES}`,
    });
  }
  if (captionChars > CAPTION_MAX_CHARS) {
    throw new IpcMediaError({
      status: 0,
      message: `caption of ${captionChars} characters exceeds ${CAPTION_MAX_CHARS}`,
    });
  }

  if (ipcInboundDryRun(env)) {
    log({
      event: "ipc_inbound_media_dry_run",
      level: "info",
      key: opts.key,
      imei,
      bytes,
      captionChars,
    });
    return { count: 0 };
  }

  const form = new FormData();
  form.append("Recipients", imei);
  form.append("Sender", env.IPC_INBOUND_SENDER);
  form.append("Message", media.caption);
  form.append("Timestamp", new Date().toISOString());
  form.append("Media", new Blob([media.data], { type: "image/avif" }), "image.avif");

  let res: Response;
  try {
    res = await fetch(`${env.GARMIN_IPC_INBOUND_BASE_URL}/api/Messaging/Media`, {
      method: "POST",
      headers: { "X-API-Key": env.GARMIN_IPC_INBOUND_API_KEY },
      body: form,
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (e) {
    throw new IpcMediaError({
      status: 0,
      message: `network error: ${e instanceof Error ? e.message : String(e)}`,
    });
  }

  if (res.status !== 200) {
    let body: MediaErrorBody = {};
    try {
      body = (await res.json()) as MediaErrorBody;
    } catch {
      // non-JSON error body: keep the status only
    }
    throw new IpcMediaError({
      status: res.status,
      message: `IPC Inbound /Media ${res.status}`,
      code: body.Code,
      description: body.Description,
    });
  }

  // Garmin has accepted the image; an unreadable 200 body must not look like a failure.
  let ok: { count: number; mediaId?: string };
  try {
    ok = (await res.json()) as { count: number; mediaId?: string };
  } catch (e) {
    log({
      event: "ipc_inbound_media_body_unreadable",
      level: "warn",
      key: opts.key,
      imei,
      error: (e instanceof Error ? e.message : String(e)).slice(0, 200),
    });
    return { count: 1 };
  }
  log({
    event: "ipc_inbound_media_sent",
    level: "info",
    key: opts.key,
    imei,
    status: 200,
    count: ok.count,
    mediaId: ok.mediaId,
    bytes,
  });
  return { count: ok.count, mediaId: ok.mediaId };
}

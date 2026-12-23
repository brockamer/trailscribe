import { describe, test, expect, beforeEach, vi, type Mock } from "vitest";
import {
  createPrediction,
  fetchOutput,
  ImageGenError,
  isTerminalStatus,
} from "../src/adapters/ai/replicate.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";

let env: Env;
let fetchImpl: Mock<typeof fetch>;

beforeEach(() => {
  env = makeTestEnv();
  fetchImpl = vi.fn();
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;

function predictionResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function imageResponse(bytes: ArrayBuffer, mimeType = "image/png"): Response {
  return new Response(bytes, {
    status: 200,
    headers: { "content-type": mimeType },
  });
}

describe("ImageGenError — shape", () => {
  test("name, status, and providerResponse are exposed", () => {
    const err = new ImageGenError({ status: 503, message: "x", providerResponse: "service down" });
    expect(err.name).toBe("ImageGenError");
    expect(err.status).toBe(503);
    expect(err.providerResponse).toBe("service down");
  });
});

// ---------------------------------------------------------------------------
// #268 — webhook mode. Create returns at once; Replicate calls back on the
// terminal state and the output is downloaded in a separate step.
// ---------------------------------------------------------------------------

const WEBHOOK = "https://w.test/replicate/callback?key=k1";

describe("createPrediction — webhook mode (#268)", () => {
  test("POSTs input, webhook and the completed filter, with no Prefer header", async () => {
    fetchImpl.mockResolvedValueOnce(predictionResponse({ id: "pred-1", status: "starting" }));
    const r = await createPrediction({
      prompt: "a lake at dusk",
      resolution: "2 MP",
      webhookUrl: WEBHOOK,
      env,
      fetchImpl,
    });
    expect(r).toEqual({ id: "pred-1", status: "starting" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.replicate.com/v1/models/${env.IMAGE_MODEL}/predictions`);
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${env.IMAGE_API_KEY}`);
    expect(headers.Prefer).toBeUndefined();
    expect(JSON.parse(init.body as string)).toEqual({
      input: { prompt: "a lake at dusk", resolution: "2 MP" },
      webhook: WEBHOOK,
      webhook_events_filter: ["completed"],
    });
  });

  test("a 4xx surfaces as ImageGenError with the provider body", async () => {
    fetchImpl.mockResolvedValueOnce(new Response("bad input", { status: 422 }));
    await expect(
      createPrediction({ prompt: "x", webhookUrl: WEBHOOK, env, fetchImpl }),
    ).rejects.toMatchObject({
      name: "ImageGenError",
      status: 422,
      providerResponse: "bad input",
    });
  });

  test("a network error surfaces as ImageGenError status 0", async () => {
    fetchImpl.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(
      createPrediction({ prompt: "x", webhookUrl: WEBHOOK, env, fetchImpl }),
    ).rejects.toMatchObject({
      status: 0,
    });
  });

  test("a response without an id is an error, not a silent deferral", async () => {
    fetchImpl.mockResolvedValueOnce(predictionResponse({ status: "starting" }));
    await expect(
      createPrediction({ prompt: "x", webhookUrl: WEBHOOK, env, fetchImpl }),
    ).rejects.toBeInstanceOf(ImageGenError);
  });

  test("rejects a non-replicate IMAGE_PROVIDER", async () => {
    const other = { ...env, IMAGE_PROVIDER: "other" };
    await expect(
      createPrediction({ prompt: "x", webhookUrl: WEBHOOK, env: other, fetchImpl }),
    ).rejects.toBeInstanceOf(ImageGenError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("fetchOutput (#268)", () => {
  test("downloads a string output without an Authorization header", async () => {
    fetchImpl.mockResolvedValueOnce(imageResponse(PNG_BYTES, "image/webp"));
    const r = await fetchOutput(
      { id: "p", output: "https://replicate.delivery/a.webp" },
      env,
      fetchImpl,
    );
    expect(r.mimeType).toBe("image/webp");
    expect(r.bytes.byteLength).toBe(4);
    expect(r.model).toBe(env.IMAGE_MODEL);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(init).toEqual({ redirect: "manual" });
    expect(init?.headers).toBeUndefined();
  });

  test("Review Focus 3: an array output uses the first URL", async () => {
    fetchImpl.mockResolvedValueOnce(imageResponse(PNG_BYTES));
    await fetchOutput(
      { id: "p", output: ["https://replicate.delivery/1.png", "https://replicate.delivery/2.png"] },
      env,
      fetchImpl,
    );
    expect(fetchImpl.mock.calls[0][0]).toBe("https://replicate.delivery/1.png");
  });

  test("an empty output is an ImageGenError carrying the prediction id", async () => {
    await expect(fetchOutput({ id: "p9", output: null }, env, fetchImpl)).rejects.toMatchObject({
      predictionId: "p9",
    });
  });

  test("an HTTP error on download is an ImageGenError", async () => {
    fetchImpl.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    await expect(
      fetchOutput({ id: "p", output: "https://replicate.delivery/a.webp" }, env, fetchImpl),
    ).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("fetchOutput limits (#405)", () => {
  const get = (output: string) => fetchOutput({ id: "p7", output }, env, fetchImpl);

  test.each([
    "http://replicate.delivery/a.webp",
    "https://evilreplicate.delivery/a.webp",
    "https://replicate.delivery.evil.com/a.webp",
    "https://replicate.delivery@evil.com/a.webp",
    "not a url",
  ])("refuses %s without fetching", async (url) => {
    const err = await get(`${url}?sig=SECRET`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageGenError);
    expect(err).toMatchObject({ predictionId: "p7" });
    expect((err as Error).message).not.toContain("SECRET");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("accepts a subdomain", async () => {
    fetchImpl.mockResolvedValueOnce(imageResponse(PNG_BYTES));
    await expect(get("https://pbxt.replicate.delivery/a.webp")).resolves.toBeDefined();
  });

  test("a redirect is not followed and is an ImageGenError", async () => {
    fetchImpl.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://evil.com/x" } }),
    );
    await expect(get("https://replicate.delivery/a.webp")).rejects.toMatchObject({
      status: 302,
      predictionId: "p7",
    });
    expect(fetchImpl.mock.calls).toHaveLength(1);
    expect((fetchImpl.mock.calls[0] as unknown[])[1]).toEqual({ redirect: "manual" });
  });

  test("a network error message keeps no query string", async () => {
    fetchImpl.mockRejectedValueOnce(
      new Error("cannot load https://replicate.delivery/a?sig=SECRET"),
    );
    const err = (await get("https://replicate.delivery/a?sig=SECRET").catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(ImageGenError);
    expect(err.message).not.toContain("SECRET");
  });

  test("a download over 20 MiB stops early and is an ImageGenError", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (++pulls > 40) return c.close();
        c.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    fetchImpl.mockResolvedValueOnce(new Response(body));
    // Not `.rejects`: a regression would make vitest print the whole download.
    const out = await get("https://replicate.delivery/a.webp").then(
      () => "resolved",
      (e: unknown) => e,
    );
    expect(out).toBeInstanceOf(ImageGenError);
    expect(out).toMatchObject({ predictionId: "p7" });
    expect(pulls).toBeLessThan(25);
  });
});

describe("isTerminalStatus (#268)", () => {
  test("succeeded, failed, canceled and aborted are terminal; starting and processing are not", () => {
    for (const s of ["succeeded", "failed", "canceled", "aborted"])
      expect(isTerminalStatus(s)).toBe(true);
    for (const s of ["starting", "processing", "something-new"])
      expect(isTerminalStatus(s)).toBe(false);
  });
});

describe("provider watch (#272)", () => {
  const mkWatch = () => ({ creditError: vi.fn(), success: vi.fn() });
  const create = (watch: ReturnType<typeof mkWatch>) =>
    createPrediction({ prompt: "a lake", webhookUrl: WEBHOOK, env, fetchImpl, watch });

  test("a 402 goes to watch.creditError and the same ImageGenError is rethrown", async () => {
    const watch = mkWatch();
    fetchImpl.mockResolvedValueOnce(
      new Response('{"detail":"Insufficient credit"}', { status: 402 }),
    );
    const err = await create(watch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageGenError);
    expect((err as ImageGenError).status).toBe(402);
    expect((err as ImageGenError).providerResponse).toContain("Insufficient credit");
    expect(watch.creditError).toHaveBeenCalledTimes(1);
    expect(watch.creditError).toHaveBeenCalledWith("replicate", err);
    expect(watch.success).not.toHaveBeenCalled();
  });

  test("a 429 credit warning is reported", async () => {
    const watch = mkWatch();
    fetchImpl.mockResolvedValueOnce(new Response("rate limited, low credit", { status: 429 }));
    const err = await create(watch).catch((e: unknown) => e);
    expect((err as ImageGenError).status).toBe(429);
    expect(watch.creditError).toHaveBeenCalledWith("replicate", err);
  });

  test("watch.success is called once after a created prediction", async () => {
    const watch = mkWatch();
    fetchImpl.mockResolvedValueOnce(predictionResponse({ id: "p1", status: "starting" }, 201));
    const r = await create(watch);
    expect(r).toEqual({ id: "p1", status: "starting" });
    expect(watch.success).toHaveBeenCalledTimes(1);
    expect(watch.success).toHaveBeenCalledWith("replicate");
    expect(watch.creditError).not.toHaveBeenCalled();
  });

  test("a throwing watch changes neither result nor error", async () => {
    const boom = () => {
      throw new Error("watch broke");
    };
    const watch = { creditError: vi.fn(boom), success: vi.fn(boom) };
    fetchImpl.mockResolvedValueOnce(predictionResponse({ id: "p1", status: "starting" }, 201));
    expect(await create(watch)).toEqual({ id: "p1", status: "starting" });

    fetchImpl.mockResolvedValueOnce(new Response("no credit", { status: 402 }));
    const err = await create(watch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageGenError);
    expect((err as ImageGenError).status).toBe(402);
    expect(watch.creditError).toHaveBeenCalledTimes(1);
  });
});

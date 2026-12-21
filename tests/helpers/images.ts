export type ScriptedOutput =
  | { contentType: string; bytes: number }
  | { error: Error & { code: number } };

export interface FakeImages {
  binding: ImagesBinding;
  /** One entry per `.input()` call. */
  attempts: {
    stream: ReadableStream<Uint8Array>;
    transform?: unknown;
    output?: unknown;
  }[];
}

/** Error mimicking Cloudflare's ImagesError (numeric `code`). */
export function imagesError(code: number, message = "images error") {
  return Object.assign(new Error(message), { code });
}

/** Fake Images binding returning one scripted output per attempt. */
export function fakeImages(script: ScriptedOutput[]): FakeImages {
  const attempts: FakeImages["attempts"] = [];
  const binding = {
    input(stream: ReadableStream<Uint8Array>) {
      const attempt: FakeImages["attempts"][number] = { stream };
      attempts.push(attempt);
      const step = script[attempts.length - 1];
      const t = {
        transform(o: unknown) {
          attempt.transform = o;
          return t;
        },
        async output(o: unknown) {
          attempt.output = o;
          if (!step) throw new Error("fakeImages: script exhausted");
          if ("error" in step) throw step.error;
          return {
            contentType: () => step.contentType,
            image: () =>
              new Response(new Uint8Array(step.bytes)).body as ReadableStream<Uint8Array>,
          };
        },
      };
      return t;
    },
  } as unknown as ImagesBinding;
  return { binding, attempts };
}

/**
 * Read a request or response body up to `maxBytes`. Returns null when it is
 * larger: at once if Content-Length says so, else as soon as the counted bytes
 * pass the limit. A null body is empty.
 */
export async function readCappedBytes(
  source: Pick<Response, "body" | "headers">,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  if (Number(source.headers.get("Content-Length")) > maxBytes) return null;
  if (source.body === null) return new ArrayBuffer(0);
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Not awaited: on a cloned body this settles only once both branches cancel.
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new ArrayBuffer(total);
  const view = new Uint8Array(out);
  let offset = 0;
  for (const chunk of chunks) {
    view.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** `readCappedBytes`, decoded as `text()` would decode it. */
export async function readCappedText(
  source: Pick<Response, "body" | "headers">,
  maxBytes: number,
): Promise<string | null> {
  const bytes = await readCappedBytes(source, maxBytes);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

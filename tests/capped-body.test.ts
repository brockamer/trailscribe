import { describe, expect, test, vi } from "vitest";
import { readCappedBytes, readCappedText } from "../src/core/capped-body.js";

function streamed(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++]);
      else c.close();
    },
  });
  return new Response(body, { headers });
}

describe("readCappedBytes", () => {
  test("exactly the limit passes, one byte more does not", async () => {
    expect((await readCappedBytes(streamed([new Uint8Array(8)]), 8))?.byteLength).toBe(8);
    expect(await readCappedBytes(streamed([new Uint8Array(8), new Uint8Array(1)]), 8)).toBeNull();
  });

  test("a declared Content-Length over the limit is refused without reading", async () => {
    const res = streamed([new Uint8Array(1)], { "content-length": "9" });
    const getReader = vi.spyOn(res.body!, "getReader");
    expect(await readCappedBytes(res, 8)).toBeNull();
    expect(getReader).not.toHaveBeenCalled();
  });

  test("a lying Content-Length is still bounded", async () => {
    const res = streamed([new Uint8Array(9)], { "content-length": "2" });
    expect(await readCappedBytes(res, 8)).toBeNull();
  });

  test("counts bytes, not characters", async () => {
    expect(await readCappedText(new Response("ééé"), 5)).toBeNull();
  });

  test("decodes like text(): BOM stripped, split characters joined", async () => {
    const bytes = new TextEncoder().encode("\uFEFFa€😀b");
    const chunks = [...bytes].map((b) => new Uint8Array([b]));
    expect(await readCappedText(streamed(chunks), 100)).toBe(await new Response(bytes).text());
  });

  test("a null body is empty", async () => {
    expect(await readCappedText(new Response(null), 8)).toBe("");
  });
});

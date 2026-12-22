import { beforeEach, describe, expect, test, vi } from "vitest";
import { makeApp } from "../src/app.js";
import { findUnknownFields, UNKNOWN_FIELDS_MAX } from "../src/core/unknown-fields.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
import * as unknownFields from "../src/core/unknown-fields.js";
import { makeTestEnv } from "./helpers/env.js";
import ping from "./fixtures/garmin/free-text-ping.json";
import media from "./fixtures/garmin/v4-media-audio.json";
import position from "./fixtures/garmin/breadcrumb-position-report.json";

vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));

const MARK = "ZZMARKZZ";
/** Every value is marked; the numbers are recognisable too. */
const marked = (freeText: string) => ({
  Version: `${MARK}v`,
  extraTop: `${MARK}top`,
  Events: [
    {
      imei: "987654321098765",
      messageCode: 3,
      freeText,
      timeStamp: 1712345678901,
      serverTimestamp: 1712345678902,
      transportMode: `${MARK}mode`,
      addresses: [{ address: `${MARK}@example.com`, newInAddress: `${MARK}addr` }],
      point: { latitude: 12.345678, longitude: -98.765432, newInPoint: 77.654321 },
      status: { lowBattery: 0, newInStatus: true },
      activityType: `${MARK}hike`,
      newObject: { [`inner${MARK}`]: `${MARK}deep`, imei: "987654321098765" },
      newList: [`${MARK}item`],
      newNull: null,
      "987654321098765": 1,
      [`${MARK} with spaces`]: 1,
      id98765: 1,
    },
  ],
});

describe("findUnknownFields", () => {
  test.each([
    ["free text", ping],
    ["V4 media", media],
    ["position report", position],
  ])("a documented event reports nothing: %s", (_name, body) => {
    expect(findUnknownFields(body)).toBeNull();
  });

  test("names each unknown field with its path, kind and message code", () => {
    const out = findUnknownFields(marked("hi"));
    expect(out).toEqual({
      fields: [
        { path: "extraTop", kind: "string", messageCode: null },
        { path: "Events[].activityType", kind: "string", messageCode: 3 },
        { path: "Events[].newObject", kind: "object", messageCode: 3 },
        { path: "Events[].newList", kind: "array", messageCode: 3 },
        { path: "Events[].newNull", kind: "null", messageCode: 3 },
        { path: "Events[].point.newInPoint", kind: "number", messageCode: 3 },
        { path: "Events[].status.newInStatus", kind: "boolean", messageCode: 3 },
        { path: "Events[].addresses[].newInAddress", kind: "string", messageCode: 3 },
      ],
      notShown: 3,
    });
  });

  test("counts, and does not show, a name that is too long, starts wrong or holds a long number", () => {
    const names = ["a".repeat(41), "_x", "1x", "a-b", "é", "", "t12345", "p619_555_0123"];
    const event = Object.fromEntries(names.map((n) => [n, 1]));
    expect(findUnknownFields({ Version: "4.0", Events: [event] })).toEqual({
      fields: [],
      notShown: names.length,
    });
    const ok = { ["a".repeat(40)]: 1, t1234: 1 };
    expect(findUnknownFields({ Version: "4.0", Events: [ok] })?.fields).toHaveLength(2);
  });

  test("shows at most the limit and counts the rest", () => {
    const event = Object.fromEntries(
      Array.from({ length: UNKNOWN_FIELDS_MAX + 4 }, (_, i) => [`new${i}`, i]),
    );
    const out = findUnknownFields({ Version: "4.0", Events: [event] });
    expect(out?.fields).toHaveLength(UNKNOWN_FIELDS_MAX);
    expect(out?.notShown).toBe(4);
  });

  test("the same field on the same message code is reported once", () => {
    const e = (messageCode: number) => ({ messageCode, newName: 1 });
    const out = findUnknownFields({ Version: "4.0", Events: [e(0), e(0), e(12)] });
    expect(out?.fields.map((f) => f.messageCode)).toEqual([0, 12]);
    expect(out?.notShown).toBe(0);
  });

  test.each([["987654321098765"], [987654321098765], [1.5], [-1], [null]])(
    "a message code that is not a code is left out: %s",
    (messageCode) => {
      const out = findUnknownFields({ Version: "4.0", Events: [{ messageCode, newName: 1 }] });
      expect(out?.fields[0].messageCode).toBeNull();
    },
  );

  test.each([[null], [[]], ["x"], [{ Events: "x" }], [{ Events: [null, 3, []] }]])(
    "an odd body reports nothing: %j",
    (body) => {
      expect(findUnknownFields(body)).toBeNull();
    },
  );
});

describe("POST /garmin/ipc — ipc_unknown_fields", () => {
  let lines: string[];

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(sendReply).mockReset().mockResolvedValue({ count: 1 });
    lines = [];
    const keep = (line: unknown) => void lines.push(String(line));
    vi.spyOn(console, "log").mockImplementation(keep);
    vi.spyOn(console, "error").mockImplementation(keep);
  });

  const post = (body: unknown) => {
    const env = makeTestEnv();
    return makeApp().request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: JSON.stringify(body),
      },
      env,
    );
  };
  const unknownLines = () => lines.filter((l) => l.includes('"ipc_unknown_fields'));

  test.each([["hello " + MARK], ["!call 6195550123 " + MARK]])(
    "no value from the message reaches the line: %s",
    async (freeText) => {
      expect((await post(marked(freeText))).status).toBe(200);
      expect(unknownLines()).toHaveLength(1);
      const line = unknownLines()[0];
      const entry = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(entry).sort()).toEqual(["event", "fields", "level", "notShown", "ts"]);
      const { ts: _ts, ...rest } = entry;
      const text = JSON.stringify(rest);
      expect(text).toContain("activityType");
      expect(text).not.toContain(MARK);
      expect(text).not.toMatch(/6195550123|hike|\d{5}|12\.34|98\.76|77\.65/);
    },
  );

  test("a documented message writes no such line", async () => {
    expect((await post(ping)).status).toBe(200);
    expect(unknownLines()).toEqual([]);
  });

  test("an error in this step does not reach the message, the response or the log text", async () => {
    vi.spyOn(unknownFields, "findUnknownFields").mockImplementation(() => {
      throw new Error(MARK);
    });
    expect((await post(ping)).status).toBe(200);
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(unknownLines()).toHaveLength(1);
    expect(unknownLines()[0]).toContain("ipc_unknown_fields_failed");
    expect(unknownLines()[0]).not.toContain(MARK);
  });
});

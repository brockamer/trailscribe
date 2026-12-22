/**
 * Names of webhook fields the code does not know (#399). Garmin can start
 * sending a field without documenting it; this makes it visible without
 * putting anything from the message in the log.
 *
 * What leaves this module is a field path, the kind of value, and the message
 * code. Never a value, a length, a time or the device ID. A name is itself
 * untrusted: one that does not look like a field name is counted, not shown.
 */

/** Documented names, IPC Outbound 2.0.12, schemas V2 to V5. */
const ENVELOPE_FIELDS = new Set(["Version", "Events"]);
const EVENT_FIELDS = new Set([
  "imei",
  "messageCode",
  "freeText",
  "timeStamp",
  "pingbackReceived",
  "pingbackResponded",
  "addresses",
  "point",
  "status",
  "payload",
  "transportMode",
  "mediaBytes",
  "mediaId",
  "mediaType",
  "transcription",
  "serverTimestamp",
]);
const POINT_FIELDS = new Set(["latitude", "longitude", "altitude", "gpsFix", "course", "speed"]);
const STATUS_FIELDS = new Set(["autonomous", "lowBattery", "intervalChange", "resetDetected"]);
const ADDRESS_FIELDS = new Set(["address"]);

/** Most fields named per request; the rest are counted. */
export const UNKNOWN_FIELDS_MAX = 10;
/** Highest message code in the guide is 3099; anything past four digits is not a code. */
const MESSAGE_CODE_MAX = 9999;

type ValueKind = "string" | "number" | "boolean" | "null" | "array" | "object";

export interface UnknownField {
  /** Where the field sits, such as `Events[].status.newName`. */
  path: string;
  kind: ValueKind;
  /** Message code of the event that carried it; null on the wrapper or when it is not a code. */
  messageCode: number | null;
}

export interface UnknownFields {
  fields: UnknownField[];
  /** Unknown fields not named, every occurrence: the name was unsafe to show, or the limit was reached. */
  notShown: number;
}

/** A name that looks like a field name. Four digits at most, separators or not, so no phone number, IMEI or time fits. */
const isSafeName = (name: string): boolean =>
  /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) && name.replace(/\D/g, "").length <= 4;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function kindOf(v: unknown): ValueKind {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  const t = typeof v;
  return t === "string" || t === "number" || t === "boolean" ? t : "object";
}

/**
 * The fields of a parsed webhook body that are not in the documented lists, or
 * null when there are none. A named field is listed once per message
 * code. Nothing inside an unknown field is read.
 */
export function findUnknownFields(body: unknown): UnknownFields | null {
  if (!isRecord(body)) return null;
  const fields: UnknownField[] = [];
  const seen = new Set<string>();
  let notShown = 0;

  const check = (
    value: unknown,
    known: ReadonlySet<string>,
    prefix: string,
    messageCode: number | null,
  ): void => {
    if (!isRecord(value)) return;
    for (const name of Object.keys(value)) {
      if (known.has(name)) continue;
      if (!isSafeName(name)) {
        notShown++;
        continue;
      }
      const field = { path: prefix + name, kind: kindOf(value[name]), messageCode };
      const id = `${field.path}|${field.kind}|${messageCode}`;
      if (seen.has(id)) continue;
      if (fields.length >= UNKNOWN_FIELDS_MAX) {
        notShown++;
        continue;
      }
      seen.add(id);
      fields.push(field);
    }
  };

  check(body, ENVELOPE_FIELDS, "", null);
  for (const event of Array.isArray(body.Events) ? body.Events : []) {
    if (!isRecord(event)) continue;
    const code = event.messageCode;
    const messageCode =
      typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= MESSAGE_CODE_MAX
        ? code
        : null;
    check(event, EVENT_FIELDS, "Events[].", messageCode);
    check(event.point, POINT_FIELDS, "Events[].point.", messageCode);
    check(event.status, STATUS_FIELDS, "Events[].status.", messageCode);
    for (const address of Array.isArray(event.addresses) ? event.addresses : []) {
      check(address, ADDRESS_FIELDS, "Events[].addresses[].", messageCode);
    }
  }
  return fields.length > 0 || notShown > 0 ? { fields, notShown } : null;
}

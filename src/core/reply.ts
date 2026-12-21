import type { Env } from "../env.js";
import { appendCostSuffix } from "../env.js";

/**
 * Characters per page of the paged (320-char, two-page) reply contract, which
 * every command except the four long-reply commands keeps (PRD §2, §8 D16).
 * IPC Inbound's own limit is {@link MESSAGE_MAX_BYTES}.
 */
export const SMS_MAX = 160;

/**
 * IPC Inbound's per-message limit since v3.1.2: 1600 UTF-8 bytes, not
 * characters. A longer message is cut silently at byte 1600 and the API still
 * answers 200 (#285 probes P1 and P3, 2026-12-15). The long-reply path
 * (PRD §8 D16) sends one message up to this size.
 */
export const MESSAGE_MAX_BYTES = 1600;

/**
 * Bytes reserved for the cost suffix when `APPEND_COST_SUFFIX=true`. The
 * longest realistic suffix is ` · ~$999.99`: 11 characters, 12 bytes (`·` is
 * 2). 16 leaves room for a four-digit month.
 */
export const COST_SUFFIX_RESERVE_BYTES = 16;

const encoder = new TextEncoder();

/** UTF-8 byte length of `s`, the unit IPC Inbound counts (#285). */
export function utf8Bytes(s: string): number {
  return encoder.encode(s).length;
}

/**
 * Byte budget a long-reply command may use for its body (PRD §8 D16):
 * {@link MESSAGE_MAX_BYTES}, less the suffix reserve when the cost suffix is
 * on. A body within this budget is sent whole; a longer one goes to email.
 */
export function longReplyBudgetBytes(env: Env): number {
  return MESSAGE_MAX_BYTES - (appendCostSuffix(env) ? COST_SUFFIX_RESERVE_BYTES : 0);
}

/** True when `body` fits on the device as one long reply (PRD §8 D16). */
export function fitsLongReply(body: string, env: Env): boolean {
  return utf8Bytes(body) <= longReplyBudgetBytes(env);
}

/** Page marker: 5 chars, glued to the end of each page (no leading space). */
const MARKER_LEN = 5;

/**
 * Glued to every journal URL (#249). GitHub Pages builds the site 30–143 s
 * after the commit, so a link tapped the moment the reply lands can 404.
 */
export const JOURNAL_LIVE_HINT = " (live in ~1 min)";

export interface BuildReplyArgs {
  body: string;
  /**
   * A just-committed journal post URL. Kept whole in one page with
   * {@link JOURNAL_LIVE_HINT}; only `body` is ever truncated around it.
   */
  journalUrl?: string;
  /**
   * Other links (#261), e.g. the `!where` Maps and MapShare URLs. Atomic like
   * `journalUrl`, and placed after it.
   */
  links?: string[];
  costUsdMtd?: number;
  costEstimated?: boolean;
  /**
   * One message of at most {@link MESSAGE_MAX_BYTES} UTF-8 bytes, no paging
   * (PRD §8 D16). Only `!ai`, `!brief`, `!camp` and `!help` set it.
   */
  long?: boolean;
  env: Env;
}

/**
 * Build a 1- or 2-string reply respecting the 320-char total budget and the
 * 160-char per-SMS hard cap (PRD §3 + plan P1-15).
 *
 * The cost suffix `· $X.XX` is appended to the *last* page when
 * `APPEND_COST_SUFFIX=true` and `costUsdMtd` is provided. On overflow
 * (body + suffix + markers > 320), `body` is truncated; the suffix and
 * markers are preserved (caller's choice to enable cost suffix takes
 * precedence over body completeness).
 *
 * This function adds no map links of its own; location stays in the journal
 * post's YAML frontmatter (see `src/adapters/publish/github-pages.ts`). It
 * places only the links the caller passes — `journalUrl` and `links` — via
 * {@link buildLinkReply}.
 *
 * With `long: true` it returns one message of at most
 * {@link MESSAGE_MAX_BYTES} UTF-8 bytes instead (PRD §8 D16; see
 * {@link buildLongReply}).
 *
 * Throws if any output page exceeds {@link SMS_MAX} (or a long message
 * exceeds {@link MESSAGE_MAX_BYTES}) — that's a caller bug (logic mistake
 * here, not a runtime input error).
 */
export function buildReply({
  body,
  journalUrl,
  links = [],
  costUsdMtd,
  costEstimated = false,
  long = false,
  env,
}: BuildReplyArgs): string[] {
  const tail =
    appendCostSuffix(env) && typeof costUsdMtd === "number"
      ? ` · ${costEstimated ? "~" : ""}$${costUsdMtd.toFixed(2)}`
      : "";

  const allLinks = journalUrl !== undefined ? [journalUrl + JOURNAL_LIVE_HINT, ...links] : links;
  if (long) return [buildLongReply(body, allLinks, tail)];
  if (allLinks.length > 0) return buildLinkReply(body, allLinks, tail);

  // Single-page case: body + tail fits within 160 with no marker overhead.
  if (body.length + tail.length <= SMS_MAX) {
    const single = body + tail;
    assertWithinLimit(single);
    return [single];
  }

  // Two-page case. Page 1 carries body only; page 2 carries body remainder
  // + tail + marker. Markers are 5 chars each.
  const page1Budget = SMS_MAX - MARKER_LEN; // 155
  const page2BodyBudget = SMS_MAX - MARKER_LEN - tail.length;

  const head = body.slice(0, page1Budget);
  let remainder = body.slice(page1Budget);

  // If the remainder + tail still won't fit on page 2, truncate the remainder
  // (preserving tail per spec).
  if (remainder.length > page2BodyBudget) {
    remainder = remainder.slice(0, Math.max(0, page2BodyBudget));
  }

  if (page2BodyBudget < 0) {
    throw new Error(
      `buildReply: cost suffix (${tail.length} chars) leaves no room for body on page 2 ` +
        `(SMS_MAX=${SMS_MAX}, marker=${MARKER_LEN}).`,
    );
  }

  const page1 = head + "(1/2)";

  const page2Body = remainder.length > 0 ? remainder + tail : tail.trimStart();
  const page2 = page2Body + "(2/2)";

  assertWithinLimit(page1);
  assertWithinLimit(page2);
  return [page1, page2];
}

/**
 * Reply that carries links (#249, #261). Each link is atomic: a URL cut across
 * two pages, or with a `(1/2)` marker glued inside it, cannot be tapped. One
 * page when everything fits; otherwise page 1 is the (possibly truncated) body
 * and page 2 is the links and cost suffix. Worst cases for page 2: a 117-char
 * journal URL + 17 hint + 8 suffix + 5 marker = 147; `!where` with an 86-char
 * Maps URL + 1 + 36-char MapShare URL + 8 + 5 = 136.
 *
 * A link that does not fit on page 2 with the ones before it is dropped whole,
 * never split. Only a per-tenant `MAPSHARE_KEY` far longer than `trailscribe`
 * can trigger that; every current caller's first link fits.
 */
function buildLinkReply(body: string, links: string[], tail: string): string[] {
  const single = `${body}\n${links.join(" ")}${tail}`;
  if (single.length <= SMS_MAX) return [single];

  const page1 = body.slice(0, SMS_MAX - MARKER_LEN) + "(1/2)";
  const linkLine = fitLinks(links, SMS_MAX - MARKER_LEN - tail.length);
  const page2 = (linkLine === "" ? tail.trimStart() : linkLine + tail) + "(2/2)";
  assertWithinLimit(page1);
  assertWithinLimit(page2);
  return [page1, page2];
}

/**
 * One message of at most {@link MESSAGE_MAX_BYTES} UTF-8 bytes (PRD §8 D16):
 * `body`, then the links on their own line, then the cost suffix. Links and
 * suffix are kept whole and placed first; only `body` is cut, on a character
 * boundary, and back to the last whitespace when the cut lands inside a word
 * or URL. The commands send an over-budget answer to email before they get
 * here (see {@link fitsLongReply}), so the cut is a backstop.
 */
function buildLongReply(body: string, links: string[], tail: string): string {
  const linkLine = fitLinksBytes(links, MESSAGE_MAX_BYTES - utf8Bytes(tail));
  const after = (linkLine === "" ? "" : `\n${linkLine}`) + tail;
  const bodyBudget = MESSAGE_MAX_BYTES - utf8Bytes(after);
  const cut = cutToBytes(body, bodyBudget);
  const out = cut === "" ? after.replace(/^\n/, "").trimStart() : cut + after;
  if (utf8Bytes(out) > MESSAGE_MAX_BYTES) {
    throw new Error(
      `buildReply produced a ${utf8Bytes(out)}-byte message (limit ${MESSAGE_MAX_BYTES}). Caller bug.`,
    );
  }
  return out;
}

/**
 * `s` cut to at most `budget` UTF-8 bytes on a code-point boundary (never
 * inside a surrogate pair or a UTF-8 sequence). When the cut falls inside a
 * run of non-space text, it backs off to the last whitespace, so a URL or word
 * is dropped whole rather than split. The back-off gives up at most
 * {@link MAX_BACKOFF} UTF-16 units; past that (or with no whitespace) the
 * character cut stands, so one early space cannot empty a long body.
 */
export function cutToBytes(s: string, budget: number): string {
  if (budget <= 0) return "";
  if (utf8Bytes(s) <= budget) return s;
  let used = 0;
  let end = 0; // UTF-16 index after the last code point that fits
  for (const ch of s) {
    const n = utf8Bytes(ch);
    if (used + n > budget) break;
    used += n;
    end += ch.length;
  }
  const head = s.slice(0, end);
  if (/\s/.test(s.charAt(end)) || /\s$/.test(head)) return head.trimEnd();
  const ws = head.search(/\s\S*$/);
  return ws > 0 && head.length - ws <= MAX_BACKOFF ? head.slice(0, ws).trimEnd() : head;
}

/**
 * Longest tail `cutToBytes` drops to avoid splitting a word or URL. A journal
 * URL is at most 117 characters (#249); 300 covers any link we send.
 */
const MAX_BACKOFF = 300;

/** {@link fitLinks} with a UTF-8 byte budget. */
function fitLinksBytes(links: string[], budget: number): string {
  let line = "";
  for (const link of links) {
    const next = line === "" ? link : `${line} ${link}`;
    if (utf8Bytes(next) > budget) break;
    line = next;
  }
  return line;
}

/** Space-joins `links` in order, stopping before the first one that would pass `budget`. */
function fitLinks(links: string[], budget: number): string {
  let line = "";
  for (const link of links) {
    const next = line === "" ? link : `${line} ${link}`;
    if (next.length > budget) break;
    line = next;
  }
  return line;
}

function assertWithinLimit(s: string): void {
  if (s.length > SMS_MAX) {
    throw new Error(`buildReply produced a ${s.length}-char page (limit ${SMS_MAX}). Caller bug.`);
  }
}

import { journalLocationPrecision, type Env, type LocationPrecision } from "../../env.js";
import {
  flewPartWay,
  isStationary,
  outingSeconds,
  type SamplingAssessment,
  type TrackMetrics,
} from "../../core/track-metrics.js";
import { homeHint, withoutPlaces } from "../../core/home-hint.js";
import { exactDuration } from "../../core/plain-words.js";
import { formatHaiku, kmToMi, mToFt } from "../../core/units.js";
import type { TrackPostLink } from "../../core/track-notes.js";
import { log } from "../logging/worker-logs.js";

const RETRY_DELAYS_MS = [1000, 4000, 16000] as const;
const MAX_SLUG_COLLISION_ATTEMPTS = 10;

export interface PublishPostArgs {
  title: string;
  haiku: string;
  body: string;
  lat?: number;
  lon?: number;
  placeName?: string;
  weather?: string;
  /** The words sent with the command. Never published; checked for a hint of home (#404). */
  words?: string;
  env: Env;
  /** Injectable for tests; defaults to setTimeout. */
  delay?: (ms: number) => Promise<void>;
  /** Injectable for tests; defaults to `new Date()`. */
  now?: () => Date;
  /**
   * The position's civil UTC offset from Open-Meteo (#345). When set, the post
   * is dated by the local day; see {@link journalDate}. Unset falls back to UTC.
   */
  utcOffsetSeconds?: number;
}

export interface PublishPostResult {
  url: string;
  path: string;
  sha: string;
  /** Set when the post hints that a place is home, so it has no pin (#404). */
  homeHint?: true;
}

export class PublishError extends Error {
  public readonly status: number;
  constructor(opts: { status: number; message: string }) {
    super(opts.message);
    this.name = "PublishError";
    this.status = opts.status;
  }
}

interface ContentsApiPutResponse {
  content: { sha: string; path: string; html_url: string };
  commit: { sha: string };
}

interface ContentsApiErrorBody {
  message?: string;
}

interface ResolvedPublishPath {
  yyyy: string;
  mm: string;
  dd: string;
  slug: string;
  path: string;
  url: string;
}

/** The largest UTC offset in use (UTC+14, Kiribati), in seconds. */
const MAX_UTC_OFFSET_S = 14 * 3600;

/**
 * The date a journal post carries (#345). Jekyll takes a post's URL day and
 * shown date from front-matter `date:`, converted to the site timezone; the
 * journal sets none, so GitHub Pages builds in UTC, and a date written with an
 * offset (`-07:00`) still lands on the UTC day. So with a known offset the
 * front matter holds the LOCAL wall-clock time with no zone, which Jekyll reads
 * as UTC and so files under the local day; `date_utc` keeps the instant. The
 * path, the URL and `date:` all come from the same shifted time, so the link
 * in the reply is the page Jekyll builds. Accepted cost: feed and sitemap
 * times are off by the offset. Without an offset nothing changes: UTC, as
 * before. The same goes for an offset no place on earth has.
 */
export function journalDate(
  instant: Date,
  utcOffsetSeconds?: number,
): { pathDate: Date; date: string; dateUtc?: string } {
  if (utcOffsetSeconds === undefined || !(Math.abs(utcOffsetSeconds) <= MAX_UTC_OFFSET_S)) {
    return { pathDate: instant, date: instant.toISOString() };
  }
  const local = new Date(instant.getTime() + utcOffsetSeconds * 1000);
  const date =
    `${local.getUTCFullYear()}-${pad2(local.getUTCMonth() + 1)}-${pad2(local.getUTCDate())} ` +
    `${pad2(local.getUTCHours())}:${pad2(local.getUTCMinutes())}:${pad2(local.getUTCSeconds())}`;
  return { pathDate: local, date, dateUtc: instant.toISOString() };
}

/**
 * Derive the dated path + slug + public URL for a post. Shared across all
 * three publish callers (publishPost, publishTrackPost, publishPostWithImage)
 * — they differ in render shape and commit mechanism, but the slug-and-path
 * derivation is identical.
 *
 * The caller resolves `now` (request time for !post / postimg; closedAt for
 * track) before calling. Keeps this helper pure.
 */
async function resolvePublishPath(args: {
  env: Env;
  title: string;
  /** The UTC fields of this Date name the day: pass `journalDate().pathDate`. */
  now: Date;
}): Promise<ResolvedPublishPath> {
  const yyyy = String(args.now.getUTCFullYear());
  const mm = pad2(args.now.getUTCMonth() + 1);
  const dd = pad2(args.now.getUTCDate());

  const baseSlug = slugify(args.title, args.now);
  const { path, slug } = await findFreePath(args.env, args.env.JOURNAL_POST_PATH_TEMPLATE, {
    yyyy,
    mm,
    dd,
    baseSlug,
  });

  const url = renderUrl(args.env.JOURNAL_URL_TEMPLATE, { yyyy, mm, dd, slug });
  return { yyyy, mm, dd, slug, path, url };
}

/**
 * Contents-API PUT publish path shared by `publishPost` and `publishTrackPost`.
 * Resolves the path, calls `renderFn` to produce the markdown (variant-specific
 * frontmatter), commits via Contents API PUT (with retry on 5xx).
 *
 * `publishPostWithImage` uses a different commit mechanism (atomic GraphQL
 * `createCommitOnBranch`) and shares only `resolvePublishPath`.
 *
 * Auth: fine-grained PAT in `GITHUB_JOURNAL_TOKEN` scoped to exactly the
 * journal repo (`contents:write`). 4xx surfaces immediately (auth/perm bug —
 * retrying won't help). 5xx retries 1 s / 4 s / 16 s.
 */
async function publishMarkdown(args: {
  env: Env;
  title: string;
  now: Date;
  delay: (ms: number) => Promise<void>;
  renderFn: (resolved: ResolvedPublishPath) => string;
}): Promise<PublishPostResult> {
  const resolved = await resolvePublishPath({ env: args.env, title: args.title, now: args.now });
  const markdown = args.renderFn(resolved);
  const putResp = await putContents(args.env, resolved.path, markdown, args.title, args.delay);
  return { url: resolved.url, path: resolved.path, sha: putResp.commit.sha };
}

/**
 * Commit one markdown file per `!post` to the dedicated journal repo via the
 * GitHub Contents API. Public URL is derived from `JOURNAL_URL_TEMPLATE`
 * (P1-04) so reply links survive a Jekyll/Hugo theme swap.
 *
 * Slug is derived from the narrative title (lowercase ASCII alphanumerics
 * plus hyphens, ≤ 50 chars). On the rare same-minute collision we GET the
 * candidate path; on 200 we increment a `-2`, `-3`, … suffix until 404.
 *
 * Frontmatter shape (Jekyll/Hugo compatible). `location:` and `weather:`
 * keys are omitted when their inputs are absent — no `(0, 0)` placeholders.
 */
export async function publishPost(args: PublishPostArgs): Promise<PublishPostResult> {
  const { title, haiku, body, lat, lon, placeName, weather, env } = args;
  const hidePin = hintsAtHome("post", [title, haiku, body], [args.words], [placeName]);
  const now = (args.now ?? (() => new Date()))();
  const delay = args.delay ?? defaultDelay;
  const dated = journalDate(now, args.utcOffsetSeconds);

  const result = await publishMarkdown({
    env,
    title,
    now: dated.pathDate,
    delay,
    renderFn: () =>
      renderMarkdown({
        title,
        haiku,
        body,
        date: dated.date,
        dateUtc: dated.dateUtc,
        lat,
        lon,
        placeName,
        weather,
        precision: hidePin ? "omit" : journalLocationPrecision(env),
      }),
  });
  return hidePin ? { ...result, homeHint: true } : result;
}

/**
 * Public for tests — slug derivation. Returns at most 50 lowercase
 * alphanumeric/hyphen chars; fallback `untitled-HHMMSS` when title strips
 * empty.
 */
export function slugify(title: string, fallbackNow: Date): string {
  const stripped = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  let slug = stripped;
  if (slug.length > 50) {
    slug = slug.slice(0, 50).replace(/-+$/, "");
  }
  if (slug.length === 0) {
    slug = `untitled-${pad2(fallbackNow.getUTCHours())}${pad2(fallbackNow.getUTCMinutes())}${pad2(fallbackNow.getUTCSeconds())}`;
  }
  return slug;
}

async function findFreePath(
  env: Env,
  template: string,
  parts: { yyyy: string; mm: string; dd: string; baseSlug: string },
): Promise<{ path: string; slug: string }> {
  for (let i = 0; i < MAX_SLUG_COLLISION_ATTEMPTS; i += 1) {
    const slug = i === 0 ? parts.baseSlug : `${parts.baseSlug}-${i + 1}`;
    const path = template
      .replaceAll("{yyyy}", parts.yyyy)
      .replaceAll("{mm}", parts.mm)
      .replaceAll("{dd}", parts.dd)
      .replaceAll("{slug}", slug);

    const exists = await contentsExists(env, path);
    if (!exists) return { path, slug };
  }
  throw new PublishError({
    status: 0,
    message: `slug collision: tried ${MAX_SLUG_COLLISION_ATTEMPTS} variants of "${parts.baseSlug}"`,
  });
}

async function contentsExists(env: Env, path: string): Promise<boolean> {
  const url = `https://api.github.com/repos/${env.GITHUB_JOURNAL_REPO}/contents/${encodePath(path)}?ref=${env.GITHUB_JOURNAL_BRANCH}`;
  const res = await fetch(url, { method: "GET", headers: githubHeaders(env) });
  if (res.status === 200) return true;
  if (res.status === 404) return false;
  // Auth or other error — surface so caller sees real problem rather than
  // looping into a slug-collision dance.
  const message = await readErrorMessage(res);
  throw new PublishError({ status: res.status, message: `GET contents: ${message}` });
}

async function putContents(
  env: Env,
  path: string,
  markdown: string,
  title: string,
  delay: (ms: number) => Promise<void>,
): Promise<ContentsApiPutResponse> {
  const url = `https://api.github.com/repos/${env.GITHUB_JOURNAL_REPO}/contents/${encodePath(path)}`;
  const init: RequestInit = {
    method: "PUT",
    headers: githubHeaders(env),
    body: JSON.stringify({
      message: `trailscribe: ${title}`,
      content: base64Utf8(markdown),
      branch: env.GITHUB_JOURNAL_BRANCH,
    }),
  };

  let lastErr: PublishError | undefined;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await delay(RETRY_DELAYS_MS[attempt - 1]);

    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (e) {
      lastErr = new PublishError({
        status: 0,
        message: `network error: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }

    if (res.ok) {
      return (await res.json()) as ContentsApiPutResponse;
    }

    const message = await readErrorMessage(res);
    const err = new PublishError({ status: res.status, message: `PUT contents: ${message}` });

    if (res.status >= 400 && res.status < 500) throw err;
    lastErr = err;
  }

  throw (
    lastErr ?? new PublishError({ status: 0, message: "publish failed without a captured error" })
  );
}

function githubHeaders(env: Env): Record<string, string> {
  return {
    Authorization: `Bearer ${env.GITHUB_JOURNAL_TOKEN}`,
    "User-Agent": "trailscribe",
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

interface RenderArgs {
  title: string;
  haiku: string;
  body: string;
  date: string;
  /** Set only when `date` is local wall-clock time (#345). */
  dateUtc?: string;
  lat?: number;
  lon?: number;
  placeName?: string;
  weather?: string;
  precision: LocationPrecision;
}

/**
 * True when a post hints that a place is home: in its published `text`, or in
 * the `words` the operator sent, which the writer retells but may soften. The
 * post then publishes without coordinates, because the two together would mark
 * a dwelling (#404, PRD §8 D11). A fault here also hides them, and never costs
 * the post. The log line carries no wording.
 */
function hintsAtHome(
  kind: string,
  text: readonly string[],
  words: readonly (string | undefined)[],
  places: readonly (string | undefined)[],
): boolean {
  let from: "text" | "words" | "error" | undefined;
  try {
    const found = (list: readonly (string | undefined)[]): boolean =>
      homeHint(...list.map((t) => withoutPlaces(t ?? "", places))) !== undefined;
    from = found(text) ? "text" : found(words) ? "words" : undefined;
  } catch {
    from = "error";
  }
  if (from !== undefined) log({ event: "journal_home_hint", level: "warn", kind, from });
  return from !== undefined;
}

/**
 * The `location:` frontmatter line at the published precision (#223), or
 * undefined when there is nothing to publish. `omit` keeps only the coarse
 * place name; the journal's post-meta template renders that cleanly.
 */
function renderLocation(a: {
  lat?: number;
  lon?: number;
  place?: string;
  precision: LocationPrecision;
}): string | undefined {
  if (a.lat === undefined || a.lon === undefined) return undefined;
  const place = a.place ? `place: ${quoteYaml(a.place)}` : undefined;
  if (a.precision === "omit") return place ? `location: { ${place} }` : undefined;
  const coords = `lat: ${a.lat.toFixed(a.precision)}, lon: ${a.lon.toFixed(a.precision)}`;
  return `location: { ${place ? `${coords}, ${place}` : coords} }`;
}

function renderMarkdown(a: RenderArgs): string {
  const lines: string[] = ["---"];
  lines.push(`title: ${quoteYaml(escapeJournalText(a.title))}`);
  lines.push(`date: ${a.date}`);
  if (a.dateUtc !== undefined) lines.push(`date_utc: ${a.dateUtc}`);
  const location = renderLocation({ ...a, place: a.placeName });
  if (location) lines.push(location);
  if (a.weather !== undefined) {
    lines.push(`weather: ${quoteYaml(a.weather)}`);
  }
  lines.push("tags: [trailscribe]");
  lines.push("---");
  lines.push(formatHaiku(escapeJournalText(a.haiku)));
  lines.push("");
  lines.push(escapeJournalText(a.body));
  return lines.join("\n");
}

function renderUrl(
  template: string,
  parts: { yyyy: string; mm: string; dd: string; slug: string },
): string {
  return template
    .replaceAll("{yyyy}", parts.yyyy)
    .replaceAll("{mm}", parts.mm)
    .replaceAll("{dd}", parts.dd)
    .replaceAll("{slug}", parts.slug);
}

/** The characters `escapeJournalText` replaces, with their HTML entities. */
const JOURNAL_ENTITIES: Readonly<Record<string, string>> = {
  "{": "&#123;",
  "<": "&lt;",
  "[": "&#91;",
  "]": "&#93;",
  "\\": "&#92;",
};

/**
 * Make generated text inert in a journal post (#322). The journal is built by
 * the legacy GitHub Pages builder (Jekyll 3.10, Liquid 4.0.4, kramdown 2.4.0
 * with GFM input). Jekyll runs Liquid over every post body before Markdown,
 * and the theme renders `page.title | markdownify`, so generated text must not
 * carry:
 * - Liquid: `{{ … }}` or `{% … %}` would be evaluated, and an unknown tag fails
 *   the whole Pages build;
 * - HTML: any `<tag>` would render as markup;
 * - kramdown attribute lists: `{: onmouseover="…"}` after a block, or
 *   `*x*{: onclick="…"}` after a span, adds an HTML attribute;
 * - links: `[x](javascript:…)` or a `[r]: javascript:…` definition renders a
 *   live link.
 *
 * Each `{`, `<`, `[`, `]` and `\` becomes an HTML entity: Liquid and kramdown
 * see no syntax, and the browser shows the original character. `>`, `&`, `*`,
 * `_` and line breaks are left alone, so emphasis, blockquotes and the haiku's
 * line breaks still work. Escaping each value, rather than wrapping the body in
 * `{% raw %}`, cannot be undone by text that itself contains `{% endraw %}`.
 * Known limit: inside a Markdown code span an entity shows as written.
 */
export function escapeJournalText(s: string): string {
  return s.replace(/[{<[\]\\]/g, (c) => JOURNAL_ENTITIES[c]);
}

/** Collapse every line break to one space: these front-matter values are single lines. */
function oneLine(s: string): string {
  return s.replace(/[\r\n\u0085\u2028\u2029]+/g, " ");
}

/**
 * Characters YAML forbids in a double-quoted scalar (#322). Psych rejects them,
 * and Jekyll 3.10 then drops the whole front matter (title, date, location)
 * without failing the build, so the post's URL moves on the next rebuild.
 */
const YAML_FORBIDDEN =
  // eslint-disable-next-line no-control-regex -- these control characters are what the regex removes
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/g;

/** The YAML double-quoted form of `s`, without forbidden characters. The caller handles line breaks. */
function yamlQuoted(s: string): string {
  const clean = s.replace(YAML_FORBIDDEN, "");
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Quote a single-line front-matter value (#322). Line breaks collapse to a
 * space, so no value can hold a `---` line that ends the front matter early
 * and turns the rest into a Liquid-rendered body. `<` becomes `&lt;`: the
 * journal's `post-meta.html` prints `page.location.place` and `page.weather`
 * unescaped, and the place name comes from OpenStreetMap.
 */
function quoteYaml(s: string): string {
  return yamlQuoted(oneLine(s).replace(/</g, "&lt;"));
}

/** `quoteYaml` for text with line breaks: a raw newline would fold to a space, so escape it. */
function quoteYamlMultiline(s: string): string {
  const normalized = s.replace(/\r\n?/g, "\n").replace(/[\u0085\u2028\u2029]/g, " ");
  return yamlQuoted(normalized.replace(/</g, "&lt;")).replace(/\n/g, "\\n");
}

/** Encode each path segment, leaving slashes intact. */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/** UTF-8 → base64 (Workers' btoa only accepts Latin-1; need explicit byte path). */
function base64Utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** ArrayBuffer → base64 (binary path; same Latin-1 trick as base64Utf8). */
function base64Bytes(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export interface PublishPostWithImageArgs extends PublishPostArgs {
  image: {
    bytes: ArrayBuffer;
    mimeType: string;
    /** Path template applied with the same slug as the post. */
    pathTemplate: string;
  };
}

export interface PublishPostWithImageResult extends PublishPostResult {
  imagePath: string;
  commitOid: string;
}

interface GraphqlCommitData {
  data?: {
    createCommitOnBranch?: {
      commit?: { oid: string; url: string };
    };
  };
  errors?: Array<{ message: string }>;
}

interface GraphqlBranchOidData {
  data?: {
    repository?: {
      ref?: { target?: { oid: string } };
    };
  };
  errors?: Array<{ message: string }>;
}

/**
 * Atomic markdown + image commit via GitHub's GraphQL `createCommitOnBranch`
 * mutation (P2-18). The two `additions` land in a single commit, so an
 * interrupted run cannot leave a markdown post pointing at a missing image.
 *
 * Public URL derivation, slug collision handling, and frontmatter shape are
 * inherited from `publishPost` — this function calls into the same helpers
 * and adds the image frontmatter (`image:`, `header.og_image`, and an explicit
 * `excerpt:`) plus a leading `![title](/path)` markdown line so the rendered
 * Pages site shows the image at the top (#250).
 */
export async function publishPostWithImage(
  args: PublishPostWithImageArgs,
): Promise<PublishPostWithImageResult> {
  const { title, haiku, body, lat, lon, placeName, weather, env, image } = args;
  const hidePin = hintsAtHome("postimg", [title, haiku, body], [args.words], [placeName]);
  const now = (args.now ?? (() => new Date()))();
  const dated = journalDate(now, args.utcOffsetSeconds);

  const resolved = await resolvePublishPath({ env, title, now: dated.pathDate });

  const ext = extensionForMime(image.mimeType);
  const imagePath = image.pathTemplate
    .replaceAll("{yyyy}", resolved.yyyy)
    .replaceAll("{mm}", resolved.mm)
    .replaceAll("{dd}", resolved.dd)
    .replaceAll("{slug}", resolved.slug)
    .replaceAll("{ext}", ext);

  const markdown = renderMarkdownWithImage({
    title,
    haiku,
    body,
    date: dated.date,
    dateUtc: dated.dateUtc,
    lat,
    lon,
    placeName,
    weather,
    precision: hidePin ? "omit" : journalLocationPrecision(env),
    imagePath,
    baseurl: env.JOURNAL_BASEURL,
  });

  const [owner, repo] = splitRepo(env.GITHUB_JOURNAL_REPO);
  const branch = env.GITHUB_JOURNAL_BRANCH;

  const expectedHeadOid = await fetchBranchOid(env, owner, repo, branch);

  const mutationVars = {
    input: {
      branch: { repositoryNameWithOwner: env.GITHUB_JOURNAL_REPO, branchName: branch },
      message: { headline: `trailscribe: ${title}` },
      expectedHeadOid,
      fileChanges: {
        additions: [
          { path: resolved.path, contents: base64Utf8(markdown) },
          { path: imagePath, contents: base64Bytes(image.bytes) },
        ],
      },
    },
  };

  const mutation = `mutation ($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid url }
  }
}`;

  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: githubHeaders(env),
    body: JSON.stringify({ query: mutation, variables: mutationVars }),
  });

  if (!res.ok) {
    const message = await readErrorMessage(res);
    throw new PublishError({
      status: res.status,
      message: `GraphQL createCommitOnBranch HTTP ${res.status}: ${message}`,
    });
  }

  const json = (await res.json()) as GraphqlCommitData;
  if (json.errors && json.errors.length > 0) {
    throw new PublishError({
      status: 0,
      message: `GraphQL createCommitOnBranch errors: ${json.errors.map((e) => e.message).join("; ")}`,
    });
  }
  const commit = json.data?.createCommitOnBranch?.commit;
  if (!commit) {
    throw new PublishError({
      status: 0,
      message: "GraphQL createCommitOnBranch returned no commit",
    });
  }

  return {
    url: resolved.url,
    path: resolved.path,
    sha: commit.oid,
    imagePath,
    commitOid: commit.oid,
    ...(hidePin ? { homeHint: true as const } : {}),
  };
}

async function fetchBranchOid(
  env: Env,
  owner: string,
  repo: string,
  branch: string,
): Promise<string> {
  const query = `query ($owner: String!, $repo: String!, $branch: String!) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: $branch) {
      target { ... on Commit { oid } }
    }
  }
}`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: githubHeaders(env),
    body: JSON.stringify({
      query,
      variables: { owner, repo, branch: `refs/heads/${branch}` },
    }),
  });
  if (!res.ok) {
    const message = await readErrorMessage(res);
    throw new PublishError({
      status: res.status,
      message: `GraphQL branch oid HTTP ${res.status}: ${message}`,
    });
  }
  const json = (await res.json()) as GraphqlBranchOidData;
  const oid = json.data?.repository?.ref?.target?.oid;
  if (!oid) {
    throw new PublishError({
      status: 0,
      message: `GraphQL branch oid: branch '${branch}' not found on ${owner}/${repo}`,
    });
  }
  return oid;
}

function splitRepo(nameWithOwner: string): [string, string] {
  const [owner, repo] = nameWithOwner.split("/");
  if (!owner || !repo) {
    throw new PublishError({
      status: 0,
      message: `GITHUB_JOURNAL_REPO must be 'owner/repo', got '${nameWithOwner}'`,
    });
  }
  return [owner, repo];
}

function stripTrailingSlash(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

function extensionForMime(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  return "img";
}

interface RenderArgsWithImage extends RenderArgs {
  imagePath: string;
  baseurl: string;
}

function renderMarkdownWithImage(a: RenderArgsWithImage): string {
  const imagePath = a.imagePath.replace(/^\/+/, "");
  // The body is raw markdown, so its URL must carry the site base path. The
  // frontmatter values below must not: jekyll-feed and minimal-mistakes both
  // run them through `absolute_url`, which adds `baseurl` itself (#250).
  const bodyUrl = `${stripTrailingSlash(a.baseurl)}/${imagePath}`;
  const sitePath = `/${imagePath}`;
  const lines: string[] = ["---"];
  lines.push(`title: ${quoteYaml(escapeJournalText(a.title))}`);
  lines.push(`date: ${a.date}`);
  if (a.dateUtc !== undefined) lines.push(`date_utc: ${a.dateUtc}`);
  lines.push(`image: ${sitePath}`);
  // `header.og_image` feeds `og:image`. Not `header.image`: that renders a hero.
  lines.push("header:");
  lines.push(`  og_image: ${sitePath}`);
  // Without this the excerpt is the image line, which strips to nothing (#250).
  lines.push(`excerpt: ${quoteYamlMultiline(a.haiku)}`);
  const location = renderLocation({ ...a, place: a.placeName });
  if (location) lines.push(location);
  if (a.weather !== undefined) {
    lines.push(`weather: ${quoteYaml(a.weather)}`);
  }
  lines.push("tags: [trailscribe]");
  lines.push("---");
  lines.push(`![${escapeJournalText(oneLine(a.title))}](${bodyUrl})`);
  lines.push("");
  lines.push(formatHaiku(escapeJournalText(a.haiku)));
  lines.push("");
  lines.push(escapeJournalText(a.body));
  return lines.join("\n");
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as ContentsApiErrorBody;
    return body.message ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export interface PublishTrackPostArgs {
  title: string;
  haiku: string;
  body: string;
  metrics: TrackMetrics;
  /** When `undersampled`, frontmatter flags the distance as a lower bound (#230). */
  sampling?: SamplingAssessment;
  /** Part of the outing was flown, so its climb is not shown. */
  flown?: boolean;
  /** Strays were not removed: the location, the links and the distance are left out. */
  unchecked?: boolean;
  endLat: number;
  endLon: number;
  startPlace?: string;
  endPlace?: string;
  weather?: string;
  env: Env;
  /** Injectable for tests; defaults to setTimeout. */
  delay?: (ms: number) => Promise<void>;
  /** Injectable for tests; defaults to `new Date(metrics.closedAt)`. */
  now?: () => Date;
  /** The notes sent during the outing. Never published; checked for a hint of home (#404). */
  words?: readonly string[];
  /** Civil UTC offset at the session (#345); see {@link journalDate}. Unset dates by UTC. */
  utcOffsetSeconds?: number;
  /** Posts to link under "## Posts from this outing". Ignored for a stationary session (D11). */
  posts?: readonly TrackPostLink[];
}

/**
 * Track-flavored publish. Same Contents API PUT path as publishPost, but the
 * frontmatter is the track shape (type: track + nested track block) and the
 * dated path uses the session's closedAt timestamp.
 */
export async function publishTrackPost(args: PublishTrackPostArgs): Promise<PublishPostResult> {
  const {
    title,
    haiku,
    body,
    metrics,
    sampling,
    flown,
    unchecked,
    endLat,
    endLon,
    startPlace,
    endPlace,
    weather,
    env,
  } = args;
  // A linked post's title is on this page too, and its own page is one click away.
  const posts = args.posts ?? [];
  const homely =
    hintsAtHome(
      "track",
      [title, haiku, body, ...posts.map((p) => p.title)],
      [...(args.words ?? []), ...posts.map((p) => p.caption)],
      [startPlace, endPlace],
    ) || posts.some((p) => p.homeHint === true);
  const hidePin = homely || unchecked || isStationary(metrics);
  const now = (args.now ?? (() => new Date(metrics.closedAt)))();
  const delay = args.delay ?? defaultDelay;
  const dated = journalDate(now, args.utcOffsetSeconds);

  return publishMarkdown({
    env,
    title,
    now: dated.pathDate,
    delay,
    renderFn: () =>
      renderTrackMarkdown({
        title,
        dated: journalDate(new Date(metrics.closedAt), args.utcOffsetSeconds),
        haiku,
        body,
        metrics,
        sampling,
        flown,
        unchecked,
        endLat,
        endLon,
        startPlace,
        endPlace,
        weather,
        // A stationary session's end fix is a dwelling or a campsite, and it
        // publishes unattended from the field. No setting re-enables it.
        precision: hidePin ? "omit" : journalLocationPrecision(env),
        // PRD §8 D11: a linked post page carries its own coordinates, so a
        // stationary session never links any, whatever the precision setting.
        posts: hidePin ? [] : posts,
      }),
  });
}

function renderTrackMarkdown(a: {
  title: string;
  dated: { date: string; dateUtc?: string };
  haiku: string;
  body: string;
  metrics: TrackMetrics;
  sampling?: SamplingAssessment;
  /** Part of the outing was flown, so its climb is not shown. */
  flown?: boolean;
  /** Strays were not removed: the location, the links and the distance are left out. */
  unchecked?: boolean;
  endLat: number;
  endLon: number;
  startPlace?: string;
  endPlace?: string;
  weather?: string;
  precision: LocationPrecision;
  posts: readonly TrackPostLink[];
}): string {
  const m = a.metrics;
  const lines: string[] = ["---"];
  lines.push(`title: ${quoteYaml(escapeJournalText(a.title))}`);
  lines.push(`date: ${a.dated.date}`);
  if (a.dated.dateUtc !== undefined) lines.push(`date_utc: ${a.dated.dateUtc}`);
  lines.push(`type: track`);
  lines.push(`track:`);
  lines.push(`  started_at: ${new Date(m.startedAt).toISOString()}`);
  lines.push(`  duration_seconds: ${m.durationSeconds}`);
  // Parked gaps left out (#344); duration_seconds stays the wall-clock span.
  lines.push(`  moving_seconds: ${m.movingSeconds}`);
  if (!a.unchecked) lines.push(`  distance_mi: ${kmToMi(m.distanceKm).toFixed(2)}`);
  if (a.sampling?.undersampled && !a.unchecked) {
    // distance_mi is the polyline length only; the device's speeds say more ground was covered.
    lines.push(`  distance_is_lower_bound: true`);
    lines.push(`  estimated_distance_mi: ${kmToMi(a.sampling.estimatedDistanceKm).toFixed(2)}`);
  }
  lines.push(`  elevation_gain_ft: ${Math.round(mToFt(m.elevation.gainM))}`);
  lines.push(`  activity_hint: ${m.activityHint}`);
  lines.push(`  route_shape: ${m.routeShape}`);
  if (a.startPlace !== undefined && a.startPlace !== "") {
    lines.push(`  start_place: ${quoteYaml(a.startPlace)}`);
  }
  if (a.endPlace !== undefined && a.endPlace !== "") {
    lines.push(`  end_place: ${quoteYaml(a.endPlace)}`);
  }
  lines.push(`  pings: ${m.pingCount}`);
  lines.push(`  close_reason: stop`);
  const location = renderLocation({
    lat: a.endLat,
    lon: a.endLon,
    place: a.endPlace,
    precision: a.precision,
  });
  if (location) lines.push(location);
  if (a.weather !== undefined) lines.push(`weather: ${quoteYaml(a.weather)}`);
  lines.push(`tags: [trailscribe, track]`);
  lines.push("---");
  lines.push(formatHaiku(escapeJournalText(a.haiku)));
  lines.push("");
  lines.push(escapeJournalText(a.body));
  lines.push(
    "",
    a.unchecked
      ? `<small>${exactDuration(outingSeconds(m))}</small>`
      : figuresLine(m, a.sampling, a.flown),
  );
  if (a.posts.length > 0) {
    lines.push("", "## Posts from this outing", "");
    // URLs are not escaped: they come from renderUrl's slug and cannot contain `)`.
    // escapeJournalText also turns `[`, `]` and `\` into entities, so a title
    // cannot break out of the link text.
    for (const p of a.posts) {
      lines.push(`- [${escapeJournalText(oneLine(p.title))}](${p.url})`);
    }
  }
  return lines.join("\n");
}

/**
 * The exact figures under a track post (#393), so the prose can stay round.
 * Built only from numbers, so it is not escaped. A stationary session gets the
 * time alone.
 */
function figuresLine(m: TrackMetrics, sampling?: SamplingAssessment, flown = false): string {
  const parts = [exactDuration(outingSeconds(m))];
  if (!isStationary(m) && m.routeShape !== "stationary") {
    // Too rough for the story is too rough for this line.
    if (!sampling?.undersampled) parts.unshift(`${thousands(kmToMi(m.distanceKm).toFixed(1))} mi`);
    // No climb figure where it would mislead: an aircraft's altitude is not
    // climbing, and a gap in the track hides the climbs inside it.
    if (!flown && !flewPartWay(m) && !sampling?.undersampled) {
      const ft = Math.round(mToFt(m.elevation.gainM));
      if (ft >= 50) parts.push(`${thousands(ft)} ft up`);
    }
  }
  return `<small>${parts.join(" · ")}</small>`;
}

/** `34814` -> `34,814`; leaves a decimal part alone. */
function thousands(n: number | string): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ",");
}

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

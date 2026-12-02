import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  escapeJournalText,
  publishPost,
  publishPostWithImage,
  publishTrackPost,
} from "../src/adapters/publish/github-pages.js";
import type { Env } from "../src/env.js";
import { makeTestEnv } from "./helpers/env.js";

// #322: generated text must reach the journal as literal text. The journal is
// built by the legacy GitHub Pages builder (Jekyll 3.10, Liquid 4), which runs
// Liquid over every post body, and the theme renders `page.title` through
// `markdownify`, so raw HTML in a title renders as markup.

const NOW = new Date("2026-04-25T17:30:00Z");
const originalFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof vi.fn>;
let env: Env;

// Liquid output, a Liquid tag, and an HTML tag, as the narrative model could write them.
const HOSTILE_BODY = "Camp at {{ page.title }} by the lake. {% include x %} Then <b>bold</b> sky.";
const HOSTILE_HAIKU = "Cold {{ site.title }}\n{%- if a -%} stars\n<i>wind</i> fades";
const HOSTILE_TITLE = "Ridge {% raw %} <b>Night</b> {{ x }}";

const ESC_OUT = '{{ "{{" }}';
const ESC_TAG = '{{ "{%" }}';

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function decodeUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Split a post into its front-matter text and its body text. */
function split(md: string): { front: string; body: string } {
  const [, front, ...rest] = md.split(/^---$/m);
  return { front, body: rest.join("---") };
}

/** The body must hold no Liquid opener and no HTML tag left from the generated text. */
function expectInert(body: string): void {
  const withoutEscapes = body.split(ESC_OUT).join("").split(ESC_TAG).join("");
  expect(withoutEscapes).not.toMatch(/\{\{|\{%/);
  expect(body).not.toMatch(/<[a-z/]/i);
}

function mockContentsPut(): void {
  fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(
    jsonResponse({
      content: { sha: "blob-sha", path: "p", html_url: "x" },
      commit: { sha: "csh" },
    }),
  );
}

function contentsMarkdown(): string {
  const putBody = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string) as {
    content: string;
  };
  return decodeUtf8(putBody.content);
}

/** Publish through each of the three renderers and return the committed markdown. */
async function renderAllThree(
  e: Env,
  text: { title: string; haiku: string; body: string; linkTitle: string },
): Promise<{ post: string; image: string; track: string }> {
  mockContentsPut();
  await publishPost({ ...text, lat: 37.1, lon: -118.5, env: e, now: () => NOW });
  const post = contentsMarkdown();
  fetchSpy.mockReset();

  fetchSpy
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      jsonResponse({ data: { repository: { ref: { target: { oid: "h" } } } } }),
    )
    .mockResolvedValueOnce(
      jsonResponse({ data: { createCommitOnBranch: { commit: { oid: "c1", url: "u" } } } }),
    );
  await publishPostWithImage({
    ...text,
    lat: 37.1,
    lon: -118.5,
    env: e,
    now: () => NOW,
    image: {
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mimeType: "image/png",
      pathTemplate: "assets/images/{yyyy}-{mm}-{dd}-{slug}.{ext}",
    },
  });
  const vars = JSON.parse((fetchSpy.mock.calls[2][1] as RequestInit).body as string) as {
    variables: { input: { fileChanges: { additions: Array<{ contents: string }> } } };
  };
  const image = decodeUtf8(vars.variables.input.fileChanges.additions[0].contents);
  fetchSpy.mockReset();

  mockContentsPut();
  await publishTrackPost({
    ...text,
    metrics: {
      pingCount: 14,
      startedAt: Date.parse("2026-05-02T15:51:30Z"),
      closedAt: Date.parse("2026-05-02T16:24:30Z"),
      durationSeconds: 1980,
      distanceKm: 2.5,
      pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
      elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
      routeShape: "out-and-back",
      activityHint: "mixed",
    },
    endLat: 34.0269,
    endLon: -118.7603,
    env: e,
    posts: [{ title: text.linkTitle, url: "https://example.test/2026/05/02/p.html" }],
  });
  const track = contentsMarkdown();
  fetchSpy.mockReset();
  return { post, image, track };
}

beforeEach(() => {
  env = makeTestEnv({
    GITHUB_JOURNAL_REPO: "brockamer/trailscribe-journal",
    GITHUB_JOURNAL_BRANCH: "main",
    GITHUB_JOURNAL_TOKEN: "ghp_test_token_xyz123",
    JOURNAL_POST_PATH_TEMPLATE: "_posts/{yyyy}-{mm}-{dd}-{slug}.md",
    JOURNAL_URL_TEMPLATE:
      "https://brockamer.github.io/trailscribe-journal/{yyyy}/{mm}/{dd}/{slug}.html",
  });
  fetchSpy = vi.fn();
  globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("escapeJournalText (#322)", () => {
  test("turns Liquid openers into Liquid string output and < into &lt;", () => {
    expect(escapeJournalText("{{ x }}")).toBe(`${ESC_OUT} x }}`);
    expect(escapeJournalText("{% x %}")).toBe(`${ESC_TAG} x %}`);
    expect(escapeJournalText("{%- x -%}")).toBe(`${ESC_TAG}- x -%}`);
    expect(escapeJournalText("<b>bold</b>")).toBe("&lt;b>bold&lt;/b>");
  });

  test("handles runs of braces in one pass", () => {
    expect(escapeJournalText("{{{%")).toBe(`${ESC_OUT}${ESC_TAG}`);
    expect(escapeJournalText("{ {")).toBe("{ {");
  });

  test("leaves ordinary text unchanged", () => {
    const plain =
      "Q&A at 3,200 m > the pass. Braces { } and 100% sure. **Bold** and _italic_.\n> quote";
    expect(escapeJournalText(plain)).toBe(plain);
  });
});

describe("generated text is inert in every renderer (#322)", () => {
  test("body, haiku, image alt and link titles hold no live Liquid or HTML", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: HOSTILE_TITLE,
      haiku: HOSTILE_HAIKU,
      body: HOSTILE_BODY,
      linkTitle: "Earlier {{ x }} <b>post</b> [one]",
    });
    for (const md of [post, image, track]) {
      const { body } = split(md);
      expectInert(body);
      expect(body).toContain(`Camp at ${ESC_OUT} page.title }} by the lake.`);
      expect(body).toContain(`${ESC_TAG} include x %}`);
      expect(body).toContain("&lt;b>bold&lt;/b> sky.");
      expect(body).toContain(`Cold ${ESC_OUT} site.title }}`);
    }
    expect(split(image).body).toContain(
      `![Ridge ${ESC_TAG} raw %} &lt;b>Night&lt;/b> ${ESC_OUT} x }}](`,
    );
    expect(split(track).body).toContain(
      `- [Earlier ${ESC_OUT} x }} &lt;b>post&lt;/b> \\[one\\]](https://example.test/`,
    );
  });

  test("the front-matter title escapes < (the theme markdownifies it) and keeps Liquid as is", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: HOSTILE_TITLE,
      haiku: "a\nb\nc",
      body: "x",
      linkTitle: "t",
    });
    for (const md of [post, image, track]) {
      // Jekyll does not run Liquid on front-matter values, so only < changes.
      expect(split(md).front).toContain('title: "Ridge {% raw %} &lt;b>Night&lt;/b> {{ x }}"');
    }
  });

  test("ordinary text renders exactly as before", async () => {
    const { post } = await renderAllThree(env, {
      title: "Lake Sabrina",
      haiku: "Granite glow\nCold cirque wind\nDay turns",
      body: "Pink light bleeds. Q&A > none.",
      linkTitle: "Earlier post",
    });
    const { front, body } = split(post);
    expect(front).toContain('title: "Lake Sabrina"');
    expect(body).toBe(
      "\nGranite glow  \nCold cirque wind  \nDay turns\n\nPink light bleeds. Q&A > none.",
    );
  });
});

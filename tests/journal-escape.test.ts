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
// built by the legacy GitHub Pages builder (Jekyll 3.10, Liquid 4.0.4, kramdown
// 2.4.0 with GFM input), which runs Liquid over every post body, and the theme
// renders `page.title | markdownify`. So Liquid, HTML, kramdown attribute lists
// and Markdown links in generated text would all reach readers as markup.

const NOW = new Date("2026-04-25T17:30:00Z");
const originalFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof vi.fn>;
let env: Env;

// Liquid, HTML, a kramdown block IAL, a span IAL and two javascript: links.
const HOSTILE_BODY = [
  "Camp at {{ page.title }} by the lake. {% include x %} Then <b>bold</b> sky.",
  '{: onmouseover="alert(1)"}',
  '*calm*{: onclick="alert(2)"} and [click](javascript:alert(3)) or [r][ref].',
  "",
  "[ref]: javascript:alert(4)",
].join("\n");
const HOSTILE_HAIKU = "Cold {{ site.title }}\n{%- if a -%} stars\n<i>wind</i> fades";
const HOSTILE_TITLE = "Ridge {% raw %} <b>Night</b> {{ x }} [a](javascript:alert(5))";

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

/**
 * Split a post into front matter and body, close to Jekyll 3.10's regex. It is
 * stricter than Jekyll: JavaScript's `^` in multiline mode also matches after
 * `\r`, U+2028 and U+2029, and a `...` terminator is not accepted.
 */
function split(md: string): { front: string; body: string } {
  const m = /^(---\s*\n[\s\S]*?\n?)^(---\s*$\n?)/m.exec(md);
  if (!m) throw new Error("no front matter");
  return { front: m[1], body: md.slice(m[0].length) };
}

/** No Liquid opener, HTML tag, attribute list or link syntax survives in `text`. */
function expectInert(text: string): void {
  expect(text).not.toMatch(/[{<[\]\\]/);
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

interface PostText {
  title: string;
  haiku: string;
  body: string;
  linkTitle: string;
  placeName?: string;
  weather?: string;
}

/** Publish through each of the three renderers and return the committed markdown. */
async function renderAllThree(
  e: Env,
  text: PostText,
): Promise<{ post: string; image: string; track: string }> {
  const { title, haiku, body, placeName, weather } = text;
  const common = { title, haiku, body, weather, env: e };

  mockContentsPut();
  await publishPost({ ...common, lat: 37.1, lon: -118.5, placeName, now: () => NOW });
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
    ...common,
    lat: 37.1,
    lon: -118.5,
    placeName,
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
    ...common,
    metrics: {
      pingCount: 14,
      startedAt: Date.parse("2026-05-02T15:51:30Z"),
      closedAt: Date.parse("2026-05-02T16:24:30Z"),
      durationSeconds: 1980,
      movingSeconds: 1980,
      distanceKm: 2.5,
      pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
      elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
      routeShape: "out-and-back",
      activityHint: "mixed",
    },
    endLat: 34.0269,
    endLon: -118.7603,
    startPlace: placeName,
    endPlace: placeName,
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
  test("turns { < [ ] and \\ into HTML entities", () => {
    expect(escapeJournalText("{{ x }} {% y %}")).toBe("&#123;&#123; x }} &#123;% y %}");
    expect(escapeJournalText("<b>bold</b>")).toBe("&lt;b>bold&lt;/b>");
    expect(escapeJournalText('*x*{: onclick="y"}')).toBe('*x*&#123;: onclick="y"}');
    expect(escapeJournalText("[a](javascript:b)")).toBe("&#91;a&#93;(javascript:b)");
    expect(escapeJournalText("a\\b")).toBe("a&#92;b");
  });

  test("leaves ordinary text unchanged", () => {
    const plain = "Q&A at 3,200 m > the pass, 100% sure. **Bold** and _italic_.\n> quote";
    expect(escapeJournalText(plain)).toBe(plain);
  });
});

describe("generated text is inert in every renderer (#322)", () => {
  test("body, haiku, image alt and link titles hold no Liquid, HTML, IAL or link syntax", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: HOSTILE_TITLE,
      haiku: HOSTILE_HAIKU,
      body: HOSTILE_BODY,
      linkTitle: "Earlier {{ x }} <b>post</b> [one](javascript:alert(6))",
    });
    for (const md of [post, image, track]) {
      const { body } = split(md);
      expect(body).toContain("Camp at &#123;&#123; page.title }} by the lake.");
      expect(body).toContain("&#123;% include x %}");
      expect(body).toContain("&lt;b>bold&lt;/b> sky.");
      expect(body).toContain('&#123;: onmouseover="alert(1)"}');
      expect(body).toContain("&#91;click&#93;(javascript:alert(3))");
      expect(body).toContain("&#91;ref&#93;: javascript:alert(4)");
      expect(body).toContain("Cold &#123;&#123; site.title }}");
    }
    // Generated text only: strip the renderer's own image line and link syntax.
    expectInert(split(post).body);
    expectInert(split(image).body.replace(/^!\[(.*)\]\(\/[^)]*\)$/m, "$1"));
    expectInert(
      split(track)
        .body.replace(/^<small>.*<\/small>$/m, "")
        .replace(/^- \[(.*)\]\(https:\/\/example\.test\/[^)]*\)$/m, "$1"),
    );
    expect(split(image).body).toContain(
      "![Ridge &#123;% raw %} &lt;b>Night&lt;/b> &#123;&#123; x }} &#91;a&#93;(javascript:alert(5))](",
    );
    expect(split(track).body).toContain(
      "- [Earlier &#123;&#123; x }} &lt;b>post&lt;/b> &#91;one&#93;(javascript:alert(6))](https://example.test/",
    );
  });

  test("the front-matter title is escaped too: the theme renders it with markdownify", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: HOSTILE_TITLE,
      haiku: "a\nb\nc",
      body: "x",
      linkTitle: "t",
    });
    for (const md of [post, image, track]) {
      expect(split(md).front).toContain(
        'title: "Ridge &#123;% raw %} &lt;b>Night&lt;/b> &#123;&#123; x }} &#91;a&#93;(javascript:alert(5))"',
      );
    }
  });

  test("a line break in a front-matter value cannot end the front matter early", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: "Ridge\n---\n{% x %}\r\nend",
      haiku: "a\nb\nc",
      body: "x",
      linkTitle: "Earlier\n---\npost",
      placeName: "Lake\n---\n{% y %}",
      weather: "Clear\r---\r{% z %}",
    });
    for (const md of [post, image, track]) {
      const { front, body } = split(md);
      expect(front).toContain('title: "Ridge --- &#123;% x %} end"');
      expect(front).toContain('"Clear --- {% z %}"');
      // The body is the haiku and "x": nothing from the values spilled into it.
      expect(body).toContain("a  \nb  \nc\n\nx");
      expect(body).not.toContain("{%");
    }
    // A title used inline (image alt, link text) stays on one line as well.
    expect(split(image).body).toMatch(/^!\[Ridge --- &#123;% x %\} end\]\(\/[^)\n]+\)$/m);
    expect(split(image).body).not.toMatch(/^---$/m);
    expect(split(post).front).toContain('place: "Lake --- {% y %}"');
    expect(split(track).front).toContain('end_place: "Lake --- {% y %}"');
    expect(split(track).body).toContain("- [Earlier --- post](https://example.test/");
    expect(split(track).body).not.toMatch(/^---$/m);
  });

  test("place and weather escape < in all three renderers (post-meta.html prints them unescaped)", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: "t",
      haiku: "a\nb\nc",
      body: "x",
      linkTitle: "t",
      placeName: "Lake <script>alert(1)</script>",
      weather: "Wind <b>40</b> km/h",
    });
    for (const md of [post, image, track]) {
      expect(split(md).front).toContain('weather: "Wind &lt;b>40&lt;/b> km/h"');
    }
    expect(split(post).front).toContain('place: "Lake &lt;script>alert(1)&lt;/script>"');
    expect(split(image).front).toContain('place: "Lake &lt;script>alert(1)&lt;/script>"');
    expect(split(track).front).toContain('start_place: "Lake &lt;script>alert(1)&lt;/script>"');
    expect(split(track).front).toContain('end_place: "Lake &lt;script>alert(1)&lt;/script>"');
  });

  test("U+0085, U+2028 and U+2029 count as line breaks in front-matter values", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: "A\u0085B\u2028C\u2029D",
      haiku: "a\u2028x\nb\nc",
      body: "x",
      linkTitle: "t",
      placeName: "P\u2029Q",
    });
    for (const md of [post, image, track]) {
      const { front } = split(md);
      expect(front).toContain('title: "A B C D"');
      expect(front).not.toMatch(/[\u0085\u2028\u2029]/);
    }
    expect(split(image).front).toContain('excerpt: "a x\\nb\\nc"');
    expect(split(track).front).toContain('start_place: "P Q"');
  });

  test("YAML-forbidden control characters are removed from front-matter values", async () => {
    // Psych rejects these in a double-quoted scalar; Jekyll 3.10 then drops the
    // whole front matter (title, date, location) without failing the build.
    const ctl = "\u0000\u0007\u000b\u000c\u001b\u007f\u0084\u0086\u009f\ufffe\uffff";
    const { post, image, track } = await renderAllThree(env, {
      title: `Bell${ctl} ring\tsoft`,
      haiku: `a${ctl}\nb\nc`,
      body: "x",
      linkTitle: "t",
      placeName: `P${ctl}[31m`,
    });
    for (const md of [post, image, track]) {
      const { front } = split(md);
      expect(front).toContain('title: "Bell ring\tsoft"');
      expect(front).not.toMatch(
        // eslint-disable-next-line no-control-regex -- the test looks for exactly these control characters
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/,
      );
    }
    expect(split(image).front).toContain('excerpt: "a\\nb\\nc"');
    expect(split(post).front).toContain('place: "P[31m"');
  });

  test("ordinary text renders exactly as before, in all three renderers", async () => {
    const { post, image, track } = await renderAllThree(env, {
      title: "Lake Sabrina",
      haiku: "Granite glow\nCold cirque wind\nDay turns",
      body: "Pink light bleeds. Q&A > none.",
      linkTitle: "Earlier post",
      placeName: "Lake Sabrina",
      weather: "Clear · 8C",
    });
    const tail = "Granite glow  \nCold cirque wind  \nDay turns\n\nPink light bleeds. Q&A > none.";
    expect(split(post).front).toContain('title: "Lake Sabrina"');
    expect(split(post).front).toContain('place: "Lake Sabrina"');
    expect(split(post).front).toContain('weather: "Clear · 8C"');
    expect(split(post).body).toBe(tail);
    expect(split(image).body).toBe(
      `![Lake Sabrina](/trailscribe-journal/assets/images/2026-04-25-lake-sabrina.png)\n\n${tail}`,
    );
    expect(split(track).body).toBe(
      `${tail}\n\n<small>1.6 mi · 33 min · 115 ft up</small>\n\n## Posts from this outing\n\n- [Earlier post](https://example.test/2026/05/02/p.html)`,
    );
  });
});

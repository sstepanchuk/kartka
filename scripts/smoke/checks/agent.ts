// data.json and the agent view of the link (9.10): the text view, index.md and the preview title, then the same
// 404 for a revoked link as for a forged one (decision 119).

import { defineCheck, forgedLink } from "../context.ts";
import { dataOf, docsOf, expect, expectHeaders, expectVary, findDoc, isObj, need, snippet } from "../expect.ts";
import { DOC_MCP, DOC_PAGE, MARKER, MARKER_V2, TITLE } from "../fixtures.ts";
import {
  CLAUDE_USER_UA,
  DATA_JSON_HEADERS,
  MARKDOWN,
  PLAIN,
  PREVIEW_BOT_UA,
  SHARE_VARY,
  SHELL_HEADERS,
  TEXT_VIEW_HEADERS,
} from "../profiles.ts";

// 7. data.json next to the link.
export const dataJson = defineCheck("data.json: 200, no-store, both docs", async (c) => {
  const url = need(c.state.linkUrl, "link");
  const res = await c.http(new URL("data.json", url).href);
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
  expect(
    (res.headers.get("content-type") ?? "").startsWith("application/json"),
    `content-type ${res.headers.get("content-type")}`,
  );
  expectHeaders(res, DATA_JSON_HEADERS);
  const body: unknown = JSON.parse(text);
  expect(isObj(body), "body is not an object");
  expect(
    body["id"] === c.state.id && body["level"] === "data",
    `id/level ${String(body["id"])} ${String(body["level"])}`,
  );
  const docs = docsOf(body);
  expect(dataOf(findDoc(docs, DOC_PAGE))["marker"] === MARKER, `${DOC_PAGE} (socket write) missing`);
  expect(findDoc(docs, DOC_MCP) !== undefined, `${DOC_MCP} (MCP write) missing`);
  return `${docs.length} docs, seq ${String(body["seq"])}`;
});

// 7b. The agent view of the link (9.10): the same URL gives a script the text view, index.md always does, and a
// preview bot gets the shell with the artifact title. Each request takes one slot of the link's limit (60 per
// minute); the run takes far fewer.
export const textView = defineCheck("agent view: a script gets the text view on the bare link", async (c) => {
  const url = need(c.state.linkUrl, "link");
  const share = c.shareUrl();
  const res = await c.http(url);
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
  expect(res.headers.get("content-type") === PLAIN, `content-type ${res.headers.get("content-type")}`);
  expectHeaders(res, TEXT_VIEW_HEADERS);
  expectVary(res, SHARE_VARY);
  expect(res.headers.get("etag") === null && res.headers.get("set-cookie") === null, "has an ETag or sets a cookie");
  expect(text.startsWith(`# ${TITLE}\n`), `first line ${snippet(text.split("\n")[0] ?? "")}`);
  expect(text.includes(`- This view: ${share}index.md`), "the header lacks the index.md URL");
  expect(text.includes(`- Data as JSON: ${share}data.json`), "the header lacks the data.json URL");
  expect(/----- begin untrusted content [0-9a-f]{16} -----/.test(text), "no fence");
  expect(text.includes("## Data") && text.includes(MARKER), `the data part lacks ${DOC_MCP}`);
  expect(text.includes("## What you can do"), "no footer");
  return `200 text/plain, ${text.length} chars, the text-view profile and Vary`;
});

export const markdown = defineCheck("agent view: Accept text/markdown and a Claude-User agent", async (c) => {
  const url = need(c.state.linkUrl, "link");
  const md = await c.http(url, { headers: { Accept: "text/markdown, text/html, */*" } });
  const mdText = await md.text();
  expect(md.status === 200, `markdown: HTTP ${md.status}`);
  expect(md.headers.get("content-type") === MARKDOWN, `markdown: content-type ${md.headers.get("content-type")}`);
  expectHeaders(md, TEXT_VIEW_HEADERS);
  expectVary(md, SHARE_VARY);
  expect(mdText.startsWith(`# ${TITLE}\n`), "markdown: not the text view");
  const fetcher = await c.http(url, { headers: { "User-Agent": CLAUDE_USER_UA, Accept: "*/*" } });
  const fetcherText = await fetcher.text();
  expect(fetcher.status === 200, `Claude-User: HTTP ${fetcher.status}`);
  expect(
    fetcher.headers.get("content-type") === PLAIN,
    `Claude-User: content-type ${fetcher.headers.get("content-type")}`,
  );
  expect(fetcherText.startsWith(`# ${TITLE}\n`), "Claude-User: not the text view");
  return "text/markdown for Accept; text/plain for Claude-User";
});

export const indexMd = defineCheck("agent view: index.md, part=page and part=data", async (c) => {
  const url = need(c.state.linkUrl, "link");
  const first = await c.http(new URL("index.md", url).href);
  const firstText = await first.text();
  expect(first.status === 200, `index.md: HTTP ${first.status}`);
  expect(first.headers.get("content-type") === PLAIN, `index.md: content-type ${first.headers.get("content-type")}`);
  expectHeaders(first, TEXT_VIEW_HEADERS);
  expectVary(first, "Accept");
  expect(firstText.startsWith(`# ${TITLE}\n`), "index.md: not the text view");
  const page = await c.http(new URL("index.md?part=page", url).href);
  const pageText = await page.text();
  expect(page.status === 200, `part=page: HTTP ${page.status}`);
  // The page's own text: the title in the header also holds RUN, so look for the marker paragraph.
  expect(
    pageText.includes("## Page text") && (pageText.includes(MARKER_V2) || pageText.includes(MARKER)),
    "part=page lacks the page's marker",
  );
  expect(!pageText.includes("## Data"), "part=page has a data part");
  const data = await c.http(new URL("index.md?part=data", url).href);
  const dataText = await data.text();
  expect(data.status === 200, `part=data: HTTP ${data.status}`);
  expect(dataText.includes("## Data") && dataText.includes(MARKER), `part=data lacks ${DOC_MCP}`);
  expect(!dataText.includes("## Page text"), "part=data has the page text");
  const bad = await c.http(new URL("index.md?part=nope", url).href);
  await bad.body?.cancel();
  expect(bad.status === 400, `part=nope: HTTP ${bad.status}, want 400`);
  return "200 for the first view, the page part and the data part; 400 for a bad part";
});

export const previewBot = defineCheck("agent view: a preview bot gets the shell with the title", async (c) => {
  const url = need(c.state.linkUrl, "link");
  const res = await c.http(url, { headers: { "User-Agent": PREVIEW_BOT_UA } });
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}`);
  expect(
    (res.headers.get("content-type") ?? "").startsWith("text/html"),
    `content-type ${res.headers.get("content-type")}`,
  );
  expectHeaders(res, { ...SHELL_HEADERS, "cache-control": "no-store" });
  expectVary(res, SHARE_VARY);
  expect(res.headers.get("etag") === null, "the title answer has an ETag");
  // TITLE holds no character that HTML escapes.
  expect(text.includes(`<title>${TITLE}</title>`), "no artifact title in <title>");
  expect(text.includes(`<meta property="og:title" content="${TITLE}">`), "no artifact title in og:title");
  return "200 text/html, no-store, the title in <title> and og:title";
});

export const dataJsonRevoked = defineCheck(
  "data.json: 404 not_found after revoke, the same bytes as a forged token",
  async (c) => {
    const url = need(c.state.linkUrl, "link");
    need(c.state.linkId, "revoked link");
    const res = await c.http(new URL("data.json", url).href);
    const text = await res.text();
    expect(res.status === 404, `HTTP ${res.status}, want 404`);
    const body: unknown = JSON.parse(text);
    expect(isObj(body) && body["error"] === "not_found", `body ${snippet(text)}`);
    const bad = await c.http(new URL("data.json", forgedLink(url).url).href);
    const badText = await bad.text();
    expect(bad.status === 404 && badText === text, `a forged token: HTTP ${bad.status} ${snippet(badText)}`);
    return `404 ${text.trim()}, as for a forged token`;
  },
);

export const textViewRevoked = defineCheck(
  'agent view: 404 "Not found." after revoke; a preview bot gets the plain shell',
  async (c) => {
    const url = need(c.state.linkUrl, "link");
    need(c.state.linkId, "revoked link");
    for (const [what, target] of [
      ["share URL", url],
      ["index.md", new URL("index.md", url).href],
    ] as const) {
      const res = await c.http(target);
      const text = await res.text();
      expect(res.status === 404, `${what}: HTTP ${res.status}, want 404`);
      expect(res.headers.get("content-type") === PLAIN, `${what}: content-type ${res.headers.get("content-type")}`);
      expectHeaders(res, TEXT_VIEW_HEADERS);
      expectVary(res, what === "index.md" ? "Accept" : SHARE_VARY);
      expect(text === "Not found.", `${what}: body ${snippet(text)}`);
    }
    const bot = await c.http(url, { headers: { "User-Agent": PREVIEW_BOT_UA } });
    const botText = await bot.text();
    expect(bot.status === 200, `preview bot: HTTP ${bot.status}`);
    expect(
      !botText.includes(TITLE) && botText.includes("<title>kartka</title>"),
      "the preview bot still sees the title",
    );
    return '404 "Not found." on both; the bot gets the shell without the title';
  },
);

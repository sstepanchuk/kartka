// The shell page of a person's link: the static shell, its headers, and no token on the page.

import { defineCheck } from "../context.ts";
import { expect, expectHeaders, expectVary, need } from "../expect.ts";
import { BROWSER_UA, SHARE_VARY, SHELL_HEADERS } from "../profiles.ts";

// The share link with ?view=app opens the static shell with the 10.1 headers and the static agents line, which names
// no URL (decision 118: no token URL is painted on screen). Node's fetch always sends `Sec-Fetch-Mode: cors`, even
// when the caller sets `navigate`, and the user agent `node`, so the bare link gives it the text view (9.10 step 1).
// `?view=app` asks for the shell by name.
const AGENTS_LINE = "For agents: add index.md to this address";
const linkToken = (url: string): string => new URL(url).pathname.split("/")[2] ?? "";

export const linkPage = defineCheck("shell: link page (?view=app) and headers", async (c) => {
  const url = need(c.state.linkUrl, "link");
  const res = await c.http(`${url}?view=app`);
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}${res.headers.get("location") ? " (redirect)" : ""}`);
  expect(
    (res.headers.get("content-type") ?? "").startsWith("text/html"),
    `content-type ${res.headers.get("content-type")}`,
  );
  expectHeaders(res, SHELL_HEADERS);
  expectVary(res, SHARE_VARY);
  expect(res.headers.get("set-cookie") === null, "sets a cookie");
  const etag = res.headers.get("etag");
  expect(etag === null || !/-h\d+"$/.test(etag), `etag ${String(etag)} still has a hint suffix`);
  expect(text.includes("/shell.js"), "page does not load /shell.js");
  expect(text.includes(AGENTS_LINE), "the page lacks the static agents line");
  expect(!text.includes(linkToken(url)), "the page holds the link's token");
  return "200, CSP, Referrer-Policy, X-Robots-Tag, nosniff, Permissions-Policy as in 10.1, Vary; the static agents line, no token";
});

export const browserAgent = defineCheck(
  "shell: a browser user agent without the navigate pair gets the shell",
  async (c) => {
    const url = need(c.state.linkUrl, "link");
    const res = await c.http(url, { headers: { "User-Agent": BROWSER_UA } });
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}`);
    expect(
      (res.headers.get("content-type") ?? "").startsWith("text/html"),
      `content-type ${res.headers.get("content-type")}`,
    );
    expectHeaders(res, SHELL_HEADERS);
    expectVary(res, SHARE_VARY);
    expect(text.includes("/shell.js") && text.includes(AGENTS_LINE), "not the shell with the static agents line");
    expect(!text.includes(linkToken(url)), "the page holds the link's token");
    return "200, the shell with the static agents line";
  },
);

// images/rewrite.ts and the shared rewriting in proto images.ts (ARCHITECTURE 9.9 steps 3 and 4).
import {
  imageProxyUrl,
  imageUrlKey,
  parseImageProxyPath,
  rewriteCssUrls,
  rewriteSrcset,
} from "@kartka/proto/images";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "../src/hosts.ts";
import { extractImageUrls } from "../src/images/extract.ts";
import { rewriteCss, rewriteHtml, type SignedImages } from "../src/images/rewrite.ts";
import { proxyableUrl } from "../src/images/rules.ts";
import { imageMac, verifyImageMac } from "../src/images/sign.ts";

const A = "https://pics.test/a.png";
const B = "https://pics.test/b.png?x=1&y=2";
const PA = "https://img.test/AAAAAAAAAAAAAAAAAAAAAA/a";
const PB = "https://img.test/BBBBBBBBBBBBBBBBBBBBBB/b";
const SIGNED: SignedImages = new Map([
  [A, PA],
  [B, PB],
]);

const html = (text: string, signed = SIGNED): Promise<string> =>
  rewriteHtml(new Response(text, { headers: { "Content-Type": "text/html; charset=utf-8" } }), signed).text();

describe("rewriteHtml: the image sinks", () => {
  it("img src and srcset, with descriptors kept", async () => {
    expect(await html(`<img src="${A}" srcset="${A} 1x, https://pics.test/b.png?x=1&amp;y=2 2x, c.png 3x">`)).toBe(
      `<img src="${PA}" srcset="${PA} 1x, ${PB} 2x, c.png 3x">`,
    );
    expect(await html(`<IMG SRCSET='${A} 480w,${A}'>`)).toBe(`<IMG SRCSET="${PA} 480w,${PA}">`);
  });

  it("picture source srcset, video poster, input type=image, SVG image and [background]", async () => {
    expect(await html(`<picture><source srcset="${A}"><img src="x.png"></picture>`)).toBe(
      `<picture><source srcset="${PA}"><img src="x.png"></picture>`,
    );
    expect(await html(`<video poster="${A}" src="${A}"></video>`)).toBe(`<video poster="${PA}" src="${A}"></video>`);
    expect(await html(`<input type="IMAGE" src="${A}"><input type="text" src="${A}">`)).toBe(
      `<input type="IMAGE" src="${PA}"><input type="text" src="${A}">`,
    );
    expect(await html(`<svg><image href="${A}" xlink:href="${A}"/></svg>`)).toBe(
      `<svg><image href="${PA}" xlink:href="${PA}" /></svg>`,
    );
    expect(await html(`<table background="${A}"><td background=${A}>`)).toBe(
      `<table background="${PA}"><td background="${PA}">`,
    );
  });

  it("style attributes, whatever quotes the URL has", async () => {
    expect(await html(`<div style="background:url(&quot;${A}&quot;) no-repeat">`)).toBe(
      `<div style="background:url(${PA}) no-repeat">`,
    );
    expect(await html(`<div style="background:url('${A}')">`)).toBe(`<div style="background:url('${PA}')">`);
    expect(await html(`<div style='background:url("${A}")'>`)).toBe(`<div style="background:url(&quot;${PA}&quot;)">`);
    expect(await html(`<p style="border-image:url(https://pics.test/b.png?x=1&amp;y=2) 30">`)).toBe(
      `<p style="border-image:url(${PB}) 30">`,
    );
  });

  it("<style> text, even when it arrives in several chunks", async () => {
    const pad = "x".repeat(20_000);
    expect(await html(`<style>/*${pad}*/.a{background:url(${A})}</style>`)).toBe(
      `<style>/*${pad}*/.a{background:url(${PA})}</style>`,
    );
  });

  it("compares after decoding references, and writes the rest of the value as it was", async () => {
    expect(await html(`<img src="https:&#x2F;&#x2F;pics.test&#47;a.png" alt="&copy; me">`)).toBe(
      `<img src="${PA}" alt="&copy; me">`,
    );
    expect(await html(`<img srcset="${A} 1x, d.png?a=1&amp;copy=2 2x">`)).toBe(
      `<img srcset="${PA} 1x, d.png?a=1&amp;copy=2 2x">`,
    );
    expect(await html(`<img src=" ${A} ">`)).toBe(`<img src="${PA}">`);
  });

  it("leaves links, scripts, stylesheets, frames, forms and media alone", async () => {
    const page =
      `<a href="${A}">a</a><link rel="preload" as="image" href="${A}"><script src="${A}"></script>` +
      `<script>img.src = "${A}"; el.style.background = "url(${A})";</script><iframe src="${A}"></iframe>` +
      `<form action="${A}"></form><video src="${A}"><source src="${A}"></video><object data="${A}"></object>` +
      `<audio src="${A}"></audio><img data-src="${A}"><div title="url(${A})"></div>`;
    expect(await html(page)).toBe(page);
  });

  it("leaves a page byte for byte when nothing matches, and returns it untouched with no list", async () => {
    const page = `<!doctype html><html><head><meta charset=utf-8><title>Хліб &amp; сіль</title></head><body>` +
      `<img src="https://pics.test/other.png" alt='x'><p>&nbsp;</p></body></html>`;
    expect(await html(page)).toBe(page);
    const res = new Response(page);
    expect(rewriteHtml(res, new Map())).toBe(res);
  });
});

describe("rewriteCss", () => {
  it("rewrites url() outside @import, @namespace and @font-face, in nested blocks too", () => {
    const css =
      `@import url(${A});\n@import "${A}";\n@namespace svg url(${A});\n` +
      `@font-face { font-family: x; src: url(${A}) format("woff2"); }\n` +
      `@media (min-width: 1px) { @font-face { src: url(${A}) } .m { background: URL( "${A}" ) } }\n` +
      `.a { background: url(${A}), url('${B}'); cursor: url(${A}), auto }`;
    expect(rewriteCss(css, SIGNED)).toBe(
      `@import url(${A});\n@import "${A}";\n@namespace svg url(${A});\n` +
        `@font-face { font-family: x; src: url(${A}) format("woff2"); }\n` +
        `@media (min-width: 1px) { @font-face { src: url(${A}) } .m { background: URL( "${PA}" ) } }\n` +
        `.a { background: url(${PA}), url('${PB}'); cursor: url(${PA}), auto }`,
    );
  });

  it("never touches comments, strings or other functions", () => {
    const css = `/* url(${A}) */ .a::after { content: "url(${A})" } .b { --x: myurl(${A}) }`;
    expect(rewriteCss(css, SIGNED)).toBe(css);
  });

  it("matches //host as https and ignores relative URLs", () => {
    expect(rewriteCss(`.a{background:url(//pics.test/a.png)} .b{background:url(a.png)}`, SIGNED)).toBe(
      `.a{background:url(${PA})} .b{background:url(a.png)}`,
    );
  });
});

describe("proto helpers", () => {
  it("imageUrlKey normalises absolute and scheme-relative values only", () => {
    expect(imageUrlKey(" HTTPS://PICS.test/a.png ")).toBe(A);
    expect(imageUrlKey("//pics.test/a.png")).toBe(A);
    expect(imageUrlKey("a.png")).toBeNull();
    expect(imageUrlKey("/a.png")).toBeNull();
    expect(imageUrlKey("http://pics.test/a.png")).toBeNull();
    expect(imageUrlKey("https://")).toBeNull();
  });

  it("rewriteSrcset keeps every character it does not replace", () => {
    const look = (raw: string): string | null => (raw === "a.png" ? "P" : null);
    expect(rewriteSrcset("  a.png 1x ,b.png 2x,a.png", look)).toBe("  P 1x ,b.png 2x,P");
    expect(rewriteSrcset("a.png,, b.png", look)).toBe("P,, b.png");
    expect(rewriteSrcset("x.png (max-width: 1px, 2px) 1x, a.png", look)).toBe("x.png (max-width: 1px, 2px) 1x, P");
  });

  it("rewriteCssUrls hands over the text inside the quotes", () => {
    const seen: string[] = [];
    rewriteCssUrls(`a{b:url( "x" ) url('y') url(z) url()}`, (raw) => (seen.push(raw), null));
    expect(seen).toEqual(["x", "y", "z"]);
  });
});

describe("round trip: extract, sign, rewrite, proxy path, verify, rules", () => {
  it("every spelling ends at the same signed URL the proxy accepts", async () => {
    const page =
      `<img src="https://pics.test/a.png?x=1&amp;y=2"><img srcset="//pics.test/b.png 2x">` +
      `<div style="background:url(&quot;https://pics.test/c.png&quot;)"></div>` +
      `<style>.d{background:url(//pics.test/d.png)}</style>` +
      `<img src="https:&#47;&#47;pics.test/e.png"><img src="https://pics.test/Cat_(cropped).jpg">`;
    const listed = extractImageUrls([{ path: "index.html", type: "text/html", text: page }]);
    expect(listed).toEqual([
      "https://pics.test/a.png?x=1&y=2",
      "https://pics.test/c.png",
      "https://pics.test/e.png",
      "https://pics.test/Cat_(cropped).jpg",
      "https://pics.test/d.png",
      "https://pics.test/b.png",
    ]);
    const signed = new Map<string, string>();
    for (const u of listed) signed.set(u, imageProxyUrl(ORIGIN.content, await imageMac(env.K_IMAGE, u), u));
    const out = await html(page, signed);
    const proxies = [...out.matchAll(new RegExp(`${RegExp.escape(ORIGIN.content)}/img/[A-Za-z0-9_/-]+`, "g"))].map((m) => m[0]);
    expect(proxies).toHaveLength(listed.length);
    for (const p of proxies) {
      const parsed = parseImageProxyPath(new URL(p).pathname)!;
      expect(listed).toContain(parsed.url);
      expect(await verifyImageMac(env.K_IMAGE, parsed.url, parsed.mac)).toBe(true);
      expect(proxyableUrl(parsed.url)?.href).toBe(parsed.url);
    }
  });
});

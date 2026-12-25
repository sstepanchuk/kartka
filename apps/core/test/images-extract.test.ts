// images/extract.ts: the image list of a version (ARCHITECTURE 9.9 step 1).
import { IMAGE_URL_MAX } from "@kartka/proto/images";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "@kartka/site/hosts";
import {
  IMAGE_LIST_MAX,
  IMAGE_LIST_MAX_BYTES,
  IMAGE_LIST_NAME,
  extractImageUrls,
  imageListExtras,
  parseImageList,
} from "../src/images/extract.ts";
import type { VersionText } from "../src/images/types.ts";

const html = (text: string, path = "index.html"): VersionText => ({ path, type: "text/html; charset=utf-8", text });
const file = (path: string, type: string, text: string): VersionText => ({ path, type, text });
const urls = (...texts: VersionText[]): string[] => extractImageUrls(texts);

describe("extractImageUrls", () => {
  it("finds plain absolute URLs in markup, CSS and scripts, as their canonical href", () => {
    expect(urls(html(`<img src="https://pics.test/a.png">`))).toEqual(["https://pics.test/a.png"]);
    expect(urls(html(`<div style="background:url(HTTPS://Pics.Test/b.jpg)">`))).toEqual(["https://pics.test/b.jpg"]);
    expect(urls(file("app.js", "text/javascript", `img.src = 'https://pics.test/c.webp';`))).toEqual([
      "https://pics.test/c.webp",
    ]);
    expect(urls(html("<p>no images here, only http://pics.test/x.png and pics.test/y.png</p>"))).toEqual([]);
  });

  it("decodes each spelling once: HTML references in markup, JS and JSON escapes in code", () => {
    const got = urls(
      html(
        `<img src="https://pics.test/a.png?x=1&amp;y=2">` +
          `<img src="https:&#47;&#47;pics.test&#x2F;b.png"><img src="https:&sol;&sol;pics.test&sol;c.png">` +
          `<div style="background:url(&quot;https://pics.test/d.png&quot;)"></div>` +
          `<script>const j = {"u":"https:\\/\\/pics.test\\/e.png"}; const k = "https:\\u002F\\u002Fpics.test\\u002Ff.png";` +
          `const l = "https://pics.test/g.png?a=1\\u0026b=2";</script>`,
      ),
    );
    expect(got).toEqual([
      "https://pics.test/a.png?x=1&y=2",
      "https://pics.test/b.png",
      "https://pics.test/c.png",
      "https://pics.test/d.png",
      "https://pics.test/e.png",
      "https://pics.test/f.png",
      "https://pics.test/g.png?a=1&b=2",
    ]);
  });

  it("takes //host URLs only in url(), src, srcset and poster, as https", () => {
    const got = urls(
      html(
        `<img src="//pics.test/a.png" srcset="//pics.test/b.png 1x, //pics.test/c.png 2x">` +
          `<video poster='//pics.test/d.jpg'></video><style>i{background:url( //pics.test/e.png )}</style>` +
          `<script>// pics.test/comment.png\nx.src = "//pics.test/f.png"; const y = "//pics.test/g.png";</script>`,
      ),
    );
    expect(got).toEqual([
      "https://pics.test/a.png",
      "https://pics.test/d.jpg",
      "https://pics.test/e.png",
      "https://pics.test/f.png",
      "https://pics.test/b.png",
      "https://pics.test/c.png",
    ]);
  });

  it("keeps balanced parentheses in a URL, and ends an unquoted url() at its own parenthesis", () => {
    expect(
      urls(
        html(
          `<img src="https://pics.test/Cat_(cropped).jpg"><div style="background:url(https://pics.test/b.png)"></div>` +
            `<i style="background:url('https://pics.test/c_(1).png')"></i>`,
        ),
      ),
    ).toEqual(["https://pics.test/Cat_(cropped).jpg", "https://pics.test/b.png", "https://pics.test/c_(1).png"]);
  });

  it("cuts srcset candidates at their commas and keeps descriptors out", () => {
    expect(
      urls(html(`<img srcset="https://pics.test/a.png 480w,https://pics.test/b.png, https://pics.test/c.png 2x">`)),
    ).toEqual(["https://pics.test/a.png", "https://pics.test/b.png", "https://pics.test/c.png"]);
  });

  it("lists index.html first, then the other files by path, each URL once", () => {
    const got = urls(
      file(
        "z.css",
        "text/css",
        "a{background:url(https://pics.test/z.png)} b{background:url(https://pics.test/1.png)}",
      ),
      file("a/b.js", "text/javascript", `x = "https://pics.test/b.png"; y = "https://pics.test/1.png";`),
      html(`<img src="https://pics.test/1.png"><img src="https://pics.test/2.png">`),
    );
    expect(got).toEqual([
      "https://pics.test/1.png",
      "https://pics.test/2.png",
      "https://pics.test/b.png",
      "https://pics.test/z.png",
    ]);
  });

  it("leaves out what the proxy would never fetch or what is never a raster image", () => {
    const got = urls(
      html(
        [
          "https://cdn.jsdelivr.net/npm/x/dist/x.min.js",
          "https://cdnjs.cloudflare.com/ajax/libs/x/1.0/x.css",
          "https://fonts.googleapis.com/css2?family=Inter",
          "https://fonts.gstatic.com/s/inter/v1/a.png",
          "https://pics.test/icon.svg",
          "https://pics.test/font.woff2",
          "https://pics.test/doc.PDF",
          "https://pics.test/clip.mp4",
          `${ORIGIN.content}/x/y/z/a.png`,
          `${ORIGIN.content}/img/a.png`,
          "https://127.0.0.1/a.png",
          "https://localhost/a.png",
          "https://pics.test:8443/a.png",
          "https://pics.test/ok.png",
          "https://cdn.jsdelivr.net/gh/u/r/photo.jpg",
          `https://pics.test/${"a".repeat(IMAGE_URL_MAX)}.png`,
        ]
          .map((u) => `<img src="${u}">`)
          .join(""),
      ),
    );
    // CDN hosts are not excluded: img-src does not list them, so their images go through the proxy too.
    expect(got).toEqual(["https://pics.test/ok.png", "https://cdn.jsdelivr.net/gh/u/r/photo.jpg"]);
  });

  it("lists link targets too (it reads URLs, not contexts); the rewrite decides what changes", () => {
    expect(urls(html(`<a href="https://pics.test/full.jpg">big</a>`))).toEqual(["https://pics.test/full.jpg"]);
  });

  it("skips SVG files: an SVG used as an image loads nothing from outside", () => {
    expect(urls(file("logo.svg", "image/svg+xml", `<svg><image href="https://pics.test/a.png"/></svg>`))).toEqual([]);
  });

  it("lists images before links and extensionless URLs, so 600 outbound links leave the images in the list", () => {
    const links = Array.from({ length: 600 }, (_, i) => `<a href="https://site.test/page-${i}">${i}</a>`).join("");
    const got = urls(
      html(`${links}<script src="https://cdn.test/lib@4"></script><img src="https://pics.test/photo?id=7">`),
      file("style.css", "text/css", ".hero{background-image:url('https://pics.test/hero')}"),
      file(
        "app.js",
        "text/javascript",
        `el.setAttribute("src", "https://pics.test/avatar"); x.src = \`https://pics.test/\${id}.png\`;`,
      ),
    );
    expect(got).toHaveLength(IMAGE_LIST_MAX);
    expect(got.slice(0, 3)).toEqual([
      "https://pics.test/photo?id=7",
      "https://pics.test/avatar",
      "https://pics.test/hero",
    ]);
    expect(got[3]).toBe("https://site.test/page-0");
    // A template literal cut at "${" is never listed.
    expect(got).not.toContain("https://pics.test/$");
  });

  it("stops at 500 URLs and at 256 KiB of JSON", () => {
    const many = Array.from({ length: 600 }, (_, i) => `<img src="https://pics.test/${i}.png">`).join("");
    const got = urls(html(many));
    expect(got).toHaveLength(IMAGE_LIST_MAX);
    expect(got.at(-1)).toBe("https://pics.test/499.png");

    const long = Array.from(
      { length: 200 },
      (_, i) => `<img src="https://pics.test/${String(i).padStart(1900, "0")}.png">`,
    ).join("");
    const big = urls(html(long));
    expect(big.length).toBeLessThan(200);
    const body = imageListExtras([html(long)])[0]!.body;
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(IMAGE_LIST_MAX_BYTES);
    expect(JSON.parse(body).urls).toEqual(big);
    // One more would not have fitted.
    expect(body.length + 1903 + 3).toBeGreaterThan(IMAGE_LIST_MAX_BYTES);
  });
});

describe("imageListExtras and parseImageList", () => {
  it("writes nothing for a version without outside images", () => {
    expect(imageListExtras([html("<p>x</p>"), file("a.css", "text/css", "p{}")])).toEqual([]);
  });

  it("writes one _img.json that parses back to the same list", () => {
    const extras = imageListExtras([html(`<img src="https://pics.test/a.png"><img src="https://pics.test/b.png">`)]);
    expect(extras).toEqual([
      {
        name: IMAGE_LIST_NAME,
        body: '{"v":1,"urls":["https://pics.test/a.png","https://pics.test/b.png"]}',
        contentType: "application/json",
      },
    ]);
    expect(parseImageList(extras[0]!.body)).toEqual(["https://pics.test/a.png", "https://pics.test/b.png"]);
  });

  it("refuses what is not a list, and drops entries the rules no longer allow", () => {
    for (const bad of ["", "{", "[]", "null", '{"v":2,"urls":[]}', '{"v":1}', '{"v":1,"urls":"x"}']) {
      expect(parseImageList(bad), bad).toBeNull();
    }
    const body = JSON.stringify({
      v: 1,
      urls: [
        "https://pics.test/a.png",
        "http://pics.test/b.png",
        "https://Pics.test/c.png",
        5,
        `${ORIGIN.content}/d.png`,
      ],
    });
    expect(parseImageList(body)).toEqual(["https://pics.test/a.png"]);
  });
});

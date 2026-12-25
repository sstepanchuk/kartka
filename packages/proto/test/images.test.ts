// proto images.ts: the proxy path grammar and the shared rewriting helpers (ARCHITECTURE 9.9). The signing and the
// round trip through the real proxy are core's (images-sign.test.ts, images-rewrite.test.ts).
import {
  IMAGE_URL_MAX,
  imageProxyUrl,
  imageUrlKey,
  parseImageProxyPath,
  rewriteCssUrls,
  rewriteSrcset,
} from "@kartka/proto/images";
import { describe, expect, it } from "vitest";

const A = "https://pics.test/a.png";
const URL_A = "https://pics.test/a.png?x=1&y=2";

describe("proxy paths", () => {
  it("refuse other shapes and non-canonical encodings", () => {
    const mac = "A".repeat(22);
    expect(parseImageProxyPath(`/img/${mac}/aHR0cHM6Ly9hYg`)).toEqual({ mac, url: "https://ab" });
    // The old image host's shape, without /img (item B1: no host serves it any more).
    expect(parseImageProxyPath(`/${mac}/aHR0cHM6Ly9hYg`)).toBeNull();
    const enc = new URL(imageProxyUrl("https://x.test", mac, URL_A)).pathname.split("/")[3]!;
    for (const prefix of ["/img", ""]) {
      for (const p of [
        "",
        "/",
        `/${mac}`,
        `/${mac}/`,
        `/${mac}/${enc}/x`,
        `/${mac.slice(1)}/${enc}`,
        `/${mac}/${enc}=`,
        `/${mac}/${enc.replaceAll("_", "/")}`,
        // A stray low bit: decodes to the same text, but is a second spelling.
        `/${mac}/aHR0cHM6Ly9hYh`,
        `/${mac}/!!!!`,
      ]) {
        expect(parseImageProxyPath(`${prefix}${p}`), `${prefix}${p}`).toBeNull();
      }
    }
    const long = `https://pics.test/${"a".repeat(IMAGE_URL_MAX)}`;
    expect(parseImageProxyPath(new URL(imageProxyUrl("https://x.test", mac, long)).pathname)).toBeNull();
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

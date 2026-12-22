// images/rules.ts: the hosts the proxy may fetch (ARCHITECTURE 9.9 step 5).
import { describe, expect, it } from "vitest";
import { ZONE } from "../src/generated/deploy.gen.ts";
import { HOST, ORIGIN, setAliasesForTests } from "../src/hosts.ts";
import { proxyableUrl } from "../src/images/rules.ts";

describe("proxyableUrl", () => {
  it("takes ordinary https image URLs, as their canonical href", () => {
    expect(proxyableUrl("https://pics.test/a.png")?.href).toBe("https://pics.test/a.png");
    expect(proxyableUrl("HTTPS://Pics.Test:443/a b.png")?.href).toBe("https://pics.test/a%20b.png");
    expect(proxyableUrl("https://images.unsplash.com/photo-1?w=400&q=80")?.href).toBe(
      "https://images.unsplash.com/photo-1?w=400&q=80",
    );
    expect(proxyableUrl("https://cdn.jsdelivr.net/gh/u/r/pic.jpg")).not.toBeNull();
    // An internationalised name becomes punycode.
    expect(proxyableUrl("https://фото.укр/a.jpg")?.hostname).toMatch(/^xn--[a-z0-9]+\.xn--j1amh$/);
  });

  it("refuses every local, literal or odd host form", () => {
    for (const raw of [
      "http://pics.test/a.png",
      "ftp://pics.test/a.png",
      "data:image/png;base64,AAAA",
      "//pics.test/a.png",
      "https://pics.test:8443/a.png",
      "https://pics.test:80/a.png",
      "https://user@pics.test/a.png",
      "https://user:pw@pics.test/a.png",
      "https://127.0.0.1/a.png",
      "https://2130706433/a.png",
      "https://0x7f000001/a.png",
      "https://0177.0.0.1/a.png",
      "https://127.1/a.png",
      "https://10.0.0.1/a.png",
      "https://169.254.169.254/latest",
      "https://[::1]/a.png",
      "https://[fd00::1]/a.png",
      "https://[::ffff:127.0.0.1]/a.png",
      "https://localhost/a.png",
      "https://LOCALHOST/a.png",
      "https://a.localhost/a.png",
      "https://printer.local/a.png",
      "https://metadata.google.internal/a.png",
      "https://1.0.0.127.in-addr.arpa/a.png",
      "https://router.home.arpa/a.png",
      "https://intranet/a.png",
      "https://pics.test./a.png",
      `https://${ZONE}/a.png`,
      `${ORIGIN.content}/a.png`,
      `${ORIGIN.content}/img/a.png`,
      `https://${HOST.shell}/a.png`,
      `https://anything.${ZONE}/a.png`,
      "not a url",
      "",
    ]) {
      expect(proxyableUrl(raw), raw).toBeNull();
    }
  });

  it("refuses kartka's alias hosts too, even in another zone", () => {
    expect(proxyableUrl("https://old-img.elsewhere.test/a.png")).not.toBeNull();
    setAliasesForTests({ "old-img.elsewhere.test": "images", "old-mcp.elsewhere.test": "mcp" });
    try {
      for (const raw of ["https://old-img.elsewhere.test/a.png", "https://x.old-mcp.elsewhere.test/a.png"]) {
        expect(proxyableUrl(raw), raw).toBeNull();
      }
    } finally {
      setAliasesForTests(null);
    }
  });

  it("does not mistake a name that merely starts like a local one", () => {
    expect(proxyableUrl("https://localhost.pics.test/a.png")).not.toBeNull();
    expect(proxyableUrl("https://local.pics.test/a.png")).not.toBeNull();
    expect(proxyableUrl("https://internal-cdn.test/a.png")).not.toBeNull();
  });
});

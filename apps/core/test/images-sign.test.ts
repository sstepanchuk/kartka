// images/sign.ts (ARCHITECTURE 4.9) and the proxy URL format in proto images.ts.
import { IMAGE_URL_MAX, imageProxyUrl, parseImageProxyPath } from "@kartka/proto/images";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "../src/hosts.ts";
import { imageKeyId, imageMac, verifyImageMac } from "../src/images/sign.ts";

const KEY = env.K_IMAGE;
const URL_A = "https://pics.test/a.png?x=1&y=2";

describe("imageMac", () => {
  it("is 22 base64url characters and verifies only for the same key and URL", async () => {
    const mac = await imageMac(KEY, URL_A);
    expect(mac).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await imageMac(KEY, URL_A)).toBe(mac);
    expect(await verifyImageMac(KEY, URL_A, mac)).toBe(true);
    expect(await verifyImageMac(`${KEY}x`, URL_A, mac)).toBe(false);
    expect(await verifyImageMac(KEY, `${URL_A}#`, mac)).toBe(false);
    expect(await verifyImageMac(KEY, "https://pics.test/a.png?x=1&y=3", mac)).toBe(false);
    expect(await verifyImageMac(KEY, URL_A, mac.slice(0, 21))).toBe(false);
    expect(await verifyImageMac(KEY, URL_A, `${mac.slice(0, 21)}${mac[21] === "A" ? "B" : "A"}`)).toBe(false);
  });

  it("is tagged: the same text under the content key's scheme gives another MAC", async () => {
    expect(await imageMac(KEY, URL_A)).not.toBe(await imageMac(env.K_CONTENT, URL_A));
  });

  it("refuses a missing or short key loudly", async () => {
    await expect(imageMac("short", URL_A)).rejects.toThrow(/too short/);
  });
});

describe("imageKeyId", () => {
  it("is 8 hex characters, stable for a key and different for another", async () => {
    const id = await imageKeyId(KEY);
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(await imageKeyId(KEY)).toBe(id);
    expect(await imageKeyId(`${KEY}-rotated`)).not.toBe(id);
    expect(KEY).not.toContain(id);
  });
});

describe("proxy URLs", () => {
  it("round-trip through imageProxyUrl and parseImageProxyPath", async () => {
    const mac = await imageMac(KEY, URL_A);
    const proxy = imageProxyUrl(ORIGIN.content, mac, URL_A);
    const u = new URL(proxy);
    expect(u.origin).toBe(ORIGIN.content);
    expect(u.pathname.startsWith("/img/")).toBe(true);
    expect(u.search).toBe("");
    expect(parseImageProxyPath(u.pathname)).toEqual({ mac, url: URL_A });
  });

  it("refuse other shapes and non-canonical encodings, on the content host and in the old image host's shape", () => {
    const mac = "A".repeat(22);
    expect(parseImageProxyPath(`/img/${mac}/aHR0cHM6Ly9hYg`)).toEqual({ mac, url: "https://ab" });
    expect(parseImageProxyPath(`/${mac}/aHR0cHM6Ly9hYg`, true)).toEqual({ mac, url: "https://ab" });
    // Each shape only where it belongs.
    expect(parseImageProxyPath(`/${mac}/aHR0cHM6Ly9hYg`)).toBeNull();
    expect(parseImageProxyPath(`/img/${mac}/aHR0cHM6Ly9hYg`, true)).toBeNull();
    const enc = new URL(imageProxyUrl("https://x.test", mac, URL_A)).pathname.split("/")[3]!;
    for (const [prefix, legacy] of [["/img", false], ["", true]] as const) {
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
        expect(parseImageProxyPath(`${prefix}${p}`, legacy), `${prefix}${p}`).toBeNull();
      }
    }
    const long = `https://pics.test/${"a".repeat(IMAGE_URL_MAX)}`;
    expect(parseImageProxyPath(new URL(imageProxyUrl("https://x.test", mac, long)).pathname)).toBeNull();
  });
});

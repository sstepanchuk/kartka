// images/sign.ts (ARCHITECTURE 4.9) and a signed URL through the proxy URL format of proto images.ts (whose grammar
// packages/proto/test/images.test.ts checks).
import { imageProxyUrl, parseImageProxyPath } from "@kartka/proto/images";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "@kartka/site/hosts";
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
});

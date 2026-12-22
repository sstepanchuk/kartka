// What a live deployment carries across the move to one Worker and two hosts (decisions Q92-Q98): tokens in links
// people hold, image URLs in pages and caches made before the move (compat-fixtures.ts).

import type { ArtifactId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import { parseImageProxyPath } from "@kartka/proto/images";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { imageUrl, ORIGIN } from "../src/hosts.ts";
import { serveImage, type ProxyDeps } from "../src/images/proxy.ts";
import { imageMac, verifyImageMac } from "../src/images/sign.ts";
import { FIXTURE, IMAGE_URL, LEGACY_IMAGE_PATH } from "./compat-fixtures.ts";
import {
  mintContentToken,
  mintLinkToken,
  mintOwnerToken,
  mintViewToken,
  verifyContentToken,
  verifyLinkToken,
  verifyOwnerToken,
  verifyPathToken,
  verifyViewToken,
} from "../src/tokens.ts";

const ID = "abc123def456" as ArtifactId;
const LINK = "Lnk0_-9z" as LinkId;
const MID = "Mid0_-9z" as MemberId;
const REV = "v1-aaaaaaaa" as Revision;
/** Every expiring fixture expires at this second; checks run well before it. */
const EXP = 4_000_000_000;
const BEFORE = EXP - 60;

describe("tokens minted before the move", () => {
  it("still verify, each for its own kind, artifact and key", async () => {
    expect(await verifyLinkToken(env.K_LINK, ID, FIXTURE.link)).toEqual({ kind: "link", linkId: LINK });
    expect(await verifyOwnerToken(env.K_LINK, ID, FIXTURE.owner, BEFORE)).toEqual({ kind: "owner", mid: MID, exp: EXP });
    expect(await verifyContentToken(env.K_CONTENT, ID, REV, FIXTURE.content, BEFORE)).toEqual({
      kind: "content",
      rev: REV,
      exp: EXP,
    });
    expect(await verifyViewToken(env.K_VIEW, ID, FIXTURE.view, BEFORE)).toMatchObject({ kind: "view", exp: EXP });
    expect(await verifyPathToken(env.K_LINK, ID, FIXTURE.link)).toMatchObject({ kind: "link" });
    expect(await verifyPathToken(env.K_LINK, ID, FIXTURE.owner, BEFORE)).toMatchObject({ kind: "owner" });

    // Controls: another artifact, another key or the wrong kind never verify.
    const other = "zzz999yyy888";
    expect(await verifyLinkToken(env.K_LINK, other, FIXTURE.link)).toBeNull();
    expect(await verifyLinkToken(env.K_CONTENT, ID, FIXTURE.link)).toBeNull();
    expect(await verifyOwnerToken(env.K_LINK, ID, FIXTURE.owner, EXP)).toBeNull();
    expect(await verifyContentToken(env.K_CONTENT, ID, "v2-aaaaaaaa", FIXTURE.content, BEFORE)).toBeNull();
  });

  it("are what today's code mints from the same inputs", async () => {
    expect(await mintLinkToken(env.K_LINK, ID, LINK)).toBe(FIXTURE.link);
    expect((await mintOwnerToken(env.K_LINK, ID, MID, EXP - 43_200)).token).toBe(FIXTURE.owner);
    expect((await mintContentToken(env.K_CONTENT, ID, REV, EXP - 86_400)).token).toBe(FIXTURE.content);
    expect((await mintViewToken(env.K_VIEW, ID, { kind: "member", mid: MID }, EXP - 600)).token).toBe(FIXTURE.view);
  });
});

describe("image URLs signed before the move", () => {
  it("carry a MAC over the URL alone, so the old path verifies wherever it is served", async () => {
    expect(await imageMac(env.K_IMAGE, IMAGE_URL)).toBe(FIXTURE.imageMac);
    const legacy = parseImageProxyPath(LEGACY_IMAGE_PATH, true);
    expect(legacy).toEqual({ mac: FIXTURE.imageMac, url: IMAGE_URL });
    expect(await verifyImageMac(env.K_IMAGE, legacy!.url, legacy!.mac)).toBe(true);
    // The old shape is not a content-host path, and the new one is the old one under /img.
    expect(parseImageProxyPath(LEGACY_IMAGE_PATH)).toBeNull();
    expect(parseImageProxyPath(`/img${LEGACY_IMAGE_PATH}`)).toEqual(legacy);
    expect(parseImageProxyPath(`/img${LEGACY_IMAGE_PATH}`, true)).toBeNull();
  });
});

describe("the old image host as an images alias", () => {
  const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (c) =>
    c.charCodeAt(0),
  );

  function site(): { calls: string[]; deps: ProxyDeps } {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        timeoutMs: 5_000,
        fetch: async (url) => {
          calls.push(url);
          return url === IMAGE_URL ? new Response(PNG, { headers: { "Content-Type": "image/png" } }) : new Response(null, { status: 404 });
        },
      },
    };
  }

  async function ask(url: string, deps: ProxyDeps, shape: "content" | "legacy"): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await serveImage(new Request(url), env, ctx, deps, shape);
    const body = new Uint8Array(await res.arrayBuffer());
    await waitOnExecutionContext(ctx);
    return new Response(body, { status: res.status, headers: res.headers });
  }

  it("serves a URL signed before the move, and shares one cache entry with its new /img/ URL", async () => {
    // Start from an empty entry, so the first request must reach the site.
    await caches.default.delete(imageUrl(FIXTURE.imageMac, IMAGE_URL));
    const { calls, deps } = site();
    const old = await ask(`https://img.kartka-old.example.net${LEGACY_IMAGE_PATH}`, deps, "legacy");
    expect(old.status).toBe(200);
    expect(new Uint8Array(await old.arrayBuffer())).toEqual(PNG);
    expect(old.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(calls).toEqual([IMAGE_URL]);
    const now = await ask(`${ORIGIN.content}/img${LEGACY_IMAGE_PATH}`, deps, "content");
    expect(now.status).toBe(200);
    expect(calls).toEqual([IMAGE_URL]);
    expect(imageUrl(FIXTURE.imageMac, IMAGE_URL)).toBe(`${ORIGIN.content}/img${LEGACY_IMAGE_PATH}`);
  });

  it("refuses the old shape with another MAC, and each shape on the other's path, without fetching", async () => {
    const { calls, deps } = site();
    const forged = `https://img.kartka-old.example.net/${"A".repeat(22)}${LEGACY_IMAGE_PATH.slice(23)}`;
    expect((await ask(forged, deps, "legacy")).status).toBe(404);
    expect((await ask(`https://img.kartka-old.example.net/img${LEGACY_IMAGE_PATH}`, deps, "legacy")).status).toBe(404);
    expect((await ask(`${ORIGIN.content}${LEGACY_IMAGE_PATH}`, deps, "content")).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

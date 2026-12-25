// What a live deployment carries across the move to one Worker and two hosts (decisions Q92-Q98): tokens in links
// people hold, and the MACs of image URLs signed before the move (compat-fixtures.ts).

import type { ArtifactId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import { parseImageProxyPath } from "@kartka/proto/images";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { imageUrl } from "@kartka/site/address";
import { ORIGIN } from "@kartka/site/hosts";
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
  verifyRootToken,
  verifyViewToken,
} from "../src/tokens/mac.ts";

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
    expect(await verifyOwnerToken(env.K_LINK, ID, FIXTURE.owner, BEFORE)).toEqual({
      kind: "owner",
      mid: MID,
      exp: EXP,
    });
    expect(await verifyContentToken(env.K_CONTENT, ID, REV, FIXTURE.content, BEFORE)).toEqual({
      kind: "content",
      rev: REV,
      exp: EXP,
    });
    expect(await verifyViewToken(env.K_VIEW, ID, FIXTURE.view, BEFORE)).toMatchObject({ kind: "view", exp: EXP });
    // A socket's roots (an owner token no longer stands in an address, item B2; it still opens /ws and /api).
    expect(await verifyRootToken(env.K_LINK, ID, FIXTURE.link)).toMatchObject({ kind: "link" });
    expect(await verifyRootToken(env.K_LINK, ID, FIXTURE.owner, BEFORE)).toMatchObject({ kind: "owner" });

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
  it("carry a MAC over the URL alone, so a URL signed for the old image host verifies under /img/ on the content host", async () => {
    expect(await imageMac(env.K_IMAGE, IMAGE_URL)).toBe(FIXTURE.imageMac);
    // The old host's path `/<mac>/<b64url>` is the current one without /img. No host serves the old shape any more
    // (item B1: there are no aliases); the content host answers it 404 (routing.test.ts).
    const now = parseImageProxyPath(`/img${LEGACY_IMAGE_PATH}`);
    expect(now).toEqual({ mac: FIXTURE.imageMac, url: IMAGE_URL });
    expect(await verifyImageMac(env.K_IMAGE, now!.url, now!.mac)).toBe(true);
    expect(imageUrl(FIXTURE.imageMac, IMAGE_URL)).toBe(`${ORIGIN.content}/img${LEGACY_IMAGE_PATH}`);
  });
});

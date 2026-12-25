// edge/share-links.ts (ARCHITECTURE 9.14, decision 120): the words of the share-link refusals and the row shape that MCP's
// link tools and the share panel's link request (routes/owner/links-api.ts) show. The rules themselves: test/domain/sharing.test.ts.
import type { ArtifactId, LinkId } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type LinkRow } from "../../src/contracts/artifact-rpc.ts";
import { shellUrl } from "@kartka/site/address";
import {
  EXPIRES_REASON,
  LEVEL_REASON,
  linkBody,
  linkInfo,
  linkUrl,
  PERSON_CONTROL_REASON,
  PERSON_REASON,
  PERSON_UTF16_REASON,
  WORKING_MAX_REASON,
} from "../../src/edge/share-links.ts";
import { EXPIRES_IN_MAX_S, EXPIRES_IN_MIN_S } from "../../src/domain/sharing.ts";
import { mintLinkToken } from "../../src/tokens/mac.ts";

const ID = "shr000000001" as ArtifactId;
const NOW = Date.parse("2026-12-23T12:00:00.250Z");

function row(over: Partial<LinkRow> = {}): LinkRow {
  return {
    id: "Ab3_x-Z9" as LinkId,
    person: "Alice",
    level: "view",
    expiresAt: null,
    revokedAt: null,
    createdAt: NOW - 1000,
    ...over,
  };
}

describe("share-links", () => {
  it("keeps the MCP reasons word for word", () => {
    expect(PERSON_REASON).toBe("1 to 64 characters");
    expect(LEVEL_REASON).toBe("view or data");
    expect(EXPIRES_REASON).toBe("between 60 and 31622400 seconds");
    expect(PERSON_CONTROL_REASON).toBe("no control, bidi, line break or invisible format characters (joiners pass)");
    expect(WORKING_MAX_REASON).toBe("at most 100 working links");
    expect(PERSON_UTF16_REASON).toBe("well-formed Unicode text (no lone surrogate)");
    expect([EXPIRES_IN_MIN_S, EXPIRES_IN_MAX_S]).toEqual([60, 366 * 24 * 60 * 60]);
  });

  it("linkBody: the link_list row, in key order, with a re-minted url only while the link works", async () => {
    const url = shellUrl(ID, await mintLinkToken(env.K_LINK, ID, "Ab3_x-Z9" as LinkId));
    expect(await linkUrl(env.K_LINK, ID, "Ab3_x-Z9" as LinkId)).toBe(url);
    const live = await linkBody(env.K_LINK, ID, row({ expiresAt: NOW + 3_600_000 }), NOW);
    expect(Object.keys(live)).toEqual(["link_id", "person", "level", "created_at", "expires_at", "url"]);
    expect(live).toEqual({
      link_id: "Ab3_x-Z9",
      person: "Alice",
      level: "view",
      created_at: "2026-12-23T11:59:59Z",
      expires_at: "2026-12-23T13:00:00Z",
      url,
    });
    const dead = await linkBody(env.K_LINK, ID, row({ revokedAt: NOW }), NOW);
    expect(Object.keys(dead)).toEqual(["link_id", "person", "level", "created_at", "revoked_at"]);
    const gone = await linkBody(env.K_LINK, ID, row({ expiresAt: NOW }), NOW);
    expect(Object.keys(gone)).toEqual(["link_id", "person", "level", "created_at", "expires_at"]);
    // linkInfo: the same row without a url, even while the link works (linkBody adds it).
    const { url: _url, ...rest } = live;
    expect(linkInfo(row({ expiresAt: NOW + 3_600_000 }))).toEqual(rest);
  });
});

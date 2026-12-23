import type { ArtifactId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import {
  CONTENT_TTL_S,
  EXP_MAX,
  MAC_LENGTH,
  OWNER_TTL_S,
  VIEW_TTL_S,
  base64url,
  FOLLOW_SEP,
  isPathTokenShape,
  mintContentToken,
  mintLinkToken,
  mintOwnerToken,
  mintViewToken,
  newArtifactId,
  newLinkId,
  newMemberId,
  parseRef,
  splitFollowToken,
  timingSafeEqual,
  tokenShape,
  verifyContentToken,
  verifyFollowToken,
  verifyLinkToken,
  verifyOwnerToken,
  verifyPathToken,
  verifySocketToken,
  verifyViewToken,
} from "../src/tokens.ts";
import { HOST, ORIGIN, setAliasesForTests } from "../src/hosts.ts";
import { FOLLOW_TOKEN_MAX } from "../src/contracts.ts";

const K = "k".repeat(32) + "-primary";
const K2 = "k".repeat(32) + "-other";
/** K_VIEW stands apart from K_LINK (4.7); tests that cross kinds use one key on both sides instead. */
const KV = "v".repeat(32) + "-view";
const A = "abc123def456" as ArtifactId;
const B = "zzz999yyy888" as ArtifactId;
const LINK = "Ab3_x-Z9" as LinkId;
const MID = "Mm0_q-77" as MemberId;
const NOW = 1_800_000_000;
const REV = "v1-abcdefgh" as Revision;
const REV2 = "v2-abcdefgh" as Revision;

// Flip one char of the MAC (the last field) to another valid base64url char.
function tamperMac(token: string): string {
  const i = token.length - 3;
  const c = token[i] === "A" ? "B" : "A";
  return token.slice(0, i) + c + token.slice(i + 1);
}

describe("link token", () => {
  it("round-trips", async () => {
    const t = await mintLinkToken(K, A, LINK);
    expect(t).toMatch(/^Ab3_x-Z9\.[A-Za-z0-9_-]{22}$/);
    expect(await verifyLinkToken(K, A, t)).toEqual({ kind: "link", linkId: LINK });
  });

  it("is deterministic, so a link can be shown again", async () => {
    expect(await mintLinkToken(K, A, LINK)).toBe(await mintLinkToken(K, A, LINK));
  });

  it("rejects wrong key, wrong artifact, tampering and junk", async () => {
    const t = await mintLinkToken(K, A, LINK);
    expect(await verifyLinkToken(K2, A, t)).toBeNull();
    expect(await verifyLinkToken(K, B, t)).toBeNull();
    expect(await verifyLinkToken(K, A, tamperMac(t))).toBeNull();
    expect(await verifyLinkToken(K, A, `Ab3_x-Z8.${t.split(".")[1]}`)).toBeNull();
    expect(await verifyLinkToken(K, A, `${t}=`)).toBeNull();
    expect(await verifyLinkToken(K, A, `${t}.x`)).toBeNull();
    expect(await verifyLinkToken(K, A, "")).toBeNull();
    expect(await verifyLinkToken(K, "../etc", t)).toBeNull();
  });

  it("rejects another spelling of the same MAC bits", async () => {
    // The last base64url char of 16 bytes carries 4 spare bits; only the canonical char is accepted.
    const t = await mintLinkToken(K, A, LINK);
    const last = t.at(-1) ?? "";
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const sibling = alphabet[(alphabet.indexOf(last) & ~3) | ((alphabet.indexOf(last) + 1) & 3)] ?? "";
    expect(sibling).not.toBe(last);
    expect(await verifyLinkToken(K, A, t.slice(0, -1) + sibling)).toBeNull();
  });
});

describe("owner token", () => {
  it("round-trips and carries its expiry", async () => {
    const { token, exp } = await mintOwnerToken(K, A, MID, NOW);
    expect(exp).toBe(NOW + OWNER_TTL_S);
    expect(token).toBe(`o${MID}.${exp}.${token.split(".")[2]}`);
    expect(await verifyOwnerToken(K, A, token, NOW)).toEqual({ kind: "owner", mid: MID, exp });
  });

  it("expires", async () => {
    const { token, exp } = await mintOwnerToken(K, A, MID, NOW);
    expect(await verifyOwnerToken(K, A, token, exp - 1)).not.toBeNull();
    expect(await verifyOwnerToken(K, A, token, exp)).toBeNull();
  });

  it("rejects wrong key, wrong artifact, tampering, a moved exp and a non-canonical exp", async () => {
    const { token, exp } = await mintOwnerToken(K, A, MID, NOW);
    const mac = token.split(".")[2];
    expect(await verifyOwnerToken(K2, A, token, NOW)).toBeNull();
    expect(await verifyOwnerToken(K, B, token, NOW)).toBeNull();
    expect(await verifyOwnerToken(K, A, tamperMac(token), NOW)).toBeNull();
    expect(await verifyOwnerToken(K, A, `o${MID}.${exp + 3600}.${mac}`, NOW)).toBeNull();
    expect(await verifyOwnerToken(K, A, `o${MID}.0${exp}.${mac}`, NOW)).toBeNull();
  });
});

describe("content token", () => {
  it("round-trips, expires and is bound to the artifact and key", async () => {
    const { token, exp } = await mintContentToken(K, A, REV, NOW);
    expect(exp).toBe(NOW + CONTENT_TTL_S);
    expect(token).toMatch(/^\d+\.[A-Za-z0-9_-]{22}$/);
    expect(await verifyContentToken(K, A, REV, token, NOW)).toEqual({ kind: "content", rev: REV, exp });
    expect(await verifyContentToken(K, A, REV, token, exp)).toBeNull();
    expect(await verifyContentToken(K2, A, REV, token, NOW)).toBeNull();
    expect(await verifyContentToken(K, B, REV, token, NOW)).toBeNull();
    expect(await verifyContentToken(K, A, REV, tamperMac(token), NOW)).toBeNull();
  });

  it("opens only the rev it was minted for, and keeps two fields", async () => {
    const a = await mintContentToken(K, A, REV, NOW);
    const b = await mintContentToken(K, A, REV2, NOW);
    expect(a.token).not.toBe(b.token);
    expect(await verifyContentToken(K, A, REV2, a.token, NOW)).toBeNull();
    expect(await verifyContentToken(K, A, REV, b.token, NOW)).toBeNull();
    expect(await verifyContentToken(K, A, REV2, b.token, NOW)).toMatchObject({ rev: REV2 });
    // The shell and tokenShape tell tokens apart by field count; the rev is signed, never carried.
    expect(a.token.split(".")).toHaveLength(2);
    expect(tokenShape(a.token)).toBe("content");
    // Not a revision: never verifies, never mints.
    expect(await verifyContentToken(K, A, "_f", a.token, NOW)).toBeNull();
    await expect(mintContentToken(K, A, "latest" as Revision, NOW)).rejects.toThrow(/revision/);
  });
});

describe("kind tags: no cross-verification under the same key", () => {
  it("owner and content MACs do not verify as each other", async () => {
    const owner = await mintOwnerToken(K, A, MID, NOW);
    const content = await mintContentToken(K, A, REV, NOW);
    const ownerMac = owner.token.split(".")[2];
    expect(await verifyContentToken(K, A, REV, `${owner.exp}.${ownerMac}`, NOW)).toBeNull();
    expect(await verifyOwnerToken(K, A, `o${MID}.${content.exp}.${content.token.split(".")[1]}`, NOW)).toBeNull();
  });
});

describe("path tokens", () => {
  it("accepts link and owner; rejects content and a view-session shape", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = await mintOwnerToken(K, A, MID, NOW);
    expect(await verifyPathToken(K, A, link, NOW)).toMatchObject({ kind: "link" });
    expect(await verifyPathToken(K, A, owner.token, NOW)).toMatchObject({ kind: "owner" });
    expect(await verifyPathToken(K, A, (await mintContentToken(K, A, REV, NOW)).token, NOW)).toBeNull();
    // A view session (`v<k><id>.<exp>.<mac>`, 4.7) never works in a URL path, even with a valid MAC.
    const view = `vm${MID}.${owner.exp}.${owner.token.split(".")[2]}`;
    expect(tokenShape(view)).toBe("view");
    expect(await verifyPathToken(K, A, view, NOW)).toBeNull();
  });

  it("isPathTokenShape: only link and owner shapes may stand in an address (the link shell and parseRef)", async () => {
    const view = (await mintViewToken(KV, A, { kind: "link", linkId: LINK }, NOW)).token;
    const content = (await mintContentToken(K, A, REV, NOW)).token;
    const shapes = [await mintLinkToken(K, A, LINK), (await mintOwnerToken(K, A, MID, NOW)).token, content, view, "x"].map(
      (t) => isPathTokenShape(tokenShape(t)),
    );
    expect(shapes).toEqual([true, true, false, false, false]);
  });

    it("treats a linkId that starts with o or v as a link", async () => {
    for (const id of ["oAbcdefg", "vmAbcdef", "vlAbcdef"]) {
      const t = await mintLinkToken(K, A, id as LinkId);
      expect(tokenShape(t)).toBe("link");
      expect(await verifyPathToken(K, A, t, NOW)).toEqual({ kind: "link", linkId: id });
    }
  });
});

describe("view session (4.7)", () => {
  it("round-trips for a member and for a link, ten minutes", async () => {
    expect(VIEW_TTL_S).toBe(600);
    const m = await mintViewToken(KV, A, { kind: "member", mid: MID }, NOW);
    expect(m.exp).toBe(NOW + VIEW_TTL_S);
    expect(m.token).toMatch(new RegExp(`^vm${MID}\\.${m.exp}\\.[A-Za-z0-9_-]{22}$`));
    expect(await verifyViewToken(KV, A, m.token, NOW)).toEqual({ kind: "view", subject: "member", mid: MID, exp: m.exp });
    const l = await mintViewToken(KV, A, { kind: "link", linkId: LINK }, NOW);
    expect(l.token).toMatch(new RegExp(`^vl${LINK}\\.${l.exp}\\.[A-Za-z0-9_-]{22}$`));
    expect(await verifyViewToken(KV, A, l.token, NOW)).toEqual({ kind: "view", subject: "link", linkId: LINK, exp: l.exp });
    expect(tokenShape(m.token)).toBe("view");
    expect(tokenShape(l.token)).toBe("view");
  });

  it("expires; refuses a wrong artifact, a wrong key, tampering, a moved exp and another subject", async () => {
    const { token, exp } = await mintViewToken(KV, A, { kind: "member", mid: MID }, NOW);
    const mac = token.split(".")[2];
    expect(await verifyViewToken(KV, A, token, exp - 1)).not.toBeNull();
    expect(await verifyViewToken(KV, A, token, exp)).toBeNull();
    expect(await verifyViewToken(KV, B, token, NOW)).toBeNull();
    expect(await verifyViewToken(K2, A, token, NOW)).toBeNull();
    expect(await verifyViewToken(KV, A, tamperMac(token), NOW)).toBeNull();
    expect(await verifyViewToken(KV, A, `vm${MID}.${exp + 600}.${mac}`, NOW)).toBeNull();
    expect(await verifyViewToken(KV, A, `vm${MID}.0${exp}.${mac}`, NOW)).toBeNull();
    // The same id as a link: k is signed, so a member session never passes as a link one.
    expect(await verifyViewToken(KV, A, `vl${MID}.${exp}.${mac}`, NOW)).toBeNull();
    expect(await verifyViewToken(KV, "../etc", token, NOW)).toBeNull();
  });

  it("a view MAC under K_LINK does not verify; owner and view tokens never verify as each other", async () => {
    // Minted with the link key: the socket check uses K_VIEW for every view-shaped token.
    const underLink = await mintViewToken(K, A, { kind: "member", mid: MID }, NOW);
    expect(await verifySocketToken({ link: K, view: KV }, A, underLink.token, NOW)).toBeNull();
    // Same key on both sides, so only the kind tag (o| vs v|) tells them apart.
    const owner = await mintOwnerToken(K, A, MID, NOW);
    const view = await mintViewToken(K, A, { kind: "member", mid: MID }, NOW, OWNER_TTL_S);
    expect(view.exp).toBe(owner.exp);
    const ownerMac = owner.token.split(".")[2];
    const viewMac = view.token.split(".")[2];
    expect(ownerMac).not.toBe(viewMac);
    expect(await verifyViewToken(K, A, `vm${MID}.${owner.exp}.${ownerMac}`, NOW)).toBeNull();
    expect(await verifyOwnerToken(K, A, `o${MID}.${view.exp}.${viewMac}`, NOW)).toBeNull();
    expect(await verifyViewToken(K, A, view.token, NOW)).not.toBeNull();
  });

  it("refuses to mint for a malformed subject id", async () => {
    await expect(mintViewToken(KV, A, { kind: "member", mid: "short" as MemberId }, NOW)).rejects.toThrow(/malformed/);
    await expect(mintViewToken(KV, A, { kind: "link", linkId: "has.dot1" as LinkId }, NOW)).rejects.toThrow(/malformed/);
    await expect(mintViewToken(KV, A, { kind: "link", linkId: LINK }, NOW * 1000)).rejects.toThrow(/milliseconds/);
  });
});

describe("socket tokens (/ws and /api)", () => {
  const keys = { link: K, view: KV };

  it("take link, owner and view tokens, each under its own key; never a content token", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = await mintOwnerToken(K, A, MID, NOW);
    const viewM = await mintViewToken(KV, A, { kind: "member", mid: MID }, NOW);
    const viewL = await mintViewToken(KV, A, { kind: "link", linkId: LINK }, NOW);
    expect(await verifySocketToken(keys, A, link, NOW)).toEqual({ kind: "link", linkId: LINK });
    expect(await verifySocketToken(keys, A, owner.token, NOW)).toEqual({ kind: "owner", mid: MID, exp: owner.exp });
    expect(await verifySocketToken(keys, A, viewM.token, NOW)).toEqual({ kind: "view", subject: "member", mid: MID, exp: viewM.exp });
    expect(await verifySocketToken(keys, A, viewL.token, NOW)).toEqual({ kind: "view", subject: "link", linkId: LINK, exp: viewL.exp });
    expect(await verifySocketToken(keys, A, (await mintContentToken(K, A, REV, NOW)).token, NOW)).toBeNull();
    expect(await verifySocketToken(keys, A, (await mintContentToken(KV, A, REV, NOW)).token, NOW)).toBeNull();
    // Expired, another artifact's, and the two keys swapped.
    expect(await verifySocketToken(keys, A, viewM.token, viewM.exp)).toBeNull();
    expect(await verifySocketToken(keys, B, viewL.token, NOW)).toBeNull();
    expect(await verifySocketToken({ link: KV, view: K }, A, viewL.token, NOW)).toBeNull();
    expect(await verifySocketToken({ link: KV, view: K }, A, link, NOW)).toBeNull();
  });

  it("verifyPathToken refuses a valid view session, under either key", async () => {
    for (const key of [K, KV]) {
      const { token } = await mintViewToken(key, A, { kind: "link", linkId: LINK }, NOW);
      expect(await verifyViewToken(key, A, token, NOW)).not.toBeNull();
      expect(await verifyPathToken(key, A, token, NOW)).toBeNull();
    }
  });

  it("a linkId that starts with vm or vl is a link in a two-field token", async () => {
    for (const id of ["vmAbcdef", "vlAbcdef"]) {
      const t = await mintLinkToken(K, A, id as LinkId);
      expect(tokenShape(t)).toBe("link");
      expect(await verifySocketToken(keys, A, t, NOW)).toEqual({ kind: "link", linkId: id });
    }
  });
});

describe("primitives", () => {
  it("timingSafeEqual", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "ab")).toBe(false);
  });

  it("base64url has no padding and the MAC is 22 chars", () => {
    expect(base64url(new Uint8Array(16).fill(255))).toBe("_____________________w");
    expect(base64url(new Uint8Array(16)).length).toBe(MAC_LENGTH);
  });

  it("refuses a short secret", async () => {
    await expect(mintLinkToken("short", A, LINK)).rejects.toThrow(/secret/);
  });

  it("re-exports the proto id generators", () => {
    expect(newArtifactId()).toMatch(/^[a-z0-9]{12}$/);
    expect(newLinkId()).toMatch(/^[A-Za-z0-9_-]{8}$/);
    expect(newMemberId()).toMatch(/^[A-Za-z0-9_-]{8}$/);
  });
});

describe("mint-time exp guard", () => {
  it("rejects a now given in milliseconds instead of minting a dead token", async () => {
    const ms = 1_800_000_000_000;
    await expect(mintOwnerToken(K, A, MID, ms)).rejects.toThrow(/milliseconds/);
    await expect(mintContentToken(K, A, REV, ms)).rejects.toThrow(/milliseconds/);
  });

  it("accepts the largest exp and verifies it", async () => {
    const { token, exp } = await mintContentToken(K, A, REV, EXP_MAX - 1, 1);
    expect(exp).toBe(EXP_MAX);
    expect(await verifyContentToken(K, A, REV, token, NOW)).toEqual({ kind: "content", rev: REV, exp });
  });

  it("verifiers treat a millisecond now as 'everything expired'", async () => {
    const { token } = await mintOwnerToken(K, A, MID, NOW);
    expect(await verifyOwnerToken(K, A, token, NOW * 1000)).toBeNull();
  });
});

describe("each id kind uses its own guard", () => {
  it("owner tokens check a member id", async () => {
    const { token } = await mintOwnerToken(K, A, MID, NOW);
    const [head, exp, mac] = token.split(".");
    expect(tokenShape(token)).toBe("owner");
    expect(tokenShape(`${head}x.${exp}.${mac}`)).toBeNull();
    expect(await verifyOwnerToken(K, A, `${head}x.${exp}.${mac}`, NOW)).toBeNull();
  });
});

describe("parseRef", () => {
  it("parses every accepted form", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = (await mintOwnerToken(K, A, MID, NOW)).token;

    expect(parseRef(A)).toEqual({ kind: "id", id: A });
    expect(parseRef(`  ${A}\n`)).toEqual({ kind: "id", id: A });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/`)).toEqual({
      kind: "link",
      id: A,
      token: link,
      tokenKind: "link",
    });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}`)).toMatchObject({ kind: "link", token: link });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/data.json?since=4`)).toMatchObject({ kind: "link" });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/index.md`)).toEqual({ kind: "link", id: A, token: link, tokenKind: "link" });
    expect(parseRef(`${ORIGIN.shell}/${A}/${owner}/index.md?part=data`)).toMatchObject({ kind: "link", tokenKind: "owner" });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/#x`)).toMatchObject({ kind: "link" });
    expect(parseRef(`https://${HOST.shell.toUpperCase()}/${A}/${owner}/`)).toMatchObject({ kind: "link", tokenKind: "owner" });
    expect(parseRef(`${ORIGIN.shell}/open/${A}`)).toEqual({ kind: "open", id: A });
    expect(parseRef(`${ORIGIN.shell}/open/${A}/`)).toEqual({ kind: "open", id: A });
  });

  it("takes /open/<id> on an mcp alias host (old open_url values), and nothing else there or on an images alias", () => {
    expect(parseRef(`https://mcp.kartka-old.example.net/open/${A}`)).toBeNull();
    setAliasesForTests({ "mcp.kartka-old.example.net": "mcp", "img.kartka-old.example.net": "images" });
    try {
      expect(parseRef(`https://mcp.kartka-old.example.net/open/${A}`)).toEqual({ kind: "open", id: A });
      expect(parseRef(`https://MCP.kartka-old.example.net/open/${A}/`)).toEqual({ kind: "open", id: A });
      for (const bad of [
        `https://mcp.kartka-old.example.net/${A}/${"Ab3_x-Z9"}.${"A".repeat(22)}/`,
        `https://mcp.kartka-old.example.net/open/NOTANID`,
        `https://mcp.kartka-old.example.net/mcp`,
        `https://img.kartka-old.example.net/open/${A}`,
      ]) {
        expect(parseRef(bad), bad).toBeNull();
      }
    } finally {
      setAliasesForTests(null);
    }
  });

  it("rejects everything else", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const content = (await mintContentToken(K, A, REV, NOW)).token;
    // The shape M4's chat viewer session will have (9.7): not a ref today.
    const view = `vm${MID}.${NOW + 600}.${"A".repeat(22)}`;
    for (const bad of [
      "",
      "ABC123DEF456",
      "abc123def45",
      `http://${HOST.shell}/${A}/${link}/`,
      `https://evil.example/${A}/${link}/`,
      `${ORIGIN.shell}.evil.example/${A}/${link}/`,
      `${ORIGIN.content}/${A}/${content}/index.html`,
      `${ORIGIN.shell}:8443/${A}/${link}/`,
      `https://user@${HOST.shell}/${A}/${link}/`,
      `${ORIGIN.shell}/${A}/`,
      `${ORIGIN.shell}/${A}/${link}/index.html`,
      `${ORIGIN.shell}/${A}/${link}/index.md/x`,
      `${ORIGIN.shell}/${A}/${link}/data.json/x`,
      `${ORIGIN.shell}/${A}/${content}/`,
      `${ORIGIN.shell}/${A}/${view}/`,
      `${ORIGIN.shell}//${A}/${link}/`,
      `${ORIGIN.shell}/ws/${A}`,
      `${ORIGIN.shell}/open/NOTANID`,
      `${ORIGIN.shell}/mcp`,
      `${ORIGIN.shell}/invite/${A}/garbage`,
      // Invites are gone (members are added by email); such a URL is no ref.
      `${ORIGIN.shell}/invite/${A}/${link}`,
      "javascript:alert(1)",
    ]) {
      expect(parseRef(bad), bad).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Follow tokens (ARCHITECTURE 4.11 item 4): `<A>~<root>` in the path of card B, the root a link or owner token of A.

describe("follow token", () => {
  it("has its own shape; every old shape stays as it was", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = (await mintOwnerToken(K, A, MID, NOW)).token;
    expect(FOLLOW_SEP).toBe("~");
    expect(tokenShape(`${A}~${link}`)).toBe("follow");
    expect(tokenShape(`${A}~${owner}`)).toBe("follow");
    expect(isPathTokenShape(tokenShape(`${A}~${link}`))).toBe(true);
    // The old kinds hold no `~`, so their shapes and checks do not change.
    expect([tokenShape(link), tokenShape(owner)]).toEqual(["link", "owner"]);
    expect(await verifyPathToken(K, A, `${A}~${link}`, NOW)).toBeNull();
    expect(await verifySocketToken({ link: K, view: KV }, B, `${A}~${link}`, NOW)).toBeNull();
  });

  it("splitFollowToken: one `~` after a 12-character id, then a link or owner root; nothing else", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = (await mintOwnerToken(K, A, MID, NOW)).token;
    const content = (await mintContentToken(K, A, REV, NOW)).token;
    const view = (await mintViewToken(KV, A, { kind: "link", linkId: LINK }, NOW)).token;
    expect(splitFollowToken(`${A}~${link}`)).toEqual({ from: A, root: link, rootKind: "link" });
    expect(splitFollowToken(`${A}~${owner}`)).toEqual({ from: A, root: owner, rootKind: "owner" });
    for (const bad of [
      link,
      `${A}~`,
      `~${link}`,
      `${A}~~${link}`,
      // A follow token inside a follow token: one hop only.
      `${B}~${A}~${link}`,
      `${A}~${content}`,
      `${A}~${view}`,
      `${A}~x`,
      `${A.toUpperCase()}~${link}`,
      `${A.slice(1)}~${link}`,
      `${A}x~${link}`,
      `${A}%7E${link}`,
      `${A}~${link}~`,
      ` ${A}~${link}`,
    ]) {
      expect(splitFollowToken(bad), bad).toBeNull();
      expect(tokenShape(bad), bad).not.toBe("follow");
    }
  });

  it("is 44 characters with a link root and 47 to 57 with an owner root (FOLLOW_TOKEN_MAX)", async () => {
    const link = `${A}~${await mintLinkToken(K, A, LINK)}`;
    expect(link.length).toBe(44);
    const shortest = `${A}~o${MID}.1.${"A".repeat(22)}`;
    const longest = `${A}~o${MID}.${"9".repeat(11)}.${"A".repeat(22)}`;
    expect([shortest.length, longest.length]).toEqual([47, FOLLOW_TOKEN_MAX]);
    expect(FOLLOW_TOKEN_MAX).toBe(57);
    expect(tokenShape(shortest)).toBe("follow");
    expect(tokenShape(longest)).toBe("follow");
    // One more digit in exp: 58 characters, no token.
    expect(tokenShape(`${A}~o${MID}.${"9".repeat(12)}.${"A".repeat(22)}`)).toBeNull();
    expect(tokenShape(`${A}~${"A".repeat(200)}`)).toBeNull();
  });

  it("verifyFollowToken: the root's MAC for A, an owner root's exp, and A different from the path's card", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = await mintOwnerToken(K, A, MID, NOW);
    const C = "ccc111ccc222" as ArtifactId;
    expect(await verifyFollowToken(K, B, `${A}~${link}`, NOW)).toEqual({ from: A, root: { kind: "link", linkId: LINK } });
    expect(await verifyFollowToken(K, B, `${A}~${owner.token}`, NOW)).toEqual({
      from: A,
      root: { kind: "owner", mid: MID, exp: owner.exp },
    });
    // An owner root past its exp.
    expect(await verifyFollowToken(K, B, `${A}~${owner.token}`, owner.exp)).toBeNull();
    // A MAC made for B (the path's card) or for another card C, under A's id.
    expect(await verifyFollowToken(K, B, `${A}~${await mintLinkToken(K, B, LINK)}`, NOW)).toBeNull();
    expect(await verifyFollowToken(K, B, `${A}~${await mintLinkToken(K, C, LINK)}`, NOW)).toBeNull();
    // Another key, A = B, a bad path id, a nested token.
    expect(await verifyFollowToken(K2, B, `${A}~${link}`, NOW)).toBeNull();
    expect(await verifyFollowToken(K, A, `${A}~${link}`, NOW)).toBeNull();
    expect(await verifyFollowToken(K, "NOTANID", `${A}~${link}`, NOW)).toBeNull();
    expect(await verifyFollowToken(K, C, `${B}~${A}~${link}`, NOW)).toBeNull();
  });

  it("parseRef: a follow URL is its own kind, with data.json and index.md; A = B is no ref", async () => {
    const link = await mintLinkToken(K, A, LINK);
    const owner = (await mintOwnerToken(K, A, MID, NOW)).token;
    const token = `${A}~${link}`;
    expect(parseRef(`${ORIGIN.shell}/${B}/${token}/`)).toEqual({ kind: "follow", id: B, from: A, token, root: link, tokenKind: "link" });
    expect(parseRef(`${ORIGIN.shell}/${B}/${token}/data.json?since=3`)).toMatchObject({ kind: "follow", id: B, from: A });
    expect(parseRef(`${ORIGIN.shell}/${B}/${A}~${owner}/index.md`)).toMatchObject({ kind: "follow", tokenKind: "owner", root: owner });
    for (const bad of [
      `${ORIGIN.shell}/${A}/${token}/`,
      `${ORIGIN.shell}/${B}/${B}~${A}~${link}/`,
      `${ORIGIN.shell}/${B}/${A}%7E${link}/`,
      `${ORIGIN.shell}/${B}/${token}/index.html`,
    ]) {
      expect(parseRef(bad), bad).toBeNull();
    }
    // The old forms parse exactly as before.
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/`)).toEqual({ kind: "link", id: A, token: link, tokenKind: "link" });
  });
});

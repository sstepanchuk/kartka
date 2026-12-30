// site address.ts: a `ref` (ARCHITECTURE 7) and the owner's address (decision 118) on this checkout's hosts
// (src/generated/hosts.gen.ts). parseRef reads tokens by shape alone, so the tokens here are built by hand, with a MAC
// of the right shape and no key; that a link or owner token verifies is core's (apps/core/test/tokens/mac.test.ts). The
// P0.7 oracle runs parseRef and the owner addresses against the release's copies.
import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import {
  contentFileUrl,
  contentUrl,
  followUrl,
  formatAddress,
  imageUrl,
  isOpenUrl,
  openUrl,
  ownerAddress,
  parseAddress,
  parseOwnerAddress,
  parseRef,
  shellUrl,
  type Address,
} from "@kartka/site/address";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { describe, expect, it } from "vitest";

const A = "abc123def456" as ArtifactId;
const B = "zzz999yyy888" as ArtifactId;
const LINK = "Ab3_x-Z9";
const MID = "Mm0_q-77";
const NOW = 1_800_000_000;
const MAC = "AbcdEfgh_ijkl-MNOPqr12";

/** A link token's shape (`<link id>.<mac>`), an owner token's (`o<member id>.<exp>.<mac>`), a content token's. */
const link = `${LINK}.${MAC}`;
const owner = `o${MID}.${NOW + 3600}.${MAC}`;
const content = `${NOW + 600}.${MAC}`;

describe("parseRef", () => {
  it("parses every accepted form", () => {
    expect(parseRef(A)).toEqual({ kind: "id", id: A });
    expect(parseRef(`  ${A}\n`)).toEqual({ kind: "id", id: A });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/`)).toEqual({ kind: "link", id: A, token: link });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}`)).toMatchObject({ kind: "link", token: link });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/data.json?since=4`)).toMatchObject({ kind: "link" });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/index.md`)).toEqual({ kind: "link", id: A, token: link });
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/#x`)).toMatchObject({ kind: "link" });
    expect(parseRef(`${ORIGIN.shell}/open/${A}`)).toEqual({ kind: "open", id: A });
    expect(parseRef(`${ORIGIN.shell}/open/${A}/`)).toEqual({ kind: "open", id: A });
    // An owner address through another card (decision 118): the card in the path, as its member; MCP never follows.
    expect(parseRef(`${ORIGIN.shell}/open/${A}?via=${"b".repeat(12)}#row`)).toEqual({ kind: "open", id: A });
  });

  it("an owner-token URL of before decision 118 is the bare page id: its token is never read (item B2)", () => {
    const shaped = `o${MID}.1.${"A".repeat(22)}`;
    for (const token of [owner, shaped]) {
      for (const tail of ["", "data.json", "index.md?part=data", "#x"]) {
        expect(parseRef(`${ORIGIN.shell}/${A}/${token}/${tail}`), tail).toEqual({ kind: "id", id: A });
      }
      expect(parseRef(`https://${HOST.shell.toUpperCase()}/${A}/${token}`)).toEqual({ kind: "id", id: A });
      // Through another card: the card in the path, as the old 302 to /open/<B>?via=<A> named it.
      expect(parseRef(`${ORIGIN.shell}/${B}/${A}~${token}/`)).toEqual({ kind: "id", id: B });
      expect(parseRef(`${ORIGIN.shell}/${B}/${A}~${token}/index.md`)).toEqual({ kind: "id", id: B });
      // A follow never names its own path's card, whatever its root.
      expect(parseRef(`${ORIGIN.shell}/${A}/${A}~${token}/`)).toBeNull();
    }
  });

  it("takes refs on the domain only: an old alias host is not kartka (item B1: there are no aliases)", () => {
    for (const bad of [
      `https://mcp.kartka-old.example.net/open/${A}`,
      `https://MCP.kartka-old.example.net/open/${A}/`,
      `https://img.kartka-old.example.net/open/${A}`,
      `https://${HOST.shell}:8443/open/${A}`,
    ]) {
      expect(parseRef(bad), bad).toBeNull();
      expect(isOpenUrl(bad, A), bad).toBe(false);
    }
    expect(isOpenUrl(openUrl(A), A)).toBe(true);
  });

  it("rejects everything else", () => {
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

  it("a card address is the card, and a link with a place is the link (decision 128)", () => {
    for (const u of [`/${A}`, `/${A}/`, `/vidpustky-${A}`, `/vidpustky-${A}/answers/week-2?via=${B}`])
      expect(parseRef(`${ORIGIN.shell}${u}`), u).toEqual({ kind: "open", id: A });
    for (const place of ["index.html", "answers/week-2", "index.md/x", "data.json/x"])
      expect(parseRef(`${ORIGIN.shell}/${A}/${link}/${place}`), place).toEqual({ kind: "link", id: A, token: link });
  });
});

describe("parseRef through a follow token (ARCHITECTURE 4.11 item 4)", () => {
  it("parseRef: a follow URL with a link root is its own kind, with data.json and index.md; A = B is no ref", () => {
    const token = `${A}~${link}`;
    expect(parseRef(`${ORIGIN.shell}/${B}/${token}/`)).toEqual({ kind: "follow", id: B, from: A, token, root: link });
    expect(parseRef(`${ORIGIN.shell}/${B}/${token}/data.json?since=3`)).toMatchObject({
      kind: "follow",
      id: B,
      from: A,
    });
    for (const bad of [
      `${ORIGIN.shell}/${A}/${token}/`,
      `${ORIGIN.shell}/${B}/${B}~${A}~${link}/`,
      `${ORIGIN.shell}/${B}/${A}%7E${link}/`,
    ]) {
      expect(parseRef(bad), bad).toBeNull();
    }
    // A place after the follow token keeps the follow (decision 128).
    expect(parseRef(`${ORIGIN.shell}/${B}/${token}/index.html`)).toMatchObject({ kind: "follow", id: B, from: A });
    // The old forms parse exactly as before.
    expect(parseRef(`${ORIGIN.shell}/${A}/${link}/`)).toEqual({ kind: "link", id: A, token: link });
  });
});

describe("followUrl (ARCHITECTURE 4.11, 9.10 step 11)", () => {
  const T = "lnkAAAAAAAAAAAAAAAAAAAA.bbbbbbbbbbbbbbbbbbbbbb";

  it("B's path with the follow token <A>~<token>; A's own URL when the target is A", () => {
    expect(followUrl(B, A, T)).toBe(`${ORIGIN.shell}/${B}/${A}~${T}/`);
    expect(followUrl(A, A, T)).toBe(`${ORIGIN.shell}/${A}/${T}/`);
  });
});

describe("owner addresses (decision 118)", () => {
  const A = "aaaaaaaaaaaa" as ArtifactId;
  const B = "bbbbbbbbbbbb" as ArtifactId;

  it("builds /open/<id> and /open/<id>?via=<A>, and parses them back", () => {
    expect(ownerAddress(B)).toBe(`/open/${B}`);
    expect(ownerAddress(B, A)).toBe(`/open/${B}?via=${A}`);
    expect(openUrl(B, A)).toBe(`${ORIGIN.shell}/open/${B}?via=${A}`);
    expect(parseOwnerAddress(`/open/${B}`, "")).toEqual({ id: B });
    expect(parseOwnerAddress(`/open/${B}`, `?via=${A}`)).toEqual({ id: B, via: A });
    // Other parameters are ignored, wherever they stand.
    expect(parseOwnerAddress(`/open/${B}`, `?fbclid=1&via=${A}&utm=x`)).toEqual({ id: B, via: A });
    expect(parseOwnerAddress(`/open/${B}`, "?fbclid=1")).toEqual({ id: B });
  });

  it("refuses every other form", () => {
    for (const [path, search] of [
      [`/open/${B}/`, ""],
      [`/open/${B}/x`, ""],
      [`/open`, ""],
      [`//open/${B}`, ""],
      [`/OPEN/${B}`, ""],
      [`/open/NOT-AN-ID`, ""],
      [`/${B}/open`, ""],
      [`/open/${B}`, `?via=${B}`],
      [`/open/${B}`, `?via=${A}&via=${A}`],
      [`/open/${B}`, "?via="],
      [`/open/${B}`, "?via=x"],
      [`/open/${B}`, `?via=${A.toUpperCase()}`],
    ] as const) {
      expect(parseOwnerAddress(path, search), `${path}${search}`).toBeNull();
    }
  });
});

describe("the Address model (U5): parseAddress and formatAddress", () => {
  const REV = "v7-abcdefgh" as Revision;
  const FILE = "0123456789abcdef" as FileId;
  const follow = `${B}~${link}`;
  const every: readonly Address[] = [
    { kind: "page", id: A, token: link, file: "" },
    { kind: "page", id: A, token: follow, file: "data.json" },
    { kind: "page", id: B, token: owner, file: "index.md" },
    { kind: "open", id: A },
    { kind: "open", id: A, via: B },
    { kind: "ws", id: A },
    { kind: "api", id: B },
    { kind: "up", token: "c0ffee" },
    { kind: "content", id: A, ct: content, rev: REV, path: "index.html" },
    { kind: "content", id: A, ct: content, rev: REV, path: "" },
    { kind: "file", id: B, ct: content, rev: REV, fileId: FILE },
    { kind: "image", mac: MAC, url: "https://example.org/a.png?x=1" },
  ];

  it("reads back every kind it writes: parseAddress(formatAddress(a)) is a", () => {
    for (const a of every) expect(parseAddress(formatAddress(a)), formatAddress(a)).toEqual(a);
  });

  it("writes the views' own URLs", () => {
    expect(formatAddress({ kind: "page", id: A, token: link, file: "" })).toBe(shellUrl(A, link));
    expect(formatAddress({ kind: "open", id: A, via: B })).toBe(openUrl(A, B));
    expect(formatAddress({ kind: "content", id: A, ct: content, rev: REV, path: "a/b.css" })).toBe(
      contentUrl(A, content, REV, "a/b.css"),
    );
    expect(formatAddress({ kind: "file", id: A, ct: content, rev: REV, fileId: FILE })).toBe(
      contentFileUrl(A, content, REV, FILE),
    );
    expect(formatAddress({ kind: "image", mac: MAC, url: "https://example.org/" })).toBe(
      imageUrl(MAC, "https://example.org/"),
    );
  });

  it("leaves out the fragment and the query, but an owner address's via", () => {
    expect(parseAddress(`${ORIGIN.shell}/${A}/${link}/data.json?since=4#x`)).toEqual({
      kind: "page",
      id: A,
      token: link,
      file: "data.json",
    });
    expect(parseAddress(`${ORIGIN.shell}/open/${A}?fbclid=1&via=${B}#row`)).toEqual({ kind: "open", id: A, via: B });
    expect(parseAddress(`https://${HOST.shell.toUpperCase()}/ws/${A}`)).toEqual({ kind: "ws", id: A });
  });

  it("takes only https on the two hosts, with no user, password or port", () => {
    for (const bad of [
      `http://${HOST.shell}/ws/${A}`,
      `https://user@${HOST.shell}/ws/${A}`,
      `https://${HOST.shell}:8443/ws/${A}`,
      `https://${HOST.shell}./ws/${A}`,
      `https://evil.example/ws/${A}`,
      `wss://${HOST.shell}/ws/${A}`,
      `${ORIGIN.content}/ws/${A}`,
      `${ORIGIN.content}/img/short/aGk`,
      `${ORIGIN.shell}/mcp`,
      "not a url",
      A,
    ]) {
      expect(parseAddress(bad), bad).toBeNull();
    }
  });
});

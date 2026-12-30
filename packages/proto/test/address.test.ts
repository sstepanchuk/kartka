// proto address.ts, the token grammar by shape alone: tokens built by hand here, with a MAC of the right shape and no
// key. That a MAC of one kind never verifies as another, and the round trips through minting, are core's
// (apps/core/test/tokens/mac.test.ts); the P0.7 oracle runs this grammar against the release's copy.
import {
  EXP_MAX,
  EXP_RE,
  FOLLOW_SEP,
  FOLLOW_TOKEN_MAX,
  isPathTokenShape,
  MAC_RE,
  openPathOf,
  pagePath,
  pagePathOf,
  PATH_TOKEN_RE,
  pathOf,
  shellPath,
  shellRoute,
  splitFollowToken,
  tokenShape,
  viaOf,
} from "@kartka/proto/address";
import { describe, expect, it } from "vitest";

const A = "abc123def456";
const B = "zzz999yyy888";
const LINK = "Ab3_x-Z9";
const MID = "Mm0_q-77";
const MAC = "AbcdEfgh_ijkl-MNOPqr12";
const EXP = "1800000000";

const link = `${LINK}.${MAC}`;
const owner = `o${MID}.${EXP}.${MAC}`;
const content = `${EXP}.${MAC}`;
const viewMember = `vm${MID}.${EXP}.${MAC}`;
const viewLink = `vl${LINK}.${EXP}.${MAC}`;

describe("tokenShape", () => {
  it("tells each kind by its field count and field shapes", () => {
    expect(MAC_RE.test(MAC)).toBe(true);
    expect([link, owner, content, viewMember, viewLink, `${A}~${link}`, `${A}~${owner}`].map(tokenShape)).toEqual([
      "link",
      "owner",
      "content",
      "view",
      "view",
      "follow",
      "follow",
    ]);
  });

  it("refuses a field of another shape: the MAC, the exp's one spelling, the ids, extra fields", () => {
    for (const bad of [
      "",
      `${LINK}.${MAC.slice(1)}`,
      `${LINK}.${MAC}x`,
      `${LINK}.${MAC.replace("_", "=")}`,
      `${LINK}x.${MAC}`,
      `0${EXP}.${MAC}`,
      `${"9".repeat(12)}.${MAC}`,
      `o${MID}.0${EXP}.${MAC}`,
      `o${MID}x.${EXP}.${MAC}`,
      `x${MID}.${EXP}.${MAC}`,
      `vx${MID}.${EXP}.${MAC}`,
      `${owner}.x`,
      `${link}.`,
    ]) {
      expect(tokenShape(bad), bad).toBeNull();
    }
  });

  it("an exp has at most 11 digits and no leading zero, matching EXP_MAX", () => {
    expect(EXP_RE.test(String(EXP_MAX))).toBe(true);
    expect(EXP_RE.test(String(EXP_MAX + 1))).toBe(false);
    for (const bad of ["0", "01", "-1", "1.5", "1e9", " 1"]) expect(EXP_RE.test(bad), bad).toBe(false);
  });

  it("an address takes a link, owner or follow shape only", () => {
    expect([link, owner, `${A}~${link}`].map((t) => isPathTokenShape(tokenShape(t)))).toEqual([true, true, true]);
    expect([content, viewMember, viewLink, "x"].map((t) => isPathTokenShape(tokenShape(t)))).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("splitFollowToken", () => {
  it("one `~` after a 12-character id, then a link or owner root; nothing else", () => {
    expect(FOLLOW_SEP).toBe("~");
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
      `${A}~${viewMember}`,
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

  it("is 44 characters with a link root and 47 to FOLLOW_TOKEN_MAX with an owner root", () => {
    expect(`${A}~${link}`.length).toBe(44);
    const shortest = `${A}~o${MID}.1.${MAC}`;
    const longest = `${A}~o${MID}.${"9".repeat(11)}.${MAC}`;
    expect([shortest, longest].map(tokenShape)).toEqual(["follow", "follow"]);
    expect([shortest.length, longest.length]).toEqual([47, FOLLOW_TOKEN_MAX]);
  });
});

describe("the shell host's paths (U5): shellRoute, shellPath, pathOf", () => {
  const segs = (path: string): string[] => path.split("/").slice(1);
  const follow = `${A}~${link}`;

  it("names each route by its shape, as the router dispatches", () => {
    for (const [path, kind] of [
      [`/${A}/${link}/`, "page"],
      [`/${A}/${link}`, "page"],
      [`/${A}/${follow}/`, "page"],
      [`/${A}/${owner}/`, "page"],
      // The router takes any token of the alphabet on the shell page: the page refuses a content token itself.
      [`/${A}/${content}/`, "page"],
      [`/x/y/data.json`, "page"],
      [`/x/y/index.md`, "page"],
      [`/api/x/data.json`, "page"],
      [`/open/x`, "open"],
      [`/ws/x`, "ws"],
      [`/ws/`, "ws"],
      [`/up/x`, "up"],
      [`/api/x/files`, "api"],
      // A place after the token (decision 128); an empty or a refused one opens the page at its start.
      [`/${A}/${link}/x`, "page"],
      [`/${A}/${link}//`, "page"],
      [`/${A}/${link}/data.json/`, "page"],
      // A signed-in address (decision 128): a key, a slug and a place; a word after a bare id is a place.
      [`/${A}`, "card"],
      [`/${A}/`, "card"],
      [`/${A}//`, "card"],
      [`/slug-${A}/answers/week-2`, "card"],
      [`/${A}/a%7Eb/`, "card"],
      [`/${A}/${"a".repeat(201)}/`, "card"],
    ] as const) {
      expect(shellRoute(segs(path)), path).toBe(kind);
    }
    for (const path of [
      "/",
      "/shell.js",
      "/mcp",
      "/open",
      `/x/${link}/`,
      `/-${A}`,
      `/${A}-`,
      `/ws/x/`,
      `/open/x/`,
      `/api/x/files/`,
      `/${A}/index.md`,
      `/slug-${A}/data.json`,
    ]) {
      expect(shellRoute(segs(path)), path).toBeNull();
    }
  });

  it("one page grammar: a page route is pagePath's, but data.json and index.md, which the router takes by name", () => {
    const paths = [
      `/${A}/${link}/`,
      `/${A}/${link}`,
      `/${A}/${follow}/data.json`,
      `/x/y/data.json`,
      `/x/y/index.md`,
      `/${A}/a b/`,
      `/${A}//`,
    ];
    for (const path of [...paths, `/${A}/${link}/x`, `/${A}/${"a".repeat(201)}/`, `/open/${A}`, `/s-${A}/x/index.md`]) {
      const s = segs(path);
      const byName = s.length === 3 && (s[2] === "data.json" || s[2] === "index.md");
      expect(shellRoute(s) === "page", path).toBe(byName || pagePath(s) !== null);
    }
  });

  it("viaOf: none, one other card, or refused; the formatters write what the parsers read", () => {
    expect([viaOf(A as never, ""), viaOf(A as never, "?utm=1"), viaOf(A as never, `?x=1&via=${B}`)]).toEqual([
      undefined,
      undefined,
      B,
    ]);
    for (const q of [`?via=${A}`, `?via=${B}&via=${B}`, "?via=", "?via=NOT-AN-ID"])
      expect(viaOf(A as never, q), q).toBeNull();
    expect([pagePathOf(A as never, link), pagePathOf(A as never, link, "index.md")]).toEqual([
      `/${A}/${link}/`,
      `/${A}/${link}/index.md`,
    ]);
    expect([openPathOf(A as never), openPathOf(B as never, A as never)]).toEqual([`/open/${A}`, `/open/${B}?via=${A}`]);
  });

  it("checks the parts: ids, the card token's alphabet, at most one via", () => {
    expect(shellPath(segs(`/${A}/${link}/`), "")).toEqual({ kind: "page", id: A, token: link, file: "" });
    expect(shellPath(segs(`/${A}/${link}`), "?x=1")).toEqual({ kind: "page", id: A, token: link, file: "" });
    expect(shellPath(segs(`/${B}/${follow}/data.json`), "?since=3")).toEqual({
      kind: "page",
      id: B,
      token: follow,
      file: "data.json",
    });
    expect(shellPath(segs(`/${A}/${link}/index.md`), "")).toEqual({
      kind: "page",
      id: A,
      token: link,
      file: "index.md",
    });
    expect(shellPath(segs(`/open/${A}`), "")).toEqual({ kind: "open", id: A });
    expect(shellPath(segs(`/open/${B}`), `?utm=1&via=${A}`)).toEqual({ kind: "open", id: B, via: A });
    expect(shellPath(segs(`/ws/${A}`), "")).toEqual({ kind: "ws", id: A });
    expect(shellPath(segs(`/api/${A}/files`), "")).toEqual({ kind: "api", id: A });
    expect(shellPath(segs(`/up/xyz`), "")).toEqual({ kind: "up", token: "xyz" });
    for (const [path, search] of [
      [`/x/y/data.json`, ""],
      [`/${A}/a b/index.md`, ""],
      [`/${A}//data.json`, ""],
      [`/open/NOT-AN-ID`, ""],
      [`/open/${A}`, `?via=${A}`],
      [`/open/${A}`, `?via=${B}&via=${B}`],
      [`/open/${A}`, `?via=`],
      [`/ws/x`, ""],
      [`/ws/`, ""],
      [`/api/x/files`, ""],
      [`/up/`, ""],
    ] as const) {
      expect(shellPath(segs(path), search), `${path}${search}`).toBeNull();
    }
  });

  it("writes the canonical path, which shellPath reads back as the same route", () => {
    const routes = [
      { kind: "page", id: A, token: link, file: "" },
      { kind: "page", id: B, token: follow, file: "data.json" },
      { kind: "page", id: A, token: owner, file: "index.md" },
      { kind: "open", id: A },
      { kind: "open", id: B, via: A },
      { kind: "ws", id: A },
      { kind: "api", id: B },
      { kind: "up", token: "Zz_9-x" },
    ] as const;
    for (const r of routes) {
      const path = pathOf(r as never);
      const [p, q = ""] = path.split("?");
      expect(shellPath(segs(p!), q === "" ? "" : `?${q}`), path).toEqual(r);
    }
    expect(pathOf({ kind: "page", id: A as never, token: link, file: "" })).toBe(`/${A}/${link}/`);
    expect(pathOf({ kind: "open", id: B as never, via: A as never })).toBe(`/open/${B}?via=${A}`);
  });

  it("every token of an address shape fits PATH_TOKEN_RE, the longest follow token too", () => {
    const longest = `${A}~o${MID}.99999999999.${MAC}`;
    expect(longest.length).toBe(FOLLOW_TOKEN_MAX);
    for (const t of [link, owner, follow, longest]) {
      expect(isPathTokenShape(tokenShape(t)), t).toBe(true);
      expect(PATH_TOKEN_RE.test(t), t).toBe(true);
    }
  });
});

// Pure helpers of the browser shell (src/paths.ts). Moved here from the Worker's tests when the Worker went to
// apps/core (decision Q93): the address bar and the socket's subprotocols are browser concerns. The share panel's link
// client (src/share/links.ts) has its tests in share.test.ts and, through the real route, in core's
// routes/owner/links-api.test.ts.
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import {
  baseOf,
  parseCardLocation,
  parseLocation,
  placeHash,
  placeHashAt,
  placeUrl,
  signInPath,
  socketProtocols,
  withSlug,
} from "../../src/paths.ts";
import { cardPath as protoCardPath, pagePath } from "@kartka/proto/address";

const ID = "abc123def456" as ArtifactId;
const A = "zzz000000001" as ArtifactId;
const FAKE_LINK = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";
const FAKE_OWNER = "oAb3_x-Z9.1900000000.AAAAAAAAAAAAAAAAAAAAAA";

describe("shell helpers", () => {
  it("parseLocation", () => {
    expect(parseLocation(`/${ID}/${FAKE_LINK}/`)).toEqual({ id: ID, token: FAKE_LINK });
    expect(parseLocation(`/${ID}/${FAKE_LINK}`)).toEqual({ id: ID, token: FAKE_LINK });
    expect(parseLocation(`/`)).toBeNull();
    expect(parseLocation(`/ws/${ID}`)).toBeNull();
    // A follow token through a link is a path token.
    expect(parseLocation(`/${ID}/${A}~${FAKE_LINK}/`)).toEqual({ id: ID, token: `${A}~${FAKE_LINK}` });
  });

  it("parseLocation: a token outside the path alphabet is no card, as the router serves no shell page there (U5)", () => {
    expect(parseLocation(`/${ID}/${"A".repeat(198)}.A/`)).toEqual({ id: ID, token: `${"A".repeat(198)}.A` });
    // A segment that is not near a token is a place of the signed-in address (decision 128), not a link.
    expect(parseLocation(`/${ID}/${"A".repeat(200)}/`)).toBeNull();
    expect(parseCardLocation(`/${ID}/${"A".repeat(200)}/`, "")).toEqual({ id: ID });
    for (const path of [
      `/${ID}/${"A".repeat(201)}/`,
      `/${ID}/%41b/`,
      `/${ID}/a b/`,
      `/${ID}/a+b`,
      `/${ID}//`,
      `/${ID}/`,
      `/${ID}/${FAKE_LINK}/data.json`,
    ]) {
      expect(parseLocation(path), path).toBeNull();
    }
    // A place that the place rule refuses is no place: the link opens at its start (decision 128).
    expect(parseLocation(`/${ID}/${FAKE_LINK}//`)).toEqual({ id: ID, token: FAKE_LINK });
  });

  it("parseLocation: a cut link token is the link (its dead-link screen), never a signed-in address with a place", () => {
    for (const token of [FAKE_LINK.slice(0, 12), `${A}~${FAKE_LINK.slice(0, 11)}`]) {
      expect(parseLocation(`/${ID}/${token}/`), token).toEqual({ id: ID, token });
      expect(parseCardLocation(`/${ID}/${token}/`, ""), token).toBeNull();
      expect(placeHashAt({ pathname: `/${ID}/${token}/`, hash: "" }), token).toBe("");
      // With a place after it: the same link and its dead-link screen; the place never reaches the page.
      expect(parseLocation(`/${ID}/${token}/x/y`), token).toEqual({ id: ID, token });
      expect(baseOf(`/${ID}/${token}/x/y`, ""), token).toEqual({ path: `/${ID}/${token}/`, query: "" });
      expect(placeHashAt({ pathname: `/${ID}/${token}/x/y`, hash: "" }), token).toBe("");
    }
    // A place with dots that has no link token's start stays the signed-in address's place.
    expect(parseCardLocation(`/${ID}/v1.2`, "")).toEqual({ id: ID });
    expect(placeHashAt({ pathname: `/${ID}/v1.2`, hash: "" })).toBe("#v1.2");
  });

  it("parseLocation: an owner token in a path, bare or as a follow's root, is no card (decision 118, item B3)", () => {
    for (const path of [
      `/${ID}/${FAKE_OWNER}/`,
      `/${ID}/${FAKE_OWNER}`,
      `/${ID}/${A}~${FAKE_OWNER}/`,
      `/${ID}/${ID}~${FAKE_OWNER}/`,
    ]) {
      expect(parseLocation(path), path).toBeNull();
    }
  });

  it("socketProtocols keeps the token out of the URL", () => {
    expect(socketProtocols("t")).toEqual(["kartka.v1", "t"]);
  });

  it("the page's fragment goes into the top path and comes back to the frame byte for byte (decision 128)", () => {
    // A seeded stream (mulberry32), so a failure repeats.
    let seed = 128;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const parts = [
      "%",
      "&",
      "=",
      "+",
      "?",
      "/",
      "#",
      "a",
      "Z",
      "0",
      ".",
      "_",
      "~",
      "!",
      "'",
      "*",
      ",",
      ":",
      "@",
      "[",
      "]",
      "^",
      "{",
      "|",
      "}",
      " ",
      "ф",
      "🎉",
      "%25",
      "%2F",
      "%3F",
      "%26",
      "%41",
      "%7e",
      "%d1%84",
      "%D1%84",
      "%2B",
      "index.md",
      "data.json",
      "_",
      "x.AAAAAAAAAAAAAAAA",
      FAKE_LINK,
    ];
    const origin = "https://kartka.example.com";
    const bases = [
      { pathname: `/s-${ID}`, search: "" },
      { pathname: `/${ID}`, search: `?via=${A}` },
      { pathname: `/${ID}/${FAKE_LINK}/`, search: "" },
      { pathname: `/${ID}/${A}~${FAKE_LINK}/`, search: "?x=1" },
    ];
    let taken = 0;
    for (let i = 0; i < 3000; i++) {
      let s = "";
      for (let k = 1 + Math.floor(next() * 8); k > 0; k--) s += parts[Math.floor(next() * parts.length)];
      const h = new URL(`${origin}/#${s}`).hash;
      const at = bases[i % bases.length]!;
      const base = baseOf(at.pathname, at.search)!;
      const top = new URL(`${origin}${placeUrl(base, h)}`);
      // The URL parser re-spells nothing in the path the shell writes.
      expect(top.pathname + top.search, JSON.stringify(s)).toBe(placeUrl(base, h));
      const back = placeHashAt({ pathname: top.pathname, hash: "" });
      if (placeHash(h) === "") {
        // A refused place stays in the entry only: the top address shows the card's start.
        expect(back, JSON.stringify(s)).toBe("");
        continue;
      }
      taken++;
      expect(back, JSON.stringify(s)).toBe(h);
    }
    expect(taken).toBeGreaterThan(500);
    for (const h of ["#tag=R%26D", "#q=C%2B%2B", "#!/items?id=3", "#a/b/", "#%41", "#index.md"]) {
      const top = new URL(`${origin}${placeUrl(baseOf(`/s-${ID}`, "")!, h)}`);
      expect(placeHashAt({ pathname: top.pathname, hash: "" }), h).toBe(h);
    }
  });

  it("the sign-in entry carries the place in its path form, and an old top fragment stays as it was written", () => {
    expect(signInPath({ pathname: `/s-${ID}/!/items%3Fid=3`, search: "", hash: "" })).toBe(
      `/open/${ID}?at=%21%2Fitems%253Fid%3D3`,
    );
    expect(signInPath({ pathname: `/s-${ID}`, search: "", hash: "#!/items?id=3" })).toBe(
      `/open/${ID}?at=%21%2Fitems%253Fid%3D3`,
    );
    expect(placeHashAt({ pathname: `/s-${ID}`, hash: "#tag=R%26D" })).toBe("#tag=R%26D");
    expect(placeHashAt({ pathname: `/s-${ID}`, hash: "#a b" })).toBe("");
  });

  it("withSlug keeps a signed-in address of the same card at the same place, an empty slug too (decision 128)", () => {
    const LINK = "AbCdEfGh.0123456789abcdefghij_-";
    const at = (pathname: string, slug: string, search = "", hash = "") =>
      withSlug({ pathname, search, hash }, ID, slug);
    for (const [path, slug, want] of [
      // A first segment like a token after a slug is a refused place: with no slug it must not become a link.
      [`/x-${ID}/${LINK}`, "", `/${ID}`],
      [`/x-${ID}/AbCdEfGh.`, "", `/${ID}`],
      [`/x-${ID}/${ID}~x`, "", `/${ID}`],
      [`/x-${ID}/${LINK}/more`, "", `/${ID}`],
      // Behind the escape segment it is a place, and it stays one.
      [`/x-${ID}/_/${LINK}/more`, "", `/${ID}/_/${LINK}/more`],
      [`/x-${ID}/week-2`, "", `/${ID}/week-2`],
      [`/old-${ID}/week-2/`, "new", `/new-${ID}/week-2/`],
      [`/${ID}/_/index.md`, "new", `/new-${ID}/_/index.md`],
    ] as const) {
      const out = at(path, slug);
      expect(out, path).toBe(want);
      const segs = out!.split("/").slice(1);
      expect(pagePath(segs), path).toBeNull();
      expect(protoCardPath(segs), path).toEqual({ ...protoCardPath(path.split("/").slice(1)), slug });
    }
    // The query and the fragment stay; another card, a via, or the same slug: no rewrite.
    expect(at(`/old-${ID}/a`, "new", "?x=1", "#b")).toBe(`/new-${ID}/a?x=1#b`);
    expect(at(`/old-${A}/a`, "new")).toBeNull();
    expect(at(`/old-${ID}/a`, "new", `?via=${A}`)).toBeNull();
    expect(at(`/new-${ID}/a`, "new")).toBeNull();
    expect(at(`/${ID}/${LINK}/`, "new")).toBeNull();
  });
});

// The Address model (U5; packages/site/src/address.ts, packages/proto/src/address.ts, content-url.ts) against
// the live parsers that have not moved onto it yet: on seeded paths near every route, each view of the model must
// answer what the live parser answers. The lanes that adopt the model (E2, E3, S1, R) delete the live parsers; their
// cases then stay here as the model's own. Seeds and inputs come from the oracles' generators (oracle/gen.ts).
import {
  cardKey,
  cardPath as protoCardPath,
  cardPathOf,
  pagePath,
  pagePathOf,
  placeOf,
  placePathOf,
  shellPath,
  shellRoute,
} from "@kartka/proto/address";
import type { ArtifactId } from "@kartka/proto/ids";
import { isNavHash } from "@kartka/proto/guards";
import { canonicalPlace, hashOfPlace, PLACE_MAX, placeOfHash } from "@kartka/proto/place";
import { SLUG_MAX, slugOf } from "@kartka/proto/slug";
import { contentPath } from "@kartka/proto/content-url";
import { parseImageProxyPath } from "@kartka/proto/images";
import { cardUrl, formatAddress, isOpenUrl, parseAddress, parseOwnerAddress, parseRef } from "@kartka/site/address";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { describe, expect, it } from "vitest";
import { parseContentPath } from "../src/routes/content/serve.ts";
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "@kartka/proto/files";
import { isAccessGatePath } from "../src/edge/access-gate.ts";
import { artifactId, BASE64URL, cardPath, cases, Floor, mutate, Rng, search, show, tokenish } from "./oracle/gen.ts";

const segsOf = (pathname: string): string[] => pathname.split("/").slice(1);
/** What the URL parser leaves of a generated path (dot segments resolved, a leading "/" always): the input of each parser. */
const asUrl = (path: string, origin: string): URL => new URL(`${origin}${path.startsWith("/") ? "" : "/"}${path}`);

/** A pathname of the content host: the shapes of contentUrl and contentFileUrl, with one edit sometimes. */
function contentPathname(r: Rng): string {
  const id = r.bool(0.9) ? artifactId(r) : mutate(r, artifactId(r));
  const ct = r.weighted<() => string>([
    [5, () => `1${r.chars("0123456789", 9)}.${r.chars(BASE64URL, 22)}`],
    [1, () => ""],
    [1, () => tokenish(r)],
  ])();
  const rev = r.weighted<() => string>([
    [5, () => `v${r.range(1, 999)}-${r.chars("abcdefghijklmnopqrstuvwxyz0123456789", 8)}`],
    [1, () => "v0-abcdefgh"],
    [1, () => "x"],
  ])();
  const rest = r.weighted<() => string>([
    [4, () => "index.html"],
    [2, () => "css/site.css"],
    [2, () => `_f/${r.chars("abcdefghijklmnopqrstuvwxyz0123456789", 16)}`],
    [1, () => `_f/${r.chars("abcdefghijklmnopqrstuvwxyz0123456789", 15)}`],
    [1, () => "_f"],
    [1, () => `_f/${"a".repeat(16)}/x`],
    [1, () => ""],
    [1, () => "_x.html"],
    [1, () => "a//b"],
    [1, () => "x".repeat(257)],
  ])();
  const path = `/${id}/${ct}/${rev}/${rest}`;
  return r.bool(0.1) ? mutate(r, path) : path;
}

describe("the shell host's views of the model", () => {
  it("parseOwnerAddress answers as the model's open route, on seeded paths and queries", () => {
    const r = Rng.for("address-open");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const id = artifactId(r);
      const url = asUrl(`${cardPath(r, id)}${search(r, id)}`, ORIGIN.shell);
      const [path, q] = [url.pathname, url.search];
      const p = shellPath(segsOf(path), q);
      const view = p?.kind === "open" ? (p.via === undefined ? { id: p.id } : { id: p.id, via: p.via }) : null;
      const live = parseOwnerAddress(path, q);
      expect(show(view), `case ${i}`).toBe(show(live));
      floor.add(live === null ? "null" : live.via === undefined ? "open" : "via");
    }
    expect(floor.missing(["null", "open", "via"], cases(100))).toEqual([]);
  });

  it("the router's /open dispatch (isMcpPath) is the model's open route; every parsed route is the route of its shape", () => {
    const r = Rng.for("address-route");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const path = r.weighted<() => string>([
        [6, () => cardPath(r)],
        [1, () => `/ws/${r.bool() ? artifactId(r) : tokenish(r)}${r.pick(["", "/"])}`],
        [1, () => `/api/${r.bool() ? artifactId(r) : tokenish(r)}/files${r.pick(["", "/"])}`],
        [1, () => `/up/${tokenish(r)}`],
        [1, () => r.pick(["/mcp", "/", "/shell.js", "/open", "/open/"])],
      ])();
      const segs = segsOf(asUrl(path, ORIGIN.shell).pathname);
      const route = shellRoute(segs);
      expect(route === "open", `case ${i}`).toBe(isAccessGatePath(segs) && segs[0] === "open");
      const p = shellPath(segs, "");
      if (p !== null) expect(p.kind, `case ${i}`).toBe(route);
      floor.add(p === null ? `${route}: refused` : p.kind);
    }
    expect(
      floor.missing(["page", "open", "ws", "api", "up", "null: refused", "page: refused", "ws: refused"], cases(100)),
    ).toEqual([]);
  });
});

describe("the content host's views of the model", () => {
  it("parseContentPath is the model's content path plus the asset path grammar, on seeded paths", () => {
    const r = Rng.for("address-content");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const pathname = asUrl(contentPathname(r), ORIGIN.content).pathname;
      const p = contentPath(segsOf(pathname));
      const view =
        p === null
          ? null
          : p.kind === "file"
            ? { token: p.ct, rev: p.rev, target: { kind: "file", id: p.id, fileId: p.fileId } }
            : p.path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(p.path)
              ? null
              : { token: p.ct, rev: p.rev, target: { kind: "asset", id: p.id, rev: p.rev, path: p.path } };
      const live = parseContentPath(pathname);
      expect(show(view), `case ${i}`).toBe(show(live));
      floor.add(live === null ? (p === null ? "refused" : "asset path refused") : live.target.kind);
    }
    expect(floor.missing(["refused", "asset path refused", "asset", "file"], cases(100))).toEqual([]);
  });

  it("parseAddress reads the image proxy's paths as parseImageProxyPath does, and an artifact's paths beside it", () => {
    const r = Rng.for("address-image");
    for (let i = 0; i < cases(5000); i++) {
      const mac = r.bool(0.9) ? r.chars(BASE64URL, 22) : r.chars(BASE64URL, 21);
      const enc = r.bool(0.8)
        ? btoa(`https://example.org/${r.chars("abc", r.range(0, 9))}`)
            .replace(/=+$/, "")
            .replaceAll("+", "-")
            .replaceAll("/", "_")
        : r.chars(BASE64URL + "=", r.range(0, 9));
      const pathname = `/img/${mac}/${enc}`;
      const img = parseImageProxyPath(pathname);
      const a = parseAddress(`${ORIGIN.content}${pathname}`);
      expect(show(a), `case ${i}`).toBe(show(img === null ? null : { kind: "image", ...img }));
      // The same path on the shell host is no address.
      expect(parseAddress(`https://${HOST.shell}${pathname}`), `case ${i}`).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Decision 128 (ARCHITECTURE 9.17): the card address `/<slug>-<id>/<place>`, the slug, the canonical place.

const ID = "abc123def456" as ArtifactId;
const LINK = "AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "oAAAAAAAA.1999999999.AAAAAAAAAAAAAAAAAAAAAA";
const CONTENT = "1999999999.AAAAAAAAAAAAAAAAAAAAAA";

describe("the slug (decision 128)", () => {
  it("transliterates by the table, takes the part before a subtitle mark, and cuts at a dash", () => {
    for (const [title, slug] of [
      ["Відпустки команди: опитування", "vidpustky-komandy"],
      ["Groceries", "groceries"],
      ["Notes, v2", "notes-v2"],
      ["Щоденник", "shchodennyk"],
      ["Згода", "zghoda"],
      ["Їжак", "yizhak"],
      ["Київ", "kyiv"],
      ["Юля", "yulia"],
      ["Ґанок", "ganok"],
      ["м'ясо", "miaso"],
      ["Café Ünïcode", "cafe-unicode"],
      ["— Title", "title"],
      ["Plan | Q3", "plan"],
      ["🎉🎉", ""],
      ["", ""],
      ["--a--b--", "a-b"],
    ] as const) {
      expect(slugOf(title), title).toBe(slug);
    }
    const long = slugOf("word ".repeat(20));
    expect(long.length).toBeLessThanOrEqual(SLUG_MAX);
    expect(long).toMatch(/^word(-word)*$/);
    expect(slugOf("x".repeat(100))).toBe("x".repeat(SLUG_MAX));
  });
});

describe("the place: its path form and its fragment (decision 128)", () => {
  it("the path form changes only by RFC 3986 6.2.2: upper-case hex, unreserved escapes decoded; the rest stays", () => {
    for (const [raw, place] of [
      ["", ""],
      ["answers/week-2", "answers/week-2"],
      ["answers/week-2/", "answers/week-2/"],
      ["фото", "%D1%84%D0%BE%D1%82%D0%BE"],
      ["%d1%84%d0%be%d1%82%d0%be", "%D1%84%D0%BE%D1%82%D0%BE"],
      ["e\u0301", "e%CC%81"],
      ["a~b", "a~b"],
      ["a=b&c;d", "a=b&c;d"],
      ["%41", "A"],
      ["%7e", "~"],
      ["tag=R%26D", "tag=R%26D"],
      ["tag=R&D", "tag=R&D"],
      ["q=C%2B%2B", "q=C%2B%2B"],
      ["q=C++", "q=C++"],
      ["%3F", "%3F"],
      ["a?b", "a%3Fb"],
      ["[a]^{b}|c", "%5Ba%5D%5E%7Bb%7D%7Cc"],
      ["%25", "%25"],
      ["a%20", null],
    ] as const) {
      expect(canonicalPlace(raw), JSON.stringify(raw)).toBe(place);
    }
    // The canonical form is a fixed point.
    for (const p of ["answers/week-2", "%D1%84", "a~b", "x:y@z", "a/", "%253F", "%25d1"])
      expect(canonicalPlace(p)).toBe(p);
  });

  it("refuses an encoded slash, a bad escape, markup and space, a text directive, dot and empty segments, the length", () => {
    for (const raw of [
      "a%2Fb",
      "a%2fb",
      "a%5Cb",
      "%zz",
      "100%",
      "%E0%A4",
      "%FF",
      "<b>",
      "%3Cb%3E",
      "a b",
      "a%20b",
      'a"b',
      "a'b",
      "a`b",
      "a\\b",
      "a#b",
      "a%23b",
      "a\u0001b",
      "a\u007fb",
      "x:~:text=y",
      "x%3A~%3Atext=y",
      "/",
      "/a",
      ".",
      "./a",
      "%2E",
      "a/%2e%2E/b",
      "a/../b",
      "a//b",
      "a//",
      "//",
      "a".repeat(PLACE_MAX + 1),
      "\ud800",
    ]) {
      expect(canonicalPlace(raw), JSON.stringify(raw)).toBeNull();
      expect(placeOfHash(`#${raw}`), JSON.stringify(raw)).toBeNull();
    }
    expect(canonicalPlace("a".repeat(PLACE_MAX))).toBe("a".repeat(PLACE_MAX));
    // A non-ASCII character counts by its escaped length.
    expect(canonicalPlace("ф".repeat(PLACE_MAX / 6 + 1))).toBeNull();
  });

  it("a fragment's path form: no fragment is the start, a refused one is null, and the fragment comes back byte for byte", () => {
    expect(placeOfHash("")).toBe("");
    expect(placeOfHash("#")).toBe("");
    expect(placeOfHash("week")).toBeNull();
    expect(placeOfHash("#a b")).toBeNull();
    expect(hashOfPlace("")).toBe("");
    for (const [hash, place] of [
      ["#week/2/", "week/2/"],
      ["#week/2", "week/2"],
      ["#tag=R%26D", "tag=R%26D"],
      ["#tag=R&D", "tag=R&D"],
      ["#q=C%2B%2B", "q=C%2B%2B"],
      ["#q=C++", "q=C++"],
      ["#!/items?id=3", "!/items%3Fid=3"],
      ["#!/items%3Fid=3", "!/items%253Fid=3"],
      ["#%D1%84", "%D1%84"],
      ["#%d1%84", "%25d1%2584"],
      ["#%41", "%2541"],
      ["#%25", "%2525"],
      ["#%2541", "%252541"],
      ["#a[1]", "a%5B1%5D"],
      ["#a%5B1%5D", "a%255B1%255D"],
      ["#_x", "_x"],
    ] as const) {
      expect(placeOfHash(hash), hash).toBe(place);
      expect(canonicalPlace(place), hash).toBe(place);
      expect(hashOfPlace(place), hash).toBe(hash);
    }
    // A character outside ASCII becomes its escapes, as the browser writes it in location.hash.
    expect(hashOfPlace(placeOfHash("#фото")!)).toBe(new URL("https://x/#фото").hash);
  });

  it("never merges two different fragments: the same text with and without its escapes gets two path forms", () => {
    for (const [a, b] of [
      ["#tag=R&D", "#tag=R%26D"],
      ["#q=C++", "#q=C%2B%2B"],
      ["#a?b", "#a%3Fb"],
      ["#a/b/", "#a/b"],
      ["#A", "#%41"],
      ["#%D1%84", "#%d1%84"],
      ["#%3F", "#%253F"],
    ] as const) {
      expect(placeOfHash(a), a).not.toBe(placeOfHash(b));
    }
  });

  it("a path form typed by hand gives the page a fragment that the rule takes, so the place stays", () => {
    // `100%25` decodes to a lone `%`, which no fragment holds: the page gets the text itself.
    expect(hashOfPlace("100%25")).toBe("#100%25");
    expect(placeOfHash("#100%25")).toBe("100%2525");
    expect(hashOfPlace("100%2525")).toBe("#100%25");
    expect(hashOfPlace("%25AB")).toBe("#%25AB");
    expect(hashOfPlace("%3F%2541")).toBe("#?%41");
    expect(hashOfPlace("%3F%25%3F")).toBe("#%3F%25%3F");
    // Whenever the decoded fragment would be refused, the page gets the path form's own text: never markup, a space,
    // a `#`, a quote, an encoded slash, a dot segment or a text directive.
    for (const place of [
      "%253Cb%253E",
      "a%2520b",
      "a%2523b",
      "a%2527b",
      "a%252Fb",
      "%252E%252E",
      "x%253A~%253Atext=y",
    ]) {
      expect(canonicalPlace(place), place).toBe(place);
      expect(hashOfPlace(place), place).toBe(`#${place}`);
      expect(placeOfHash(hashOfPlace(place)), place).not.toBeNull();
    }
    const r = Rng.for("place-typed");
    const parts = [
      "%25",
      "%3F",
      "%3f",
      "%41",
      "%2B",
      "%D1%84",
      "%5B",
      "a",
      "Z",
      "4",
      "g",
      "AB",
      "/",
      "=",
      "&",
      "~",
      "?",
      "[",
      "|",
      "ф",
      "_",
      "index.md",
      "3C",
      "20",
      "2F",
      "2E",
      "23",
      "27",
      ":~:",
    ];
    let taken = 0;
    for (let i = 0; i < cases(3000); i++) {
      let raw = "";
      for (let k = r.range(1, 8); k > 0; k--) raw += r.pick(parts);
      const place = canonicalPlace(raw);
      if (place === null || place === "") continue;
      taken++;
      const hash = hashOfPlace(place);
      expect(hash.length > 256 || isNavHash(hash), JSON.stringify(raw)).toBe(true);
      const again = placeOfHash(hash);
      expect(again, JSON.stringify(raw)).not.toBeNull();
      // Written back once, the path form holds still.
      expect(placeOfHash(hashOfPlace(again!)), JSON.stringify(raw)).toBe(again);
    }
    expect(taken).toBeGreaterThan(cases(3000) / 4);
  });

  it("the fragments that a page can write: each one the rule takes comes back byte for byte, through the path", () => {
    const r = Rng.for("place-fragment");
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
      "-",
      ".",
      "_",
      "~",
      "!",
      "$",
      "'",
      "(",
      "*",
      ",",
      ";",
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
      "é",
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
      "%5B",
      "index.md",
      "data.json",
      "_",
      "x.AAAAAAAAAAAAAAAA",
    ];
    const seen = new Map<string, string>();
    let taken = 0;
    for (let i = 0; i < cases(4000); i++) {
      let s = "";
      for (let k = r.range(1, 8); k > 0; k--) s += r.pick(parts);
      // What the page reads back after it writes `s` as its fragment: the browser's own spelling.
      const hash = new URL(`https://x/#${s}`).hash;
      const place = placeOfHash(hash);
      if (place === null || place === "") continue;
      taken++;
      expect(hashOfPlace(place), JSON.stringify(s)).toBe(hash);
      expect(canonicalPlace(place), JSON.stringify(s)).toBe(place);
      const other = seen.get(place);
      if (other !== undefined) expect(other, JSON.stringify(s)).toBe(hash);
      seen.set(place, hash);
      // Through the path of a signed-in address: the URL parser re-spells nothing, and the parser gives it back.
      const path = cardPathOf(ID, "s", place);
      expect(new URL(`${ORIGIN.shell}${path}`).pathname, JSON.stringify(s)).toBe(path);
      expect(protoCardPath(segsOf(path))?.place, JSON.stringify(s)).toBe(place);
      expect(pagePath(segsOf(pagePathOf(ID, LINK, "", place)))?.place, JSON.stringify(s)).toBe(place);
    }
    expect(taken).toBeGreaterThan(cases(4000) / 4);
  });
});

describe("the key split, the near-token rule and the escape (decision 128)", () => {
  it("a card key splits at its last dash; the key is a card id, the slug fits its grammar", () => {
    expect(cardKey(`vidpustky-komandy-${ID}`)).toEqual({ id: ID, slug: "vidpustky-komandy" });
    expect(cardKey(ID)).toEqual({ id: ID, slug: "" });
    for (const seg of [`-${ID}`, `${ID}-`, `bad_slug-${ID}`, `a-${ID}x`, "a-AAAAAAAAAAAAAAAA", "", undefined])
      expect(cardKey(seg), String(seg)).toBeNull();
  });

  it("after a bare id a token or a segment near one is the old link, never a place; after a slug it is a refused place", () => {
    for (const seg of [LINK, OWNER, "abc.AAAAAAAAAAAAAAAA", "x.AAAAAAAAAAAAAAAAAAAA"]) {
      expect(protoCardPath([ID, seg]), seg).toBeNull();
      expect(pagePath([ID, seg]), seg).toMatchObject({ kind: "page", id: ID, token: seg });
      expect(protoCardPath([`s-${ID}`, seg]), seg).toEqual({ kind: "card", id: ID, slug: "s", place: "" });
    }
    // A word with no dot, or a short run, is a place.
    for (const seg of ["notatoken", "a.b", "week-2"])
      expect(protoCardPath([ID, seg]), seg).toEqual({ kind: "card", id: ID, slug: "", place: seg });
  });

  it("a cut token is near one: a link that lost its end is a dead link, never a place for the page", () => {
    for (const seg of [
      "AbCd-EfG.",
      "AbCd-EfG.01",
      LINK.slice(0, 19),
      "zzzzzzzzzzzz~AbCd-EfG.01",
      "zzzzzzzzzzzz~AbCd",
      "zzzzzzzzzzzz~",
    ]) {
      expect(protoCardPath([ID, seg]), seg).toBeNull();
      expect(pagePath([ID, seg]), seg).toMatchObject({ kind: "page", id: ID, token: seg, file: "" });
      expect(shellRoute([ID, seg, ""]), seg).toBe("page");
      // As the first segment of a place, it goes behind the escape segment and comes back.
      expect(placePathOf(seg), seg).toBe(`_/${seg}`);
      expect(placeOf(["_", seg]), seg).toBe(seg);
    }
    // A place with dots that has no link token's start stays a place, after a bare id too.
    for (const seg of ["v1.2", "a.b", "v1.2.3", "photo-3.jpg", "a~b", "AbCd-EfG"]) {
      expect(protoCardPath([ID, seg]), seg).toEqual({ kind: "card", id: ID, slug: "", place: seg });
      expect(placePathOf(seg), seg).toBe(seg);
    }
    // A word of 8 letters before its dot reads as a link token's start: it goes behind the escape segment.
    for (const place of ["overview.md", "settings.json", "document.pdf/2"]) {
      const path = cardPathOf(ID, "s", place);
      expect(path, place).toBe(`/s-${ID}/_/${place}`);
      expect(protoCardPath(segsOf(path))?.place, place).toBe(place);
    }
  });

  it("only an address token takes a place after it; a content token or a view session in a longer path is no page", () => {
    expect(pagePath([ID, LINK, "answers", "week-2"])).toEqual({
      kind: "page",
      id: ID,
      token: LINK,
      file: "",
      place: "answers/week-2",
    });
    expect(pagePath([ID, OWNER, "x"])).toMatchObject({ kind: "page", place: "x" });
    expect(pagePath([ID, CONTENT, "x"])).toBeNull();
    expect(pagePath([ID, CONTENT])).toMatchObject({ kind: "page", token: CONTENT });
  });

  it("a broken or cut token with a place is its dead link, as with no place: the place never reaches the page", () => {
    for (const bad of ["AbCd-EfG.01", "x.AAAAAAAAAAAAAAAAAAAA", "zzzzzzzzzzzz~AbCd-EfG.01"]) {
      for (const rest of [["x"], ["answers", "week-2"], ["_", "index.md"]]) {
        const segs = [ID, bad, ...rest];
        expect(pagePath(segs), segs.join("/")).toEqual({ kind: "page", id: ID, token: bad, file: "" });
        expect(shellRoute(segs), segs.join("/")).toBe("page");
        expect(protoCardPath(segs), segs.join("/")).toBeNull();
      }
    }
  });

  it("a reserved first segment goes behind the escape segment `_`, and comes back without it", () => {
    for (const [place, path] of [
      ["index.md", "_/index.md"],
      ["data.json", "_/data.json"],
      ["_x", "_/_x"],
      ["_", "_/_"],
      ["a/index.md", "_/a/index.md"],
      ["a/data.json", "_/a/data.json"],
      [`${LINK}/x`, `_/${LINK}/x`],
      ["a/b/index.md", "a/b/index.md"],
      ["week-2", "week-2"],
    ] as const) {
      expect(placePathOf(place), place).toBe(path);
      expect(placeOf(path.split("/")), path).toBe(place);
    }
    // Unescaped, a reserved place opens the card at its start; the router keeps `/<x>/<y>/index.md` by name.
    expect(placeOf(["_bad"])).toBe("");
    expect(placeOf(["index.md"])).toBe("");
    expect(protoCardPath([`s-${ID}`, "a", "index.md"])).toBeNull();
    expect(protoCardPath([`s-${ID}`, "index.md"])).toBeNull();
    expect(protoCardPath([`s-${ID}`, "_"])).toEqual({ kind: "card", id: ID, slug: "s", place: "" });
  });
});

describe("the round trip of every Address of decision 128", () => {
  const places = ["", "week-2", "answers/week-2", "%D1%84%D0%BE%D1%82%D0%BE", "index.md", "_x", "a/data.json", "a~b"];

  it("parseAddress(formatAddress(a)) is a, for card addresses, links with a place and sign-in entries", () => {
    const via = "zzz999yyy888" as ArtifactId;
    const all = [
      ...places.flatMap((place) => [
        { kind: "card", id: ID, slug: "", place },
        { kind: "card", id: ID, slug: "vidpustky-komandy", place },
        { kind: "card", id: ID, slug: "s", place, via },
        place === ""
          ? { kind: "page", id: ID, token: LINK, file: "" }
          : { kind: "page", id: ID, token: LINK, file: "", place },
      ]),
      { kind: "open", id: ID },
      { kind: "open", id: ID, via },
    ] as const;
    for (const a of all) {
      const url = formatAddress(a as never);
      expect(parseAddress(url), url).toEqual(a);
      // The shell's frame fragment of the place (hashOfPlace) gives the same path form back (placeOfHash).
      if ("place" in a) expect(placeOfHash(hashOfPlace(a.place ?? "")), url).toBe(a.place);
    }
    // The builders the Worker, MCP and the shell use write the same paths.
    expect(cardPathOf(ID, "s", "index.md", via)).toBe(`/s-${ID}/_/index.md?via=${via}`);
    expect(pagePathOf(ID, LINK, "", "week-2")).toBe(`/${ID}/${LINK}/week-2`);
    expect(pagePathOf(ID, LINK, "data.json", "week-2")).toBe(`/${ID}/${LINK}/data.json`);
    for (const place of places) {
      expect(protoCardPath(cardPathOf(ID, "s", place).split("/").slice(1)), place).toEqual({
        kind: "card",
        id: ID,
        slug: "s",
        place,
      });
      expect(pagePath(pagePathOf(ID, LINK, "", place).split("/").slice(1))?.place ?? "", place).toBe(place);
    }
  });

  it("a card address is its card's ref, whatever its slug (a renamed card) or place; isOpenUrl takes no place and no via", () => {
    const shell = cardUrl(ID, "Groceries");
    expect(shell).toBe(`${ORIGIN.shell}/groceries-${ID}`);
    for (const url of [
      shell,
      `${ORIGIN.shell}/old-title-${ID}`,
      `${ORIGIN.shell}/${ID}`,
      `${ORIGIN.shell}/x-${ID}/week-2`,
    ])
      expect(parseRef(url), url).toEqual({ kind: "open", id: ID });
    expect(isOpenUrl(shell, ID)).toBe(true);
    expect(isOpenUrl(`${ORIGIN.shell}/old-title-${ID}`, ID)).toBe(true);
    expect(isOpenUrl(`${ORIGIN.shell}/${ID}`, ID)).toBe(true);
    for (const url of [
      `${shell}/week-2`,
      `${shell}?via=zzz999yyy888`,
      `${shell}/`,
      `https://example.org/groceries-${ID}`,
    ])
      expect(isOpenUrl(url, ID), url).toBe(false);
    expect(cardUrl(ID, "Groceries", "week-2")).toBe(`${ORIGIN.shell}/groceries-${ID}/week-2`);
  });
});

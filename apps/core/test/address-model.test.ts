// The Address model (U5; packages/site/src/address.ts, packages/proto/src/address.ts, content-url.ts) against
// the live parsers that have not moved onto it yet: on seeded paths near every route, each view of the model must
// answer what the live parser answers. The lanes that adopt the model (E2, E3, S1, R) delete the live parsers; their
// cases then stay here as the model's own. Seeds and inputs come from the oracles' generators (oracle/gen.ts).
import { shellPath, shellRoute } from "@kartka/proto/address";
import { contentPath } from "@kartka/proto/content-url";
import { parseImageProxyPath } from "@kartka/proto/images";
import { parseAddress, parseOwnerAddress } from "@kartka/site/address";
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

// The Address model (U5: proto address.ts shellPath, content-url.ts contentPath) against the browser's own
// parsers: the address bar's `parseLocation` (paths.ts, on the model's grammar) and rt's `portBase`
// (rt/boot.ts, on the model). On seeded paths near every route each view of the model must answer what
// the live parser answers wherever the parser can run. The lanes that adopt the model delete the live parsers and
// keep these cases.
import { isOwnerRoot, parseLocation } from "../../src/paths.ts";
import { portBase } from "../../src/rt/boot.ts";
import { shellPath, shellRoute } from "@kartka/proto/address";
import { contentPath } from "@kartka/proto/content-url";
import { describe, expect, it } from "vitest";
import {
  artifactId,
  BASE64URL,
  cardPath,
  cases,
  Floor,
  mutate,
  Rng,
  show,
  tokenish,
} from "../../../core/test/oracle/gen.ts";

const segsOf = (pathname: string): string[] => pathname.split("/").slice(1);

describe("parseLocation as a view of the model", () => {
  it("answers as the model's shell page without an owner root, on every path", () => {
    const r = Rng.for("address-location");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const raw = cardPath(r);
      const pathname = new URL(`https://shell.test${raw.startsWith("/") ? "" : "/"}${raw}`).pathname;
      const segs = segsOf(pathname);
      const live = parseLocation(pathname);
      const p = shellPath(segs, "");
      const view = p?.kind === "page" && p.file === "" && !isOwnerRoot(p.token) ? { id: p.id, token: p.token } : null;
      expect(show(view), `case ${i}`).toBe(show(live));
      // The Worker serves the shell page on its shell page route only (proto address.ts shellRoute, the model's `page`
      // with no file) and on an owner address, which parseLocation leaves to parseOwnerAddress.
      const shell = shellRoute(segs) === "page" && !(segs.length === 3 && segs[2] !== "");
      floor.add(`${shell ? "shell" : "no shell"}: ${live === null ? "null" : "card"}`);
    }
    expect(floor.missing(["shell: null", "shell: card", "no shell: null"], cases(100))).toEqual([]);
  });
});

describe("rt's port base as a view of the model", () => {
  it("portBase is the model's content path with an empty path, under rt's own URL checks", () => {
    const r = Rng.for("address-port-base");
    const floor = new Floor();
    for (let i = 0; i < cases(10_000); i++) {
      const ct = r.bool(0.8) ? `1${r.chars("0123456789", 9)}.${r.chars(BASE64URL, 22)}` : tokenish(r);
      const rev = r.bool(0.8)
        ? `v${r.range(1, 99)}-${r.chars("abcdefghijklmnopqrstuvwxyz0123456789", 8)}`
        : "v01-abcdefgh";
      const tail = r.pick(["/", "", "/index.html", "/?x", "/#x", "//"]);
      const raw = `${r.pick(["https://u.shell.test", "https://u.shell.test:8443", "http://u.shell.test", "https://a@u.shell.test"])}/${artifactId(r)}/${ct}/${rev}${tail}`;
      const v = r.bool(0.1) ? mutate(r, raw) : raw;
      let view: string | null = null;
      try {
        const u = new URL(v);
        const p = contentPath(segsOf(u.pathname));
        const plain =
          u.protocol === "https:" &&
          u.username === "" &&
          u.password === "" &&
          u.search === "" &&
          u.hash === "" &&
          u.href === v;
        if (plain && p?.kind === "content" && p.path === "") view = `${u.origin}/${p.id}/${p.ct}/${p.rev}/`;
      } catch {
        view = null;
      }
      const live = portBase(v);
      expect(show(view), `case ${i}`).toBe(show(live));
      floor.add(live === null ? "null" : "base");
    }
    expect(floor.missing(["null", "base"], cases(100))).toEqual([]);
  });
});

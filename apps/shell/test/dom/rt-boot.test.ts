// rt's boot record (U7, rt/boot.ts) against the reads it replaced, as they were: base.ts frameBase and
// dom.ts's own origin, on seeded frame addresses and `<base>` URLs. (local.ts reads its window.name prefix itself.)
// The base is now the model's content base (U5), with its slash; the old read differed only under `_f/`, where no
// content route serves anything but an upload, so no frame boots there.
import { describe, expect, it } from "vitest";
import { frameBoot } from "../../src/rt/boot.ts";
import { artifactId, cases, mutate, Rng } from "../../../core/test/oracle/gen.ts";

/** The old reads, as base.ts and dom.ts made them from one href and baseURI. */
function old(href: string, baseURI: string): { origin: string; base: string | null } {
  const web = (h: string): URL | null => {
    try {
      const u = new URL(h);
      return u.protocol === "https:" || u.protocol === "http:" ? u : null;
    } catch {
      return null;
    }
  };
  const baseOf = (h: string): string | null => {
    const u = web(h);
    if (u === null) return null;
    const seg = u.pathname.split("/");
    const ok =
      seg.length > 4 &&
      /^[a-z0-9]{12}$/.test(seg[1] ?? "") &&
      (seg[2] ?? "") !== "" &&
      /^v[1-9][0-9]{0,9}-[a-z0-9]{8}$/.test(seg[3] ?? "");
    return ok ? `${u.origin}/${seg[1]}/${seg[2]}/${seg[3]}/` : null;
  };
  let origin = "null";
  for (const h of [href, baseURI]) {
    const u = web(h);
    if (u !== null) {
      origin = u.origin;
      break;
    }
  }
  return { origin, base: baseOf(href) ?? baseOf(baseURI) };
}

describe("rt/boot.ts", () => {
  it("reads what base.ts and dom.ts read, on seeded addresses", () => {
    const r = Rng.for("rt-boot");
    const addr = (): string => {
      const raw = `${r.pick(["https://u.kartka.example.com", "http://localhost:8788", "about:srcdoc", "blob:x", ""])}/${artifactId(r)}/${r.pick(["1700000000.ct", ""])}/${r.pick(["v3-abcdefgh", "v0-x"])}/${r.pick(["index.html", "a/b.html", ""])}`;
      return r.bool(0.15) ? mutate(r, raw) : raw;
    };
    for (let i = 0; i < cases(5000); i++) {
      const href = r.bool(0.2) ? "about:srcdoc" : addr();
      const baseURI = r.bool(0.5) ? href : addr();
      expect(frameBoot(href, baseURI), `case ${i}`).toEqual(old(href, baseURI));
    }
    expect(frameBoot("about:srcdoc", "about:srcdoc")).toEqual({ origin: "null", base: null });
  });
});

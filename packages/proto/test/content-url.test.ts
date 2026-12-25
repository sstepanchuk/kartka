// proto content-url.ts: the content host's URLs on any origin. That the Worker serves them is core's
// (apps/core/test/routes/content/serve.test.ts, "u.kartka URLs"), on this deployment's origin through site address.ts.
import { contentFileUrlAt, contentPath, contentPathUrl, contentUrlAt } from "@kartka/proto/content-url";
import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://u.example.test";
const A = "abc123def456" as ArtifactId;
const REV = "v3-abcdefgh" as Revision;
const FILE = "f".repeat(16) as FileId;
const CT = "1800000000.AbcdEfgh_ijkl-MNOPqr12";

describe("contentUrlAt and contentFileUrlAt", () => {
  it("build <origin>/<id>/<ct>/<rev>/, a relative path under it, and an upload under _f/", () => {
    expect(contentUrlAt(ORIGIN, A, CT, REV)).toBe(`${ORIGIN}/${A}/${CT}/${REV}/`);
    expect(contentUrlAt(ORIGIN, A, CT, REV, "css/site.css")).toBe(`${ORIGIN}/${A}/${CT}/${REV}/css/site.css`);
    expect(contentFileUrlAt(ORIGIN, A, CT, REV, FILE)).toBe(`${ORIGIN}/${A}/${CT}/${REV}/_f/${FILE}`);
    expect(contentFileUrlAt("http://localhost:8788", A, CT, REV, FILE)).toBe(
      `http://localhost:8788/${A}/${CT}/${REV}/_f/${FILE}`,
    );
  });
});

describe("contentPath and contentPathUrl (U5)", () => {
  const segs = (url: string): string[] => new URL(url).pathname.split("/").slice(1);

  it("reads an agent file of one publish and a person's upload, and writes them back", () => {
    const page = contentUrlAt(ORIGIN, A, CT, REV, "css/site.css");
    expect(contentPath(segs(page))).toEqual({ kind: "content", id: A, ct: CT, rev: REV, path: "css/site.css" });
    expect(contentPath(segs(contentUrlAt(ORIGIN, A, CT, REV)))).toEqual({
      kind: "content",
      id: A,
      ct: CT,
      rev: REV,
      path: "",
    });
    const file = contentFileUrlAt(ORIGIN, A, CT, REV, FILE);
    expect(contentPath(segs(file))).toEqual({ kind: "file", id: A, ct: CT, rev: REV, fileId: FILE });
    for (const url of [page, file, contentUrlAt(ORIGIN, A, CT, REV, "index.html")]) {
      expect(contentPathUrl(ORIGIN, contentPath(segs(url))!)).toBe(url);
    }
  });

  it("refuses a bad id, an empty token, a bad revision, a short path and a bad upload", () => {
    for (const path of [
      `/${A}/${CT}/${REV}`,
      `/ABC/${CT}/${REV}/index.html`,
      `/${A}//${REV}/index.html`,
      `/${A}/${CT}/v0-abcdefgh/index.html`,
      `/${A}/${CT}/${REV}/_f/x`,
      `/${A}/${CT}/${REV}/_f/${FILE}/x`,
      `/${A}/${CT}/${REV}/_f`,
      `/img/${CT}/${REV}/x`,
    ]) {
      expect(contentPath(path.split("/").slice(1)), path).toBeNull();
    }
  });
});

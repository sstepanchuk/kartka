// Route goldens (P0.3): the shell host's own files (routes/people/page.ts serveAsset): `/`, shell.js and shell.css,
// every locale file of the chrome (`/l-<code>.<hash>.json`) and of the share panel (`/s-<code>.<hash>.json`), the share
// chunk (`/share.<hash>.js|css`), with their cache profiles (immutable for hashed names, `no-store` for an old name);
// then the paths of the shell host that no route takes, the discovery documents, /mcp's Access gate and an unknown
// host. Build outputs are named, not pinned: their names' hashes, ETags, lengths and bytes are `pnpm sameness`'s.

import { beforeAll, describe, expect, it } from "vitest";
import {
  buildScrub,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  noOrphans,
  req,
  Scrub,
  send,
  shellIndex,
  Table,
  type Bodies,
  type Rig,
  type Sent,
} from "./harness.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

freezeClock();
noOrphans("shell-files.");

let rig: Rig;
let bodies: Bodies;

/**
 * The files the build wrote into apps/shell/static (the test script builds first), in the order of their named form
 * (share.<hash>.css before share.<hash>.js whatever the hashes), so a new build's hashes never reorder the golden.
 */
const STATIC = Object.keys(import.meta.glob("../../../shell/static/*"))
  .map((p) => p.slice(p.lastIndexOf("/") + 1))
  .sort((a, b) => (buildScrub(a) < buildScrub(b) ? -1 : buildScrub(a) > buildScrub(b) ? 1 : 0));

beforeAll(async () => {
  const scrub = new Scrub();
  rig = makeRig(scrub);
  bodies = await shellIndex(scrub);
});

/** A build output's record: its ETag and length named, its body not shown. */
function built(s: Sent): string[] {
  return s.lines
    .map((l) => {
      if (/^< etag: /.test(l)) return "< etag: <build>";
      if (/^< content-length: /.test(l)) return "< content-length: <build>";
      if (/^< body: \d+ bytes, sha256 /.test(l) || /^< body/.test(l))
        return l.startsWith("< body: (none)") ? l : "< body: <build output>";
      if (/^<\| /.test(l)) return "";
      if (/^> if-none-match: /.test(l)) return "> if-none-match: <its etag>";
      if (/^assets: /.test(l)) return l.replace(/if-none-match: "[^"]*"/g, "if-none-match: <its etag>");
      return l;
    })
    .filter((l) => l !== "");
}

describe("the shell's files", () => {
  it("every static file and its cache profile", async () => {
    const t = new Table(
      "shell-files.static",
      "The shell host's own files, as ASSETS holds them after the build; hashed names are immutable.",
    );
    t.add(["## the files of apps/shell/static after the build", ...STATIC.map((f) => `- ${buildScrub(f)}`)]);
    const hashed = STATIC.filter((f) =>
      /^(?:[ls]-[a-z]{2}\.[0-9a-f]{8}\.json|share\.[0-9a-f]{8}\.(?:js|css))$/.test(f),
    );
    expect(hashed.length, "15 + 15 locale files and the share chunk's two").toBe(32);
    t.add((await send(rig, "/", req("/"), { bodies })).lines);
    t.add((await send(rig, "/ HEAD", req("/", { method: "HEAD" }), { bodies })).lines);
    t.add((await send(rig, "/index.html (ASSETS' own redirect)", req("/index.html"), { bodies })).lines);
    t.add((await send(rig, "/?x=1", req("/?x=1"), { bodies })).lines);
    for (const f of ["shell.js", "shell.css", ...hashed]) {
      t.add(built(await send(rig, `/${buildScrub(f)}`, req(`/${f}`))));
    }
    const first = hashed[0] ?? "";
    const etag = (await send(rig, "etag", req(`/${first}`))).headers.get("ETag") ?? "";
    t.add(
      built(
        await send(
          rig,
          `/${buildScrub(first)} with If-None-Match of its ETag (304)`,
          req(`/${first}`, { headers: { "If-None-Match": etag } }),
        ),
      ),
    );
    t.add(built(await send(rig, "/shell.js HEAD", req("/shell.js", { method: "HEAD" }))));
    t.add(
      built(
        await send(
          rig,
          "/shell.js with Range (passes to ASSETS)",
          req("/shell.js", { headers: { Range: "bytes=0-9" } }),
        ),
      ),
    );
    t.add(built(await send(rig, "/shell.js?v=1", req("/shell.js?v=1"))));
    for (const m of ["POST", "PUT", "DELETE"])
      t.add((await send(rig, `/shell.js ${m} (405)`, req("/shell.js", { method: m }))).lines);
    for (const p of [
      "/l-uk.00000000.json",
      "/s-uk.00000000.json",
      "/share.00000000.js",
      "/_headers",
      "/nope.txt",
      "/index.htm",
    ]) {
      t.add((await send(rig, `${p} (404)`, req(p))).lines);
    }
    t.add((await send(rig, "/nope.txt HEAD (404)", req("/nope.txt", { method: "HEAD" }))).lines);
    await t.check();
  });

  it("paths no route takes, discovery, /mcp's gate, an unknown host", async () => {
    const t = new Table(
      "shell-files.misc",
      "The shell host's paths that no route takes, the OAuth discovery documents, /mcp without Access, and an unknown host. " +
        "Since decision 128 some of these paths are the shell: a card address (/<id>, /<id>/<place>) and a link with a place " +
        "after its token (/<id>/<token>/<place>).",
    );
    const id = "rtsf00000001";
    const tok = "AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA";
    for (const p of [
      "/a/b",
      `/${id}`,
      `/${id}/`,
      `/${id}/${tok}/x.json`,
      `/${id}/${tok}/data.json/`,
      `/${id}/${tok}/index.md/`,
      `/${id}/${tok}/a/b`,
      `/${id}/${"x".repeat(201)}/`,
      `/${id}/to%7Eken/`,
      "/api",
      `/api/${id}`,
      `/api/${id}/files/x`,
      "/ws",
      "/up",
      "/mcp/x",
      "/.well-known/security.txt",
    ]) {
      t.add((await send(rig, `${p}`, req(p), { bodies })).lines);
    }
    t.add((await send(rig, "/a/b HEAD", req("/a/b", { method: "HEAD" }))).lines);
    for (const p of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
    ]) {
      t.add((await send(rig, p, req(p))).lines);
    }
    t.add(
      (
        await send(
          rig,
          "/mcp without Access (401)",
          req("/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
        )
      ).lines,
    );
    t.add((await send(rig, "/mcp GET without Access (401)", req("/mcp"))).lines);
    t.add((await send(rig, "an unknown host (404)", req("/", { host: "https://other.example.com" }))).lines);
    t.add(
      (await send(rig, "an unknown host, HEAD (404)", req("/x", { host: "https://other.example.com", method: "HEAD" })))
        .lines,
    );
    t.add((await send(rig, "the zone apex (404)", req("/", { host: "https://example.com" }))).lines);
    t.add(
      (await send(rig, "a subdomain of the content host (404)", req("/", { host: "https://x.u.kartka.example.com" })))
        .lines,
    );
    await t.check();
  });
});

describe("the mutation check", () => {
  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(rig, "shell-files.misc", "an unknown host (404)", () =>
      req("/", { host: "https://other.example.com" }),
    );
  });
});

// mcp tools/pages.ts: the page tools end to end (kartka_publish, kartka_edit, kartka_read, kartka_list, kartka_trash)
// over the real ArtifactDO, SpaceDO and R2, with a fake opens log.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { newArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { extractCacheKey } from "../../../src/view/extract/cache.ts";
import { extractView } from "../../../src/view/extract/index.ts";
import { AGENT_FIX } from "../../../src/view/feedback.ts";
import { artifactStub, type ArtifactStub } from "../../../src/contracts/stubs.ts";
import { artifactPrefixes } from "../../../src/contracts/r2-keys.ts";
import { PUBLISH_FILE_MAX_BYTES } from "../../../src/publish/inputs.ts";
import { FIND_NONE, OUTLINE_HINT, OUTLINE_MISSING, outlineText } from "../../../src/mcp/read.ts";
import { verifyLinkToken } from "../../../src/tokens/mac.ts";
import { cardUrl, openUrl, parseRef } from "@kartka/site/address";
import { McpClient, viaHandler } from "../../support/mcp.ts";
import { PAGE, PNG, PNG_B64, revOf } from "../../support/seed.ts";
import { whenSpaceSynced } from "../../support/sync.ts";
import { signAccess } from "../../support/access.ts";
import { fakeArtifact, memoryFeedback, realDeps } from "../../support/deps.ts";
import { ORIGIN } from "@kartka/site/hosts";

async function client(email: string, deps = realDeps()): Promise<McpClient> {
  return new McpClient(await signAccess(email), { transport: viaHandler(deps) });
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function r2Keys(id: string): Promise<string[]> {
  const [assets] = artifactPrefixes(id as ArtifactId);
  const list = await env.BUCKET.list({ prefix: assets });
  return list.objects.map((o) => o.key).sort();
}

/** Every asset object in R2, of every artifact: a publish that wrote anything raises it. */
async function assetCount(): Promise<number> {
  let n = 0;
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix: "a/", ...(cursor === undefined ? {} : { cursor }) });
    n += page.objects.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return n;
}

async function publish(c: McpClient, title = "Shopping"): Promise<{ id: ArtifactId; version: number; rev: string }> {
  const r = await c.ok("kartka_publish", {
    title,
    files: [
      { path: "index.html", text: PAGE },
      { path: "app.js", text: "console.log('hi');" },
      { path: "img/dot.png", base64: PNG_B64 },
    ],
  });
  // No rev and no file list in the answer (7.1): the tests that need the rev read it from the DO. agent_view comes
  // because index.html is new (7).
  expect(Object.keys(r)).toEqual(["id", "title", "version", "open_url", "agent_view"]);
  const id = r["id"] as ArtifactId;
  return { id, version: r["version"] as number, rev: await revOf(id) };
}

describe("kartka_publish / kartka_edit / kartka_read", () => {
  it("round trip: publish, read, edit, conflict, replace; R2 keeps only the live revision", async () => {
    const deps = realDeps();
    const c = await client("author@example.com", deps);
    const { id, version, rev } = await publish(c);
    expect(version).toBe(1);
    expect(rev).toMatch(/^v1-[a-z0-9]{8}$/);
    expect(await r2Keys(id)).toEqual([
      `a/${id}/${rev}/app.js`,
      `a/${id}/${rev}/img/dot.png`,
      `a/${id}/${rev}/index.html`,
    ]);
    const obj = await env.BUCKET.head(`a/${id}/${rev}/index.html`);
    expect(obj?.httpMetadata?.contentType).toBe("text/html; charset=utf-8");
    expect(obj?.customMetadata?.["sha256"]).toMatch(/^[0-9a-f]{64}$/);

    const read = await c.chunk("kartka_read", { ref: id, path: "index.html" });
    expect(read.body).toBe(PAGE);
    // No null, derivable or internal field: no level for the owner, no rev, type, size or offset; no files, which
    // the outline lists (7.1).
    expect(Object.keys(read.head)).toEqual(["id", "title", "version", "path"]);
    expect(read.head).toMatchObject({ id, title: "Shopping", version: 1, path: "index.html" });
    const outline = await c.chunk("kartka_read", { ref: id });
    expect((outline.head["files"] as { path: string }[]).map((f) => f.path)).toEqual([
      "app.js",
      "img/dot.png",
      "index.html",
    ]);
    // A binary file: its metadata only, no base64 for the model to pay for.
    const png = await c.chunk("kartka_read", { ref: id, path: "img/dot.png" });
    expect(png).toMatchObject({ head: { path: "img/dot.png", binary: true }, body: "" });
    expect(png.head["files"]).toContainEqual({
      path: "img/dot.png",
      size: PNG.byteLength,
      sha: expect.stringMatching(/^[0-9a-f]{8}$/),
    });
    expect((png.head["files"] as unknown[]).length).toBe(3);

    const edited = await c.ok("kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "<h1>Hello</h1>", new: "<h1>Bye</h1>" }],
    });
    expect(edited["version"]).toBe(2);
    await Promise.all(deps.deferred);
    expect(Object.keys(edited)).toEqual(["id", "title", "version", "open_url", "agent_view"]);
    const rev2 = await revOf(id);
    // The old revision is gone; untouched files were carried over byte for byte.
    expect(await r2Keys(id)).toEqual([
      `a/${id}/${rev2}/app.js`,
      `a/${id}/${rev2}/img/dot.png`,
      `a/${id}/${rev2}/index.html`,
    ]);
    expect((await c.chunk("kartka_read", { ref: id, path: "index.html" })).body).toContain("<h1>Bye</h1>");
    expect((await c.chunk("kartka_read", { ref: id, path: "img/dot.png" })).head).toMatchObject({
      version: 2,
      binary: true,
    });

    // Stale base_version: kartka_edit fails before uploading anything.
    const staleEdit = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Bye", new: "Hi" }] });
    expect(staleEdit).toMatchObject({ error: "conflict", version: 2 });

    // Stale replace (kartka_edit replace: true, decision 117): the upload happened and must be removed again.
    const stalePub = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", text: PAGE }],
    });
    expect(stalePub).toMatchObject({ error: "conflict", version: 2, base_version: 1 });
    expect(await r2Keys(id)).toEqual([
      `a/${id}/${rev2}/app.js`,
      `a/${id}/${rev2}/img/dot.png`,
      `a/${id}/${rev2}/index.html`,
    ]);

    // Replace keeps the title unless given, and drops files that are not listed.
    const replaced = await c.ok("kartka_edit", {
      ref: id,
      base_version: 2,
      replace: true,
      files: [{ path: "index.html", text: PAGE }],
    });
    expect(replaced).toMatchObject({ version: 3, title: "Shopping" });
    await Promise.all(deps.deferred);
    expect(await r2Keys(id)).toEqual([`a/${id}/${await revOf(id)}/index.html`]);
  });

  it("deletes the uploaded revision when the commit is refused or throws", async () => {
    const owner = await client("author@example.com");
    const { id, rev } = await publish(owner, "Guarded");
    const live = await r2Keys(id);
    const stranger = await client("intruder@example.com");
    const refused = await stranger.err("kartka_edit", {
      ref: id,
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", text: PAGE }],
    });
    expect(refused["error"]).toBe("not_found");
    expect(await r2Keys(id)).toEqual(live);

    // A commit that throws: the upload goes only when the DO says it is not the live revision.
    const throwingCommit = (liveIsNew: boolean): ArtifactStub => {
      let attempted: string | null = null;
      return fakeArtifact({
        commitVersion: async (_c, input) => {
          attempted = input.rev;
          throw new Error("DO outage");
        },
        getMeta: async () => ({ ok: true, meta: { rev: liveIsNew ? attempted : rev }, access: { ok: true } }),
      });
    };
    const lost = throwingCommit(false);
    const broken = await client("author@example.com", realDeps({ artifact: () => lost }));
    const res = await broken.err("kartka_edit", {
      ref: id,
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", text: PAGE }],
    });
    expect(res["error"]).toBe("internal");
    expect(await r2Keys(id)).toEqual(live);

    const landed = throwingCommit(true);
    const half = await client("author@example.com", realDeps({ artifact: () => landed }));
    expect(
      (
        await half.err("kartka_edit", {
          ref: id,
          base_version: 1,
          replace: true,
          files: [{ path: "index.html", text: PAGE }],
        })
      )["error"],
    ).toBe("internal");
    const kept = (await r2Keys(id)).filter((k) => !live.includes(k));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(new RegExp(`^a/${id}/v2-[a-z0-9]{8}/index\\.html$`));
    await env.BUCKET.delete(kept);
    expect(live.every((k) => k.startsWith(`a/${id}/${rev}/`))).toBe(true);
  });

  it("refuses bad file sets before touching R2 or a DO", async () => {
    const c = await client("author@example.com", realDeps({ artifact: throwingArtifact }));
    const cases: [Record<string, unknown>, string][] = [
      [{ title: "x", files: [{ path: "app.js", text: "1" }] }, "invalid"],
      [{ title: "x", files: [{ path: "../index.html", text: "1" }] }, "invalid"],
      [{ title: "x", files: [{ path: "_f/index.html", text: "1" }] }, "invalid"],
      [
        {
          title: "x",
          files: [
            { path: "index.html", text: "1" },
            { path: "index.html", text: "2" },
          ],
        },
        "invalid",
      ],
      [{ title: "x", files: [{ path: "index.html", text: "1", base64: "MQ==" }] }, "invalid"],
      [{ title: "x", files: [{ path: "index.html", base64: "%%%" }] }, "invalid"],
      [{ title: "x", files: [{ path: "index.html", text: "x".repeat(PUBLISH_FILE_MAX_BYTES + 1) }] }, "too_large"],
      [{ title: "   ", files: [{ path: "index.html", text: "1" }] }, "invalid"],
      [{ files: [{ path: "index.html", text: "1" }] }, "invalid"],
      [{ ref: "abc123def456", files: [{ path: "index.html", text: "1" }] }, "invalid"],
      [{ base_version: 1, title: "x", files: [{ path: "index.html", text: "1" }] }, "invalid"],
    ];
    for (const [args, error] of cases) {
      expect((await c.err("kartka_publish", args))["error"], JSON.stringify(args).slice(0, 80)).toBe(error);
    }
  });

  it("kartka_publish only creates: with ref or base_version it is refused and creates nothing (decision 117)", async () => {
    const deps = realDeps();
    const c = await client("publish-only-creates@example.com", deps);
    const { id, rev } = await publish(c, "Mine");
    await whenSpaceSynced(id);
    const listed = async (): Promise<number> => ((await c.ok("kartka_list", {}))["artifacts"] as unknown[]).length;
    expect(await listed()).toBe(1);
    const objects = await assetCount();
    const reason =
      "kartka_publish only creates; to replace every file: kartka_edit {ref, base_version, files, replace: true}; to make links: link_create";
    const files = [{ path: "index.html", text: PAGE }];
    // The first shape is the dangerous one: a title and inline files and no base_version would create a second
    // artifact if ref were dropped. The guard runs before the links, the title and the files are checked.
    const refused: Record<string, unknown>[] = [
      { ref: id, title: "Copy", files },
      { ref: id, base_version: 1, files },
      { ref: openUrl(id), base_version: 1, title: "Copy", files, links: [{ person: "Alice", level: "view" }] },
      { ref: id, files: [{ path: "index.html", keep: true }] },
      { ref: "", title: "Copy", files },
      // ref is not in the loose schema, so a value of any type comes through to the guard.
      { ref: 42, title: "Copy", files },
    ];
    for (const args of refused) {
      expect(await c.err("kartka_publish", args), JSON.stringify(args).slice(0, 80)).toMatchObject({
        error: "invalid",
        field: "ref",
        reason,
      });
    }
    expect(await c.err("kartka_publish", { base_version: 1, title: "Copy", files })).toMatchObject({
      error: "invalid",
      field: "base_version",
      reason,
    });
    await Promise.all(deps.deferred);
    // Nothing was written: no R2 object, no artifact in the list, no new version of the named one.
    expect(await assetCount()).toBe(objects);
    expect(await listed()).toBe(1);
    expect(await revOf(id)).toBe(rev);
    expect((await c.chunk("kartka_read", { ref: id })).head).toMatchObject({ version: 1, title: "Mine" });
    // The control: the same counts see a real create.
    const made = await c.ok("kartka_publish", { title: "Second", files });
    await whenSpaceSynced(made["id"] as string);
    expect(await listed()).toBe(2);
    expect(await assetCount()).toBe(objects + 1);
  });

  it("kartka_edit replace: true makes files the whole file set: keep, a title, the rest deleted; stale is a conflict", async () => {
    const deps = realDeps();
    const c = await client("edit-replace@example.com", deps);
    const { id } = await publish(c, "Before");
    const page = `${PAGE}<!-- replaced -->`;
    const stale = await c.err("kartka_edit", {
      ref: id,
      base_version: 2,
      replace: true,
      files: [{ path: "index.html", text: page }],
    });
    expect(stale).toMatchObject({ error: "conflict", version: 1, base_version: 2 });
    // links (copied from an old kartka_publish replace) is refused, not dropped without a word, and writes nothing.
    const rev1 = await revOf(id);
    const withLinks = {
      ref: id,
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", text: page }],
      links: [{ person: "Alice", level: "data" }],
    };
    expect(await c.err("kartka_edit", withLinks)).toMatchObject({
      error: "invalid",
      field: "links",
      reason: "kartka_edit makes no links; link_create makes them",
    });
    await Promise.all(deps.deferred);
    expect(await revOf(id)).toBe(rev1);
    expect(await c.ok("link_list", { ref: id })).toMatchObject({ links: [] });
    // An empty edits, delete or links list is absent, as models often fill an optional array with [].
    const replaced = await c.ok("kartka_edit", {
      ref: id,
      base_version: 1,
      replace: true,
      title: "After",
      edits: [],
      delete: [],
      links: [],
      files: [
        { path: "index.html", text: page },
        { path: "img/dot.png", keep: true },
      ],
    });
    expect(replaced).toMatchObject({ id, version: 2, title: "After", open_url: cardUrl(id, "After") });
    expect(replaced).not.toHaveProperty("links");
    await Promise.all(deps.deferred);
    // app.js was not named, so it is gone; the kept PNG is the same bytes without being sent again.
    const rev2 = await revOf(id);
    expect(await r2Keys(id)).toEqual([`a/${id}/${rev2}/img/dot.png`, `a/${id}/${rev2}/index.html`]);
    expect((await c.chunk("kartka_read", { ref: id, path: "index.html" })).body).toBe(page);
    const png = await env.BUCKET.get(`a/${id}/${rev2}/img/dot.png`);
    expect(new Uint8Array((await png?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PNG);
    // Without title the title stays; a stale base_version after the replace is a conflict too.
    expect(
      await c.ok("kartka_edit", {
        ref: id,
        base_version: 2,
        replace: true,
        files: [{ path: "index.html", keep: true }],
      }),
    ).toMatchObject({ version: 3, title: "After" });
    expect(
      await c.err("kartka_edit", {
        ref: id,
        base_version: 2,
        replace: true,
        files: [{ path: "index.html", keep: true }],
      }),
    ).toMatchObject({
      error: "conflict",
      version: 3,
    });
  });

  it("kartka_edit replace: true with edits, path or delete, or without files, and kartka_edit with links, is refused before any DO request", async () => {
    const c = await client("edit-replace-mixed@example.com", realDeps({ artifact: throwingArtifact }));
    const ref = newArtifactId();
    const files = [{ path: "index.html", text: PAGE }];
    const only = expect.stringContaining("replace: true takes files");
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        { replace: true, files, edits: [{ old: "Hello", new: "Hi" }] },
        { field: "edits", reason: only },
      ],
      [
        { replace: true, files, path: "index.html" },
        { field: "path", reason: only },
      ],
      [
        { replace: true, files, delete: ["app.js"] },
        { field: "delete", reason: only },
      ],
      [{ replace: true }, { field: "files", reason: expect.stringContaining("every file of the new version") }],
      [{ replace: true, files: [] }, { field: "files" }],
      // title only renames with replace: true; a plain edit would drop it without a word.
      [
        { title: "New", edits: [{ old: "Hello", new: "Hi" }] },
        { field: "title", reason: "title changes only with replace: true" },
      ],
      [{ replace: false, title: "New", files }, { field: "title" }],
      // kartka_edit makes no links, with or without replace (decision 117); the loose schema keeps the key for this.
      [
        { replace: true, files, links: [{ person: "Alice", level: "data" }] },
        { field: "links", reason: "kartka_edit makes no links; link_create makes them" },
      ],
      [{ edits: [{ old: "Hello", new: "Hi" }], links: [{ person: "Alice", level: "view" }] }, { field: "links" }],
      [{ files, links: "Alice" }, { field: "links" }],
    ];
    for (const [args, details] of cases) {
      expect(
        await c.err("kartka_edit", { ref, base_version: 1, ...args }),
        JSON.stringify(args).slice(0, 80),
      ).toMatchObject({ error: "invalid", ...details });
    }
  });

  it("kartka_edit needs exactly one match per edit", async () => {
    const c = await client("author@example.com");
    const { id } = await publish(c, "Edits");
    const none = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h2>", new: "x" }] });
    // The reason names the next step.
    expect(none).toMatchObject({
      error: "edit_not_found",
      index: 0,
      reason: expect.stringContaining("kartka_read {ref, find}"),
    });
    const many = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<", new: "x" }] });
    expect(many).toMatchObject({ error: "edit_ambiguous", index: 0 });
    const binary = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      path: "img/dot.png",
      edits: [{ old: "a", new: "b" }],
    });
    expect(binary["error"]).toBe("invalid");
    const missing = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      path: "nope.js",
      edits: [{ old: "a", new: "b" }],
    });
    expect(missing["error"]).toBe("not_found");
    const secret = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "<h1>Hello</h1>", new: "<h1>AKIAIOSFODNN7EXAMPLE</h1>" }],
    });
    expect(secret["error"]).toBe("secret_detected");
  });

  it("refuses likely secrets with an explanation that does not repeat them", async () => {
    const c = await client("author@example.com", realDeps({ artifact: throwingArtifact }));
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345";
    const res = await c.err("kartka_publish", {
      title: "Leaky",
      files: [{ path: "index.html", text: `<script>\nconst KEY = "${key}";\n</script>` }],
    });
    expect(res["error"]).toBe("secret_detected");
    expect(res["findings"]).toEqual([
      { path: "index.html", line: 2, kind: "anthropic_key", why: "an Anthropic API key" },
    ]);
    expect(JSON.stringify(res)).not.toContain(key);
  });

  it("allows ordinary pages with CDN scripts and SRI hashes", async () => {
    const c = await client("author@example.com");
    const html =
      '<!doctype html><script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js" ' +
      'integrity="sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC" crossorigin="anonymous"></script>' +
      '<input type="password" placeholder="password"><script>const token = null; const apiKey = "";</script>';
    const r = await c.ok("kartka_publish", { title: "Chart", files: [{ path: "index.html", text: html }] });
    expect(r["version"]).toBe(1);
  });
});

// A DO stub that fails the test if touched: proves a check happened before any DO request.
const throwingArtifact = (): ArtifactStub => {
  throw new Error("a DO was touched");
};

describe("agent_view (ARCHITECTURE 7)", () => {
  const DESC = `<meta name="description" content="A synthetic test page.">`;
  const listPage = (n: number): string =>
    `<!doctype html><html><head><title>List</title>${DESC}</head><body><h1>List</h1><ul>` +
    `${Array.from({ length: n }, (_, i) => `<li>Item ${i}</li>`).join("")}</ul></body></html>`;
  const islandJson = (ids: string[]): string => JSON.stringify(ids.map((id) => ({ id, name: `Name of ${id}` })));
  const shopPage = (ids: string[], h1 = "Shop"): string =>
    `<!doctype html><html><head><title>Shop</title>${DESC}</head><body><h1>${h1}</h1>` +
    `<script type="application/json" id="items">${islandJson(ids)}</script>` +
    `<script type="text/markdown" data-k-notes>ticks/<item id> with done: true means bought.</script>` +
    `<script>const items = JSON.parse(document.getElementById("items").textContent);</script></body></html>`;
  type View = { chars?: number; warnings?: { code: string; where?: string; fix: string }[]; preview?: string };
  const view = (r: Record<string, unknown>): View | undefined => r["agent_view"] as View | undefined;
  const codes = (r: Record<string, unknown>): string[] => (view(r)?.warnings ?? []).map((w) => w.code);

  /** Real deps that count agentView calls and R2 reads and writes; agentView can be made to throw. */
  function watched(opts: { failAgentView?: boolean } = {}) {
    const calls = { agentView: 0, gets: 0, puts: 0 };
    const feedback = memoryFeedback();
    const bind = <T extends object>(target: T, prop: string | symbol): unknown => {
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    };
    const deps = realDeps({
      agentFeedback: feedback,
      artifact: (id) =>
        new Proxy(artifactStub(env.ARTIFACT, id), {
          get(target, prop) {
            // A DO stub's methods cannot be bound: forward each call instead.
            const stub = target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
            if (prop !== "agentView") return (...args: unknown[]) => stub[prop]?.(...args);
            return async (...args: Parameters<ArtifactStub["agentView"]>) => {
              calls.agentView++;
              if (opts.failAgentView) throw new Error("DO outage");
              return target.agentView(...args);
            };
          },
        }),
      bucket: new Proxy(env.BUCKET, {
        get(target, prop) {
          if (prop === "get") calls.gets++;
          if (prop === "put") calls.puts++;
          return bind(target, prop);
        },
      }),
    });
    return { deps, calls, feedback };
  }

  it("comes with a new or changed index.html only; the new extract goes into the cache", async () => {
    const { deps, calls, feedback } = watched();
    const c = await client("agent-view@example.com", deps);
    const pub = await c.ok("kartka_publish", {
      title: "Shopping",
      files: [
        { path: "index.html", text: PAGE },
        { path: "app.js", text: "console.log('hi');" },
      ],
    });
    const id = pub["id"] as ArtifactId;
    // A create: the warnings and the preview; chars only next to a warning that it explains (7).
    expect(view(pub)).toEqual({
      warnings: [{ code: "no_description", fix: AGENT_FIX.no_description }],
      preview: expect.stringContaining("Hello"),
    });
    expect(Object.keys(pub)).toEqual(["id", "title", "version", "open_url", "agent_view"]);
    // No null in agent_view (7.1): a warning without a place has no where.
    expect(JSON.stringify(view(pub))).not.toContain("null");
    expect(feedback.cache.has(`${id}/${await revOf(id)}`)).toBe(true);

    // index.html kept or unchanged: no field, no extract.
    const js = await c.ok("kartka_edit", {
      ref: id,
      base_version: 1,
      path: "app.js",
      edits: [{ old: "hi", new: "bye" }],
    });
    expect(js).not.toHaveProperty("agent_view");
    const added = await c.ok("kartka_edit", { ref: id, base_version: 2, files: [{ path: "b.css", text: "a{}" }] });
    expect(added).not.toHaveProperty("agent_view");
    const kept = await c.ok("kartka_edit", {
      ref: id,
      base_version: 3,
      replace: true,
      files: [
        { path: "index.html", keep: true },
        { path: "b.css", keep: true },
      ],
    });
    expect(kept).not.toHaveProperty("agent_view");
    const same = await c.ok("kartka_edit", {
      ref: id,
      base_version: 4,
      replace: true,
      files: [
        { path: "index.html", text: PAGE },
        { path: "b.css", keep: true },
      ],
    });
    expect(same).not.toHaveProperty("agent_view");
    expect(feedback.cache.size).toBe(1);

    // A changed index.html: by edits, by files, by a full replace without the base manifest. With no warning, the
    // field comes only when the page part's length moved by 20 % or more: then it holds the preview alone.
    const edited = await c.ok("kartka_edit", {
      ref: id,
      base_version: 5,
      edits: [{ old: "<head>", new: `<head>${DESC}` }],
    });
    expect(view(edited)).toEqual({ preview: expect.stringContaining("Description: A synthetic test page.") });
    const byFile = await c.ok("kartka_edit", {
      ref: id,
      base_version: 6,
      files: [{ path: "index.html", text: listPage(3) }],
    });
    expect(view(byFile)).toEqual({ preview: expect.stringContaining("Item 2") });
    const small = await c.ok("kartka_edit", {
      ref: id,
      base_version: 7,
      edits: [{ old: "Item 1<", new: "Item one<" }],
    });
    expect(small).not.toHaveProperty("agent_view");
    expect(Object.keys(small)).toEqual(["id", "title", "version", "open_url"]);
    const replaced = await c.ok("kartka_edit", {
      ref: id,
      base_version: 8,
      replace: true,
      files: [{ path: "index.html", text: PAGE }],
    });
    expect(codes(replaced)).toEqual(["no_description"]);
    expect(view(replaced)?.preview).toContain("Hello");
    expect(calls.agentView).toBe(0);
  });

  it("an unknown previous extract gives the preview: a replace that empties the page after a cache miss", async () => {
    const { deps, feedback } = watched();
    const c = await client("agent-cold@example.com", deps);
    const pub = await c.ok("kartka_publish", { title: "List", files: [{ path: "index.html", text: listPage(40) }] });
    // The extract of version 1 is gone: another data centre, an eviction or an EXTRACT_VERSION bump.
    feedback.cache.clear();
    const empty = `<!doctype html><html><head><title>List</title>${DESC}</head><body><div id="app">Loading…</div><script>render(db);</script></body></html>`;
    const replaced = await c.ok("kartka_edit", {
      ref: pub["id"],
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", text: empty }],
    });
    expect(view(replaced)).toEqual({ preview: expect.stringContaining("Loading…") });
  });

  it("an extract that throws drops the field, never the publish", async () => {
    const throwing = { ...memoryFeedback(), extract: async () => Promise.reject(new Error("extractor bug")) };
    const c = await client("agent-throw@example.com", realDeps({ agentFeedback: throwing }));
    const pub = await c.ok("kartka_publish", { title: "Throws", files: [{ path: "index.html", text: PAGE }] });
    expect(pub["version"]).toBe(1);
    expect(pub).not.toHaveProperty("agent_view");
    expect(throwing.cache.size).toBe(0);
  });

  it("{{ in a notes block refuses with invalid before any R2 write", async () => {
    const { deps, calls } = watched();
    const c = await client("agent-notes@example.com", deps);
    const bad = shopPage(["bread"]).replace("means bought.", "means {{done}}.");
    const refused = await c.err("kartka_publish", { title: "Notes", files: [{ path: "index.html", text: bad }] });
    expect(refused).toMatchObject({
      error: "invalid",
      path: "index.html",
      reason: "Notes are not a template: remove {{ from the data-k-notes block.",
    });
    expect(calls.puts).toBe(0);

    const pub = await c.ok("kartka_publish", {
      title: "Notes",
      files: [{ path: "index.html", text: shopPage(["bread"]) }],
    });
    const id = pub["id"] as ArtifactId;
    const live = await r2Keys(id);
    const puts = calls.puts;
    const edit = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "means bought.", new: "means {{x}}." }],
    });
    expect(edit).toMatchObject({ error: "invalid", path: "index.html" });
    expect(calls.puts).toBe(puts);
    expect(await r2Keys(id)).toEqual(live);
    // {{ elsewhere in the page is not a notes template.
    const fine = await c.ok("kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "<h1>Shop</h1>", new: "<h1>Shop {{ }}</h1>" }],
    });
    expect(fine["version"]).toBe(2);
  });

  it("content_dropped: from the base text of an edit, from the cache on a replace; a cache miss reads no R2", async () => {
    const { deps, calls, feedback } = watched();
    const c = await client("agent-drop@example.com", deps);
    const pub = await c.ok("kartka_publish", { title: "List", files: [{ path: "index.html", text: listPage(10) }] });
    const id = pub["id"] as ArtifactId;
    expect(codes(pub)).toEqual([]);

    // kartka_edit with edits: the base text gives the previous extract, so the cache is not needed.
    feedback.cache.clear();
    const cut = `${Array.from({ length: 3 }, (_, i) => `<li>Item ${i + 7}</li>`).join("")}`;
    const edited = await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: cut, new: "" }] });
    expect(codes(edited)).toEqual(["content_dropped"]);
    expect(view(edited)?.warnings?.[0]?.fix).toBe(AGENT_FIX.content_dropped);
    // chars comes with content_dropped: it is the size of what the view shows now.
    expect(view(edited)?.chars).toEqual(expect.any(Number));

    // A replace (kartka_edit replace: true): the cache entry of the previous rev, written by the publish before.
    expect(
      codes(
        await c.ok("kartka_edit", {
          ref: id,
          base_version: 2,
          replace: true,
          files: [{ path: "index.html", text: listPage(10) }],
        }),
      ),
    ).toEqual([]);
    expect(
      codes(
        await c.ok("kartka_edit", {
          ref: id,
          base_version: 3,
          replace: true,
          files: [{ path: "index.html", text: listPage(7) }],
        }),
      ),
    ).toEqual(["content_dropped"]);

    // A cache miss skips the check: no R2 read at all.
    await c.ok("kartka_edit", {
      ref: id,
      base_version: 4,
      replace: true,
      files: [{ path: "index.html", text: listPage(10) }],
    });
    feedback.cache.clear();
    const gets = calls.gets;
    const miss = await c.ok("kartka_edit", {
      ref: id,
      base_version: 5,
      replace: true,
      files: [{ path: "index.html", text: listPage(7) }],
    });
    expect(codes(miss)).toEqual([]);
    expect(calls.gets).toBe(gets);
    expect(calls.agentView).toBe(0);

    // The cache comes before the base text: a cached extract of the base rev spares the second pass.
    await c.ok("kartka_edit", {
      ref: id,
      base_version: 6,
      replace: true,
      files: [{ path: "index.html", text: listPage(3) }],
    });
    feedback.cache.set(`${id}/${await revOf(id)}`, await extractView(listPage(10)));
    const fromCache = await c.ok("kartka_edit", {
      ref: id,
      base_version: 7,
      edits: [{ old: "Item 0", new: "Item zero" }],
    });
    expect(codes(fromCache)).toEqual(["content_dropped"]);
  });

  it("orphan_state: one agentView as the member when the row ids change; none otherwise; a failure keeps the publish", async () => {
    const { deps, calls } = watched();
    const c = await client("agent-orphan@example.com", deps);
    const pub = await c.ok("kartka_publish", {
      title: "Shop",
      files: [{ path: "index.html", text: shopPage(["bread", "milk", "eggs"]) }],
    });
    const id = pub["id"] as ArtifactId;
    expect(codes(pub)).toEqual([]);
    expect(calls.agentView).toBe(0);
    await c.ok("data_write", {
      ref: id,
      ops: [
        { op: "set", path: "ticks/bread", data: { done: true } },
        { op: "set", path: "ticks/milk", data: { done: false } },
      ],
    });

    // Same row ids: no check.
    const h1 = await c.ok("kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "<h1>Shop</h1>", new: "<h1>Shop today</h1>" }],
    });
    expect(codes(h1)).toEqual([]);
    expect(calls.agentView).toBe(0);

    // "milk" leaves the island while ticks/milk stays: one request, one warning.
    const old = islandJson(["bread", "milk", "eggs"]);
    const moved = await c.ok("kartka_edit", {
      ref: id,
      base_version: 2,
      edits: [{ old, new: islandJson(["bread", "eggs"]) }],
    });
    expect(calls.agentView).toBe(1);
    expect(view(moved)?.warnings).toEqual([{ code: "orphan_state", where: "ticks", fix: AGENT_FIX.orphan_state }]);

    // A replace whose previous extract is in the cache, with new ids that match every document: one request, no warning.
    const back = await c.ok("kartka_edit", {
      ref: id,
      base_version: 3,
      replace: true,
      files: [{ path: "index.html", text: shopPage(["bread", "milk"]) }],
    });
    expect(calls.agentView).toBe(2);
    expect(codes(back)).toEqual([]);

    // agentView fails: the publish and the other warnings stay.
    const broken = watched({ failAgentView: true });
    const b = await client("agent-orphan@example.com", broken.deps);
    const page = shopPage(["bread"]).replace(DESC, "");
    const failed = await b.ok("kartka_edit", {
      ref: id,
      base_version: 4,
      replace: true,
      files: [{ path: "index.html", text: page }],
    });
    expect(broken.calls.agentView).toBe(1);
    expect(failed["version"]).toBe(5);
    expect(codes(failed)).toEqual(["no_description"]);
  });
});

describe("list and trash", () => {
  it("kartka_trash moves to the trash and back with restore: true; both are idempotent; kartka_list lists the pattern once", async () => {
    const c = await client("trash@example.com");
    const { id } = await publish(c, "Trash me");
    const del = await c.ok("kartka_trash", { ref: `${ORIGIN.shell}/open/${id}` });
    expect(Object.keys(del)).toEqual(["id", "purge_at"]);
    expect(Date.parse(del["purge_at"] as string) - Date.now()).toBeGreaterThan(30 * 24 * 3600 * 1000 - 60_000);
    // Again: the same purge time.
    expect(await c.ok("kartka_trash", { ref: id })).toEqual(del);
    expect((await c.err("data_get", { ref: id, path: "a/b" }))["error"]).toBe("trashed");
    await whenSpaceSynced(id);
    const trashed = await c.ok("kartka_list", { trashed: true });
    expect(trashed["open_url"]).toBe(`${ORIGIN.shell}/<id>`);
    const row = (trashed["artifacts"] as Record<string, unknown>[]).find((a) => a["id"] === id);
    // No role: author is the default.
    expect(Object.keys(row ?? {})).toEqual(["id", "title", "updated_at", "trashed_at"]);
    const live = (await c.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    expect(live.map((a) => a["id"])).not.toContain(id);
    expect(await c.ok("kartka_trash", { ref: id, restore: true })).toEqual({ id, restored: true });
    expect(await c.ok("kartka_trash", { ref: id, restore: true })).toEqual({ id, restored: true });
    expect((await c.chunk("kartka_read", { ref: id })).head["version"]).toBe(1);
    await whenSpaceSynced(id);
    const back = (await c.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    // No trashed_at outside the trash, no open_url per item, whole seconds.
    expect(Object.keys(back.find((a) => a["id"] === id) ?? {})).toEqual(["id", "title", "updated_at"]);
    expect(back[0]?.["updated_at"]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    // Only the author.
    const stranger = await client("trash-stranger@example.com");
    expect((await stranger.err("kartka_trash", { ref: id }))["error"]).toBe("not_found");
    // Once the purge has started, restore is refused with a reason and without the restore hint, so the agent does not loop.
    const real = realDeps();
    const purging = await client(
      "trash@example.com",
      realDeps({
        artifact: (aid) =>
          new Proxy(real.artifact(aid), {
            get(t, prop) {
              if (prop === "restore") return async () => ({ ok: false, error: "trashed" });
              if (prop === "then") return undefined;
              return (...a: unknown[]) =>
                (t as unknown as Record<string | symbol, (...x: unknown[]) => unknown>)[prop]?.(...a);
            },
          }),
      }),
    );
    expect(await purging.err("kartka_trash", { ref: id, restore: true })).toEqual({
      error: "trashed",
      reason: "the trash is being emptied; it cannot be restored",
    });
  });
});

describe("through the deployed Worker", () => {
  it("publishes and replaces with production deps; the old revision is deleted in waitUntil", async () => {
    const jwt = await signAccess("worker@example.com");
    const c = new McpClient(jwt);
    const { id } = await publish(c, "Via Worker");
    await c.ok("kartka_edit", { ref: id, base_version: 1, replace: true, files: [{ path: "index.html", text: PAGE }] });
    const want = [`a/${id}/${await revOf(id)}/index.html`];
    let stored = await r2Keys(id);
    for (let i = 0; i < 50 && stored.join() !== want.join(); i++) {
      await new Promise((r) => setTimeout(r, 20));
      stored = await r2Keys(id);
    }
    expect(stored).toEqual(want);
    expect((await c.chunk("kartka_read", { ref: id })).head["version"]).toBe(2);
  });
});

describe("kartka_read: elision, find, known_version (ARCHITECTURE 7.1)", () => {
  // 3,000 bytes decode to 4,000 base64 characters: one run over the 1,024-character floor, shown as 3 KB.
  const PHOTO = b64(new Uint8Array(3000).map((_, i) => (i * 7) & 255));
  const ICON = "iVBORw0KGgo=";
  const HTML =
    `<!doctype html><h1>Car</h1><img alt="Front" src="data:image/jpeg;base64,${PHOTO}">` +
    `<img src="data:image/png;base64,${ICON}"><style>@font-face{src:url(data:font/woff2;charset=utf-8;base64,${PHOTO})}</style>` +
    `<p id="price">Price: 1200 €</p><script>const price = 1200;</script>`;
  const ELIDED = HTML.replaceAll(PHOTO, "…[3 KB elided]");

  async function car(c: McpClient): Promise<ArtifactId> {
    const r = await c.ok("kartka_publish", {
      title: "Car",
      files: [
        { path: "index.html", text: HTML },
        { path: "dot.png", base64: PNG_B64 },
      ],
    });
    return r["id"] as ArtifactId;
  }

  it("elides long inline base64; offsets count the elided text; raw: true keeps it", async () => {
    const deps = realDeps();
    const c = await client("reader@example.com", deps);
    const id = await car(c);
    const read = await c.chunk("kartka_read", { ref: id, path: "index.html" });
    expect(read.body).toBe(ELIDED);
    // A short icon stays as it is.
    expect(read.body).toContain(`data:image/png;base64,${ICON}"`);
    const at = ELIDED.indexOf("Price");
    expect((await c.chunk("kartka_read", { ref: id, offset: at, limit: 5 })).body).toBe("Price");
    const raw = await c.chunk("kartka_read", { ref: id, raw: true });
    expect(raw.body).toBe(HTML);
    expect((await c.chunk("kartka_read", { ref: id, raw: true, offset: HTML.indexOf("Price"), limit: 5 })).body).toBe(
      "Price",
    );
  });

  it("keeps the text in the Cache API per (id, rev, path), elided and raw apart; a publish puts the files it wrote", async () => {
    const deps = realDeps();
    const c = await client("cached@example.com", deps);
    const id = await car(c);
    await Promise.all(deps.deferred);
    // The publish put the elided text: with the object gone from R2 and no read before, it comes from the cache.
    await env.BUCKET.delete(`a/${id}/${await revOf(id)}/index.html`);
    expect((await c.chunk("kartka_read", { ref: id, offset: 10 })).body).toBe(ELIDED.slice(10));
    // raw: true has its own entry, which only a raw read fills.
    expect(await c.err("kartka_read", { ref: id, raw: true })).toMatchObject({
      error: "not_found",
      path: "index.html",
    });
    const other = await car(c);
    expect((await c.chunk("kartka_read", { ref: other, raw: true })).body).toBe(HTML);
    await Promise.all(deps.deferred);
    await env.BUCKET.delete(`a/${other}/${await revOf(other)}/index.html`);
    expect((await c.chunk("kartka_read", { ref: other, raw: true, offset: 10 })).body).toBe(HTML.slice(10));
    // Another path of the same rev is its own entry.
    expect(await c.err("kartka_read", { ref: id, path: "dot.png", find: "x" })).toMatchObject({
      error: "invalid",
      field: "find",
    });
  });

  it("find: snippets with offsets that kartka_edit can use; overlaps join; every match counted", async () => {
    const c = await client("finder@example.com");
    const id = await car(c);
    const r = await c.text("kartka_read", { ref: id, find: "1200", around: 10 });
    const [headLine, ...rest] = r.split("\n");
    const head = JSON.parse(headLine ?? "") as Record<string, unknown>;
    // No title or path: the agent sent the path, and the first piece gave the title (7.1).
    expect(head).toEqual({ id, version: 1, matches: 2 });
    const body = rest.join("\n");
    const one = ELIDED.indexOf("1200") - 10;
    const two = ELIDED.indexOf("1200", one + 11) - 10;
    expect(body).toBe(`@${one}\n${ELIDED.slice(one, one + 24)}\n@${two}\n${ELIDED.slice(two, two + 24)}\n`);
    // Overlapping matches join into one snippet; a match at the start is cut at 0.
    const joined = await c.text("kartka_read", { ref: id, find: "<", around: 2000 });
    expect(JSON.parse(joined.slice(0, joined.indexOf("\n")))["matches"]).toBe((ELIDED.match(/</g) ?? []).length);
    expect(joined.slice(joined.indexOf("\n") + 1)).toBe(`@0\n${ELIDED}\n`);
    // No match is not an error; one line says why (7.1).
    const none = await c.text("kartka_read", { ref: id, find: "nowhere" });
    expect(none).toBe(`${JSON.stringify({ id, version: 1, matches: 0 })}\n${FIND_NONE}`);
    // A matches: 1 text is a valid old for kartka_edit.
    expect(
      await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Price: 1200", new: "Price: 1100" }] }),
    ).toMatchObject({ version: 2 });
    for (const [args, field] of [
      [{ find: "" }, "find"],
      [{ find: "x", offset: 0 }, "find"],
      [{ find: "x", limit: 5 }, "find"],
      [{ find: "x", around: 2001 }, "around"],
      [{ find: "x", around: -1 }, "around"],
      [{ find: "x", path: "dot.png" }, "find"],
    ] as const) {
      expect(await c.err("kartka_read", { ref: id, ...args }), JSON.stringify(args)).toMatchObject({
        error: "invalid",
        field,
      });
    }
  });

  it("known_version: one line while it is current; after a change the file list with each sha, on any piece", async () => {
    const c = await client("poller@example.com");
    const id = await car(c);
    expect(await c.text("kartka_read", { ref: id, known_version: 1 })).toBe(
      JSON.stringify({ id, version: 1, unchanged: true }),
    );
    // known_version spares only a plain read: find and a later piece still answer, and bad input is still invalid.
    expect((await c.chunk("kartka_read", { ref: id, known_version: 1, find: "Price" })).head).toEqual({
      id,
      version: 1,
      matches: 1,
    });
    const piece = await c.chunk("kartka_read", { ref: id, known_version: 1, offset: 5, limit: 4 });
    expect(piece).toEqual({ head: { id, version: 1, next_offset: 9 }, body: ELIDED.slice(5, 9) });
    expect(await c.err("kartka_read", { ref: id, known_version: 1, find: "x", path: "dot.png" })).toMatchObject({
      error: "invalid",
      field: "find",
    });
    const before = (await c.chunk("kartka_read", { ref: id })).head["files"] as { path: string; sha: string }[];
    await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h1>Car</h1>", new: "<h1>Van</h1>" }] });
    const later = await c.chunk("kartka_read", { ref: id, known_version: 1, offset: 5 });
    expect(later.head["version"]).toBe(2);
    const after = later.head["files"] as { path: string; sha: string }[];
    const changed = after.filter((f) => before.find((b) => b.path === f.path)?.sha !== f.sha).map((f) => f.path);
    expect(changed).toEqual(["index.html"]);
    const found = await c.chunk("kartka_read", { ref: id, known_version: 1, find: "Van" });
    expect(found.head).toMatchObject({ matches: 1, files: after });
    // Without a stale known_version, no text piece lists the files, the first one neither: the outline does (7.1).
    for (const args of [{ offset: 5 }, { offset: 0 }, { path: "index.html" }, { known_version: 2, offset: 0 }]) {
      expect((await c.chunk("kartka_read", { ref: id, ...args })).head["files"], JSON.stringify(args)).toBeUndefined();
    }
  });

  it("only ref: the outline from the extract (R2 once, then the cache); any other input reads the text", async () => {
    let gets = 0;
    const deps = realDeps({
      bucket: new Proxy(env.BUCKET, {
        get(target, prop) {
          if (prop === "get") gets++;
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }),
    });
    const c = await client("outline@example.com", deps);
    const html =
      `<!doctype html><html><head><title>Plan</title><meta name="description" content="A synthetic plan."></head><body>` +
      `<h1>Plan</h1><p>First step.</p><script type="application/json" id="steps">[{"id":"s1","name":"One"},{"id":"s2","name":"Two"}]</script>` +
      `<script type="text/markdown" data-k-notes>done/<step id> marks a step done.</script></body></html>`;
    const pub = await c.ok("kartka_publish", {
      title: "Plan",
      files: [
        { path: "index.html", text: html },
        { path: "dot.png", base64: PNG_B64 },
      ],
    });
    const id = pub["id"] as ArtifactId;
    await Promise.all(deps.deferred.splice(0));
    const rev = await revOf(id);
    await caches.default.delete(extractCacheKey(id, rev as never));
    gets = 0;
    const outline = await c.chunk("kartka_read", { ref: id });
    // The header of a first piece without path: every file with its size and sha (7.1).
    expect(Object.keys(outline.head)).toEqual(["id", "title", "version", "files"]);
    expect((outline.head["files"] as { path: string }[]).map((f) => f.path)).toEqual(["dot.png", "index.html"]);
    expect(outline.body).toBe(outlineText(await extractView(html)));
    expect(outline.body.split("\n")).toEqual([
      OUTLINE_HINT,
      "Description: A synthetic plan.",
      expect.stringContaining("Plan"),
      "First step.",
      "Notes: done/\\<step id\\> marks a step done.",
      "Island steps: 2 rows; fields name; ids s1, s2",
    ]);
    expect(gets).toBe(1);
    // The extract went into the Cache API: the next outline reads no R2.
    await Promise.all(deps.deferred.splice(0));
    expect((await c.chunk("kartka_read", { ref: id })).body).toBe(outline.body);
    expect(gets).toBe(1);
    // Any other input reads index.html as text: path, offset, limit, raw, find, known_version.
    for (const args of [{ path: "index.html" }, { offset: 0 }, { limit: 10 }, { raw: true }]) {
      expect(
        (await c.chunk("kartka_read", { ref: id, ...args })).body.startsWith("<!doctype"),
        JSON.stringify(args),
      ).toBe(true);
    }
    // around has an effect only with find: alone, it gives the outline (7.1).
    expect((await c.chunk("kartka_read", { ref: id, around: 400 })).body).toBe(outline.body);
    // Outline text is escaped: as a find it can match nothing, and the answer says why.
    expect(await c.text("kartka_read", { ref: id, find: "done/\\<step id\\>" })).toBe(
      `${JSON.stringify({ id, version: 1, matches: 0 })}\n${FIND_NONE}`,
    );
    // A link sees its level in the header.
    const link = await c.ok("link_create", { ref: id, person: "Ann", level: "view" });
    expect((await c.chunk("kartka_read", { ref: link["url"] as string })).head).toMatchObject({ id, level: "view" });
    // No index.html at the rev (a commit between the two reads): the header and one line.
    const other = (await c.ok("kartka_publish", { title: "Gone", files: [{ path: "index.html", text: html }] }))[
      "id"
    ] as ArtifactId;
    await Promise.all(deps.deferred.splice(0));
    const otherRev = await revOf(other);
    await caches.default.delete(extractCacheKey(other, otherRev as never));
    await env.BUCKET.delete(`a/${other}/${otherRev}/index.html`);
    expect((await c.chunk("kartka_read", { ref: other })).body).toBe(`${OUTLINE_HINT}\n${OUTLINE_MISSING}`);
  });

  it("kartka_publish and kartka_edit refuse text that holds the elision marker, before any write", async () => {
    const c = await client("marker@example.com");
    const id = await car(c);
    const pasted = (await c.chunk("kartka_read", { ref: id, path: "index.html" })).body;
    const pub = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", text: pasted }],
    });
    expect(pub).toMatchObject({ error: "invalid", path: "index.html", reason: expect.stringContaining("raw: true") });
    const fresh = await client("marker@example.com", realDeps({ artifact: throwingArtifact }));
    expect(
      await fresh.err("kartka_publish", { title: "Copy", files: [{ path: "index.html", text: pasted }] }),
    ).toMatchObject({ error: "invalid" });
    const edits = (e: { old: string; new: string }) =>
      fresh.err("kartka_edit", { ref: id, base_version: 1, edits: [e] });
    expect(await edits({ old: "…[3 KB elided]", new: "x" })).toMatchObject({
      error: "invalid",
      path: "index.html",
      index: 0,
      reason: expect.stringContaining("old holds the elided-data marker"),
    });
    expect(await edits({ old: "Car", new: "…[3 KB elided]" })).toMatchObject({
      error: "invalid",
      index: 0,
      reason: expect.stringContaining("raw: true"),
    });
    // A new file's text is checked with the other inputs, after the version check and before any write.
    const added = await c.err("kartka_edit", {
      ref: id,
      base_version: 1,
      files: [{ path: "copy.html", text: pasted }],
    });
    expect(added).toMatchObject({ error: "invalid", path: "copy.html" });
    // The ellipsis may be retyped or dropped, and text sent as base64 is checked too.
    const replace = (file: Record<string, string>) =>
      c.err("kartka_edit", { ref: id, base_version: 1, replace: true, files: [{ path: "index.html", ...file }] });
    expect(await replace({ text: pasted.replaceAll("…[", "...[") })).toMatchObject({
      error: "invalid",
      path: "index.html",
    });
    expect(await replace({ text: pasted.replaceAll("…[", "[") })).toMatchObject({
      error: "invalid",
      path: "index.html",
    });
    const b64Page = b64(new TextEncoder().encode("<p>…[3 KB elided]</p><p>tail</p>"));
    expect(await replace({ base64: b64Page })).toMatchObject({
      error: "invalid",
      path: "index.html",
      reason: expect.stringContaining("raw: true"),
    });
    // A stored file that holds the marker text already (published before the guard) can still be edited elsewhere.
    await env.BUCKET.put(`a/${id}/${await revOf(id)}/index.html`, "<p>…[3 KB elided]</p><p>tail</p>");
    expect(await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "tail", new: "end" }] })).toMatchObject(
      { version: 2 },
    );
  });
});

describe("kartka_publish {links} (ARCHITECTURE 7.1)", () => {
  const files = [{ path: "index.html", text: PAGE }];

  it("makes the share links in the same call, in input order, on a create and on a replace", async () => {
    const c = await client("pub-links@example.com");
    const r = await c.ok("kartka_publish", {
      title: "Shared",
      files,
      links: [
        { person: " Alice ", level: "data" },
        { person: "Bob", level: "view", expires_in: 3600 },
      ],
    });
    const id = r["id"] as ArtifactId;
    expect(Object.keys(r)).toEqual(["id", "title", "version", "open_url", "agent_view", "links"]);
    const links = r["links"] as Record<string, unknown>[];
    expect(links).toEqual([
      { person: "Alice", link_id: expect.any(String), url: expect.any(String) },
      { person: "Bob", link_id: expect.any(String), url: expect.any(String), expires_at: expect.any(String) },
    ]);
    for (const l of links) {
      const ref = parseRef(String(l["url"]));
      if (ref?.kind !== "link") throw new Error("not a person's link");
      expect(await verifyLinkToken(env.K_LINK, id, ref.token)).toMatchObject({ kind: "link", linkId: l["link_id"] });
    }
    // Made in parallel, so link_list may order two links of the same millisecond by id.
    const listed = (await c.ok("link_list", { ref: id }))["links"] as Record<string, unknown>[];
    expect(listed.map((l) => [l["person"], l["level"]]).sort()).toEqual([
      ["Alice", "data"],
      ["Bob", "view"],
    ]);
    // A replace moved to kartka_edit (decision 117), which takes no links: link_create makes them. Its answer has
    // no links field.
    const again = await c.ok("kartka_edit", { ref: id, base_version: 1, replace: true, files });
    expect(again).toMatchObject({ id, version: 2 });
    expect(again).not.toHaveProperty("links");
    // Without links the answer has no links field. A replace without keep does not load the base manifest, so it
    // counts index.html as changed and gives agent_view (7).
    expect(Object.keys(await c.ok("kartka_edit", { ref: id, base_version: 2, replace: true, files }))).toEqual([
      "id",
      "title",
      "version",
      "open_url",
      "agent_view",
    ]);
  });

  it("checks every link before anything is written", async () => {
    const c = await client("pub-links-bad@example.com", realDeps({ artifact: throwingArtifact }));
    const ok = { person: "Alice", level: "view" };
    const cases: [unknown[], Record<string, unknown>][] = [
      [Array.from({ length: 21 }, () => ok), { field: "links", reason: "at most 20 links; link_create makes more" }],
      [[ok, ok, { person: "  ", level: "view" }], { field: "links[2].person" }],
      [[{ person: "x".repeat(65), level: "data" }], { field: "links[0].person" }],
      [[ok, { ...ok, expires_in: 5 }], { field: "links[1].expires_in" }],
      [
        [{ person: "A\u0007B", level: "view" }],
        {
          field: "links[0].person",
          reason: "no control, bidi, line break or invisible format characters (joiners pass)",
        },
      ],
    ];
    for (const [links, details] of cases) {
      expect(await c.err("kartka_publish", { title: "No", files, links }), JSON.stringify(details)).toMatchObject({
        error: "invalid",
        ...details,
      });
    }
    expect(
      await c.err("kartka_publish", { title: "No", files, links: [ok, { person: "A", level: "owner" }] }),
    ).toMatchObject({
      error: "invalid",
      field: "links[1].level",
      reason: "view or data",
    });
    // An empty list is no links (models often fill an optional array with []): the publish goes through.
    const plain = await (await client("pub-links-empty@example.com")).ok("kartka_publish", {
      title: "Empty",
      files,
      links: [],
    });
    expect(Object.keys(plain)).toEqual(["id", "title", "version", "open_url", "agent_view"]);
  });

  it("a link that fails after the commit is reported in its entry, next to the published page", async () => {
    const real = realDeps();
    const deps = realDeps({
      artifact: (id) => {
        const stub = real.artifact(id);
        return new Proxy(stub, {
          get(t, prop) {
            if (prop === "createLink") {
              return async (caller: never, input: { person: string }) => {
                if (input.person === "Bad") return { ok: false, error: "invalid" };
                if (input.person === "Boom") throw new Error("DO outage");
                return t.createLink(caller, input as never);
              };
            }
            // A DO stub's methods are RPC proxies: call them on the stub, never bind them.
            if (prop === "then") return undefined;
            return (...a: unknown[]) =>
              (t as unknown as Record<string | symbol, (...x: unknown[]) => unknown>)[prop]?.(...a);
          },
        });
      },
    });
    const c = await client("pub-links-fail@example.com", deps);
    const r = await c.ok("kartka_publish", {
      title: "Half",
      files,
      links: [
        { person: "Alice", level: "view" },
        { person: "Bad", level: "view" },
        { person: "Boom", level: "data" },
      ],
    });
    const next = "the page is published; make this link with link_create";
    expect(r).toMatchObject({ version: 1, title: "Half" });
    expect(r["links"]).toEqual([
      { person: "Alice", link_id: expect.any(String), url: expect.any(String) },
      { person: "Bad", error: "invalid", reason: next },
      { person: "Boom", error: "internal", reason: next },
    ]);
    // The page is live, with the one link that worked.
    const id = r["id"] as string;
    expect((await c.chunk("kartka_read", { ref: id, path: "index.html" })).body).toBe(PAGE);
    expect(((await c.ok("link_list", { ref: id }))["links"] as unknown[]).length).toBe(1);
  });
});

describe("links between cards at publish (ARCHITECTURE 4.11 items 1-3, 7, 9.11)", () => {
  const DESC = `<meta name="description" content="A synthetic test page.">`;
  const REACH = `<meta name="kartka-reach" content="view">`;
  const card = (body: string, head = ""): string =>
    `<!doctype html><html><head><title>Card</title>${DESC}${head}</head><body>${body}<script src="app.js"></script></body></html>`;
  type View = { warnings: { code: string; where?: string; fix: string }[] };
  const warningsOf = (r: Record<string, unknown>): View["warnings"] | undefined =>
    (r["agent_view"] as View | undefined)?.warnings;

  /** Real deps that count getMeta calls per artifact id; `failFor` makes getMeta of that id throw. */
  function counted(failFor?: string) {
    const getMeta = new Map<string, number>();
    const deps = realDeps({
      artifact: (id) =>
        new Proxy(artifactStub(env.ARTIFACT, id), {
          get(target, prop) {
            const stub = target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
            if (prop !== "getMeta") return (...args: unknown[]) => stub[prop]?.(...args);
            return async (...args: Parameters<ArtifactStub["getMeta"]>) => {
              getMeta.set(id, (getMeta.get(id) ?? 0) + 1);
              if (id === failFor) throw new Error("DO outage");
              return target.getMeta(...args);
            };
          },
        }),
    });
    return { deps, getMeta };
  }

  /** The stored edges and reach of a card, as its DO reads them. */
  async function stored(id: ArtifactId, email: string): Promise<{ links: string[] | undefined; reach: string | null }> {
    const stub = artifactStub(env.ARTIFACT, id);
    const v = await stub.agentView({ kind: "member", email }, { head: true });
    const m = await stub.getMeta({ kind: "member", email });
    if (!v.ok || !m.ok) throw new Error("stored");
    return { links: v.body.links, reach: m.meta.reach };
  }

  async function newCard(c: McpClient, head = REACH, body = "<p>Recipe</p>"): Promise<ArtifactId> {
    const r = await c.ok("kartka_publish", { title: "Card", files: [{ path: "index.html", text: card(body, head) }] });
    return r["id"] as ArtifactId;
  }

  it("warns unknown_card, not_yours and not_reachable after the commit, each once, from getMeta as the publisher", async () => {
    const me = "links-me@example.com";
    const c = await client(me);
    const other = await client("links-other@example.com");
    const reachable = await newCard(c);
    const closed = await newCard(c, "");
    const trashed = await newCard(c);
    await c.ok("kartka_trash", { ref: trashed });
    const theirs = await newCard(other);
    await other.ok("member", { ref: theirs, email: me });
    const stranger = await newCard(other);
    const unknown = newArtifactId();
    const order = [unknown, reachable, closed, theirs, trashed, stranger];
    const { deps, getMeta } = counted();
    const pub = await (await client(me, deps)).ok("kartka_publish", {
      title: "List",
      files: [
        { path: "index.html", text: card(order.map((id, i) => `<a href="kartka:${id}#r${i}">${i}</a>`).join(" ")) },
        { path: "app.js", text: "console.log('list');" },
      ],
    });
    expect(warningsOf(pub)).toEqual([
      { code: "unknown_card", where: unknown, fix: AGENT_FIX.unknown_card },
      { code: "not_yours", where: theirs, fix: AGENT_FIX.not_yours },
      { code: "not_reachable", where: closed, fix: AGENT_FIX.not_reachable },
    ]);
    // One getMeta per edge, none twice.
    for (const id of order) expect(getMeta.get(id), id).toBe(1);
    const list = pub["id"] as ArtifactId;
    expect(await stored(list, me)).toEqual({ links: order, reach: null });
    // A card of both kinds (another author's, not reachable) gives both codes.
    const both = await newCard(other, "");
    await other.ok("member", { ref: both, email: me });
    const again = await c.ok("kartka_edit", {
      ref: list,
      base_version: 1,
      files: [{ path: "index.html", text: card(`<a href="kartka:${both}">x</a>`) }],
    });
    expect(warningsOf(again)?.map((w) => [w.code, w.where])).toEqual([
      ["not_yours", both],
      ["not_reachable", both],
    ]);
    // Clean edges: no warning (the minimal agent_view has no warnings field then); the list itself is reachable now.
    const clean = await c.ok("kartka_edit", {
      ref: list,
      base_version: 2,
      replace: true,
      files: [{ path: "index.html", text: card(`<a href="kartka:${reachable}">ok</a>`, REACH) }],
    });
    expect(warningsOf(clean)).toBeUndefined();
    expect(await stored(list, me)).toEqual({ links: [reachable], reach: "view" });
  });

  it("a small edit whose only news is a link warning answers agent_view with that warning alone (decision 86)", async () => {
    const c = await client("links-minimal@example.com");
    const text = "Shopping for the week. ".repeat(12);
    const pub = await c.ok("kartka_publish", {
      title: "Plain",
      files: [{ path: "index.html", text: card(`<p>${text}</p>`) }],
    });
    expect(warningsOf(pub)).toBeUndefined();
    const unknown = newArtifactId();
    const edit = await c.ok("kartka_edit", {
      ref: pub["id"],
      base_version: 1,
      edits: [{ old: "<p>Shopping", new: `<p><a href="kartka:${unknown}">Shopping</a>` }],
    });
    // No preview (the page part moved by less than 20 %) and no chars: only the warning.
    expect(edit["agent_view"]).toEqual({
      warnings: [{ code: "unknown_card", where: unknown, fix: AGENT_FIX.unknown_card }],
    });
  });

  it("checks only the edges that the publisher vouches for: an edge that another member added keeps its voucher", async () => {
    const me = "links-voucher@example.com";
    const ed = "links-voucher-ed@example.com";
    const c = await client(me);
    const e = await client(ed);
    const mine = await newCard(c);
    const theirs = await newCard(e);
    const pub = await c.ok("kartka_publish", {
      title: "Shared list",
      files: [{ path: "index.html", text: card(`<a href="kartka:${mine}">a</a>`) }],
    });
    const list = pub["id"] as ArtifactId;
    await c.ok("member", { ref: list, email: ed });
    // The editor adds a link to their own card. The author's edge is not theirs to check: the editor cannot open it,
    // but it still works through the author.
    const { deps, getMeta } = counted();
    const byEd = await (await client(ed, deps)).ok("kartka_edit", {
      ref: list,
      base_version: 1,
      files: [{ path: "index.html", text: card(`<a href="kartka:${mine}">a</a> <a href="kartka:${theirs}">b</a>`) }],
    });
    expect(warningsOf(byEd)).toBeUndefined();
    expect([getMeta.get(mine), getMeta.get(theirs)]).toEqual([undefined, 1]);
    // The author's next edit keeps both: only the author's own edge is checked, and the editor's stays the editor's.
    const { deps: d2, getMeta: g2 } = counted();
    const byMe = await (await client(me, d2)).ok("kartka_edit", {
      ref: list,
      base_version: 2,
      files: [{ path: "index.html", text: card(`<a href="kartka:${mine}">A</a> <a href="kartka:${theirs}">B</a>`) }],
    });
    expect(warningsOf(byMe)).toBeUndefined();
    expect([g2.get(mine), g2.get(theirs)]).toEqual([1, undefined]);
    expect(await stored(list, me)).toEqual({ links: [mine, theirs], reach: null });
  });

  it("checks only the first 10 edges, skips a getMeta that throws, and checks nothing without agent_view", async () => {
    const me = "links-ten@example.com";
    const ids = Array.from({ length: 12 }, () => newArtifactId());
    const { deps, getMeta } = counted(ids[0]);
    const pub = await (await client(me, deps)).ok("kartka_publish", {
      title: "Many",
      files: [{ path: "index.html", text: card(ids.map((id) => `<a href="kartka:${id}">x</a>`).join("")) }],
    });
    expect(ids.map((id) => getMeta.get(id) ?? 0)).toEqual([...Array<number>(10).fill(1), 0, 0]);
    // The throw skips ids[0]: the first unknown card is ids[1].
    expect(warningsOf(pub)).toEqual([{ code: "unknown_card", where: ids[1], fix: AGENT_FIX.unknown_card }]);
    const id = pub["id"] as ArtifactId;
    expect((await stored(id, me)).links).toEqual(ids);
    // An edge added in another file, index.html unchanged: stored, but not checked (no agent_view).
    const extra = newArtifactId();
    const { deps: d2, getMeta: g2 } = counted();
    const js = await (await client(me, d2)).ok("kartka_edit", {
      ref: id,
      base_version: 1,
      files: [{ path: "more.json", text: `["kartka:${extra}"]` }],
    });
    expect(js).not.toHaveProperty("agent_view");
    expect(g2.get(extra)).toBeUndefined();
    expect((await stored(id, me)).links).toEqual([...ids, extra]);
  });

  it("edges come from every text file of the version, kept ones included; reach only from a changed index.html", async () => {
    const me = "links-files@example.com";
    const c = await client(me);
    const [inIndex, inJs, inJson, inCss] = [newArtifactId(), newArtifactId(), newArtifactId(), newArtifactId()];
    const pub = await c.ok("kartka_publish", {
      title: "Files",
      files: [
        { path: "index.html", text: card(`<a href="kartka:${inIndex}">a</a>`, REACH) },
        { path: "app.js", text: `const next = "kartka:${inJs}";` },
        { path: "data.json", text: JSON.stringify({ page: `kartka:${inJson}#row1` }) },
        { path: "a.css", text: `/* kartka:${inCss} */` },
        { path: "img/dot.png", base64: PNG_B64 },
      ],
    });
    const id = pub["id"] as ArtifactId;
    // index.html first, then the manifest order (a.css, app.js, data.json).
    expect(await stored(id, me)).toEqual({ links: [inIndex, inCss, inJs, inJson], reach: "view" });
    // An edit of app.js keeps the edges of the kept files and the reach of the kept index.html.
    await c.ok("kartka_edit", {
      ref: id,
      base_version: 1,
      path: "app.js",
      edits: [{ old: `kartka:${inJs}`, new: "nothing" }],
    });
    expect(await stored(id, me)).toEqual({ links: [inIndex, inCss, inJson], reach: "view" });
    // Deleting a file drops its edges; index.html is still kept.
    await c.ok("kartka_edit", { ref: id, base_version: 2, delete: ["data.json"] });
    expect(await stored(id, me)).toEqual({ links: [inIndex, inCss], reach: "view" });
    // A changed index.html without the meta closes the card; its own edges go with it.
    await c.ok("kartka_edit", { ref: id, base_version: 3, files: [{ path: "index.html", text: card("<p>none</p>") }] });
    expect(await stored(id, me)).toEqual({ links: [inCss], reach: null });
    // "data" opens it for writes too.
    await c.ok("kartka_edit", {
      ref: id,
      base_version: 4,
      edits: [{ old: "</title>", new: `</title><meta name="kartka-reach" content="data">` }],
    });
    expect((await stored(id, me)).reach).toBe("data");
  });

  it("an extract that throws sends reach null (fail closed); the edges still come from the regex", async () => {
    const me = "links-throw@example.com";
    const target = newArtifactId();
    const throwing = { ...memoryFeedback(), extract: async () => Promise.reject(new Error("extractor bug")) };
    const c = await client(me, realDeps({ agentFeedback: throwing }));
    const pub = await c.ok("kartka_publish", {
      title: "Throws",
      files: [{ path: "index.html", text: card(`<a href="kartka:${target}">t</a>`, REACH) }],
    });
    expect(pub).not.toHaveProperty("agent_view");
    expect(await stored(pub["id"] as ArtifactId, me)).toEqual({ links: [target], reach: null });
  });

  it("the secret scan refuses a follow URL (a token of another card) in a page", async () => {
    const c = await client("links-secret@example.com");
    const url = `${ORIGIN.shell}/r7m2k9q4x1ba/s3h8p0v6n2cd~AbCdEfGh.${"M".repeat(22)}/`;
    const refused = await c.err("kartka_publish", {
      title: "Leak",
      files: [{ path: "index.html", text: card(`<a href="${url}">x</a>`) }],
    });
    expect(refused).toMatchObject({
      error: "secret_detected",
      findings: [{ path: "index.html", kind: "kartka_link" }],
    });
  });
});

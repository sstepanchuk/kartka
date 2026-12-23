// mcp module: tool flows end to end over the real ArtifactDO, SpaceDO and R2, with a fake opens log.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { newArtifactId, type ArtifactId, type FileId, type LinkId } from "@kartka/proto/ids";
import { extractCacheKey, extractView } from "../src/agent/extract.ts";
import { AGENT_FIX } from "../src/agent/feedback.ts";
import { artifactPrefixes, artifactStub, type ArtifactStub } from "../src/contracts.ts";
import { PUBLISH_FILE_MAX_BYTES } from "../src/publish.ts";
import { OPENS_GROUPS_MAX } from "../src/mcp/opens.ts";
import { FIND_NONE, OUTLINE_HINT, OUTLINE_MISSING, outlineText } from "../src/mcp/read.ts";
import { mintLinkToken, parseRef, verifyContentToken, verifyLinkToken } from "../src/tokens.ts";
import { Client, PAGE, PNG, PNG_B64, accessJwt, installAccessKeys, memoryFeedback, realDeps, revOf, spaceSynced, type Keys } from "./mcp-helpers.ts";
import { HOST, ORIGIN } from "../src/hosts.ts";

let keys: Keys;
beforeAll(async () => {
  keys = await installAccessKeys();
});

async function client(email: string, deps = realDeps()): Promise<Client> {
  return new Client(await accessJwt(keys.privateKey, { email }), deps);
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

async function publish(c: Client, title = "Shopping"): Promise<{ id: ArtifactId; version: number; rev: string }> {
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
    expect(await r2Keys(id)).toEqual([`a/${id}/${rev}/app.js`, `a/${id}/${rev}/img/dot.png`, `a/${id}/${rev}/index.html`]);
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
    expect((outline.head["files"] as { path: string }[]).map((f) => f.path)).toEqual(["app.js", "img/dot.png", "index.html"]);
    // A binary file: its metadata only, no base64 for the model to pay for.
    const png = await c.chunk("kartka_read", { ref: id, path: "img/dot.png" });
    expect(png).toMatchObject({ head: { path: "img/dot.png", binary: true }, body: "" });
    expect(png.head["files"]).toContainEqual({ path: "img/dot.png", size: PNG.byteLength, sha: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect((png.head["files"] as unknown[]).length).toBe(3);

    const edited = await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h1>Hello</h1>", new: "<h1>Bye</h1>" }] });
    expect(edited["version"]).toBe(2);
    await Promise.all(deps.deferred);
    expect(Object.keys(edited)).toEqual(["id", "title", "version", "open_url", "agent_view"]);
    const rev2 = await revOf(id);
    // The old revision is gone; untouched files were carried over byte for byte.
    expect(await r2Keys(id)).toEqual([`a/${id}/${rev2}/app.js`, `a/${id}/${rev2}/img/dot.png`, `a/${id}/${rev2}/index.html`]);
    expect((await c.chunk("kartka_read", { ref: id, path: "index.html" })).body).toContain("<h1>Bye</h1>");
    expect((await c.chunk("kartka_read", { ref: id, path: "img/dot.png" })).head).toMatchObject({ version: 2, binary: true });

    // Stale base_version: kartka_edit fails before uploading anything.
    const staleEdit = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Bye", new: "Hi" }] });
    expect(staleEdit).toMatchObject({ error: "conflict", version: 2 });

    // Stale publish: the upload happened and must be removed again.
    const stalePub = await c.err("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: PAGE }] });
    expect(stalePub).toMatchObject({ error: "conflict", version: 2, base_version: 1 });
    expect(await r2Keys(id)).toEqual([`a/${id}/${rev2}/app.js`, `a/${id}/${rev2}/img/dot.png`, `a/${id}/${rev2}/index.html`]);

    // Replace keeps the title unless given, and drops files that are not listed.
    const replaced = await c.ok("kartka_publish", { ref: id, base_version: 2, files: [{ path: "index.html", text: PAGE }] });
    expect(replaced).toMatchObject({ version: 3, title: "Shopping" });
    await Promise.all(deps.deferred);
    expect(await r2Keys(id)).toEqual([`a/${id}/${await revOf(id)}/index.html`]);
  });

  it("deletes the uploaded revision when the commit is refused or throws", async () => {
    const owner = await client("author@example.com");
    const { id, rev } = await publish(owner, "Guarded");
    const live = await r2Keys(id);
    const stranger = await client("intruder@example.com");
    const refused = await stranger.err("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: PAGE }] });
    expect(refused["error"]).toBe("not_found");
    expect(await r2Keys(id)).toEqual(live);

    // A commit that throws: the upload goes only when the DO says it is not the live revision.
    const throwingCommit = (liveIsNew: boolean): ArtifactStub => {
      let attempted: string | null = null;
      return {
        commitVersion: async (_c: unknown, input: { rev: string }) => {
          attempted = input.rev;
          throw new Error("DO outage");
        },
        getMeta: async () => ({ ok: true, meta: { rev: liveIsNew ? attempted : rev }, access: { ok: true } }),
      } as unknown as ArtifactStub;
    };
    const lost = throwingCommit(false);
    const broken = await client("author@example.com", realDeps({ artifact: () => lost }));
    const res = await broken.err("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: PAGE }] });
    expect(res["error"]).toBe("internal");
    expect(await r2Keys(id)).toEqual(live);

    const landed = throwingCommit(true);
    const half = await client("author@example.com", realDeps({ artifact: () => landed }));
    expect((await half.err("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: PAGE }] }))["error"]).toBe(
      "internal",
    );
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
      [{ title: "x", files: [{ path: "index.html", text: "1" }, { path: "index.html", text: "2" }] }, "invalid"],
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

  it("kartka_edit needs exactly one match per edit", async () => {
    const c = await client("author@example.com");
    const { id } = await publish(c, "Edits");
    const none = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h2>", new: "x" }] });
    // The reason names the next step.
    expect(none).toMatchObject({ error: "edit_not_found", index: 0, reason: expect.stringContaining("kartka_read {ref, find}") });
    const many = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<", new: "x" }] });
    expect(many).toMatchObject({ error: "edit_ambiguous", index: 0 });
    const binary = await c.err("kartka_edit", { ref: id, base_version: 1, path: "img/dot.png", edits: [{ old: "a", new: "b" }] });
    expect(binary["error"]).toBe("invalid");
    const missing = await c.err("kartka_edit", { ref: id, base_version: 1, path: "nope.js", edits: [{ old: "a", new: "b" }] });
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
    expect(res["findings"]).toEqual([{ path: "index.html", line: 2, kind: "anthropic_key", why: "an Anthropic API key" }]);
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
    const js = await c.ok("kartka_edit", { ref: id, base_version: 1, path: "app.js", edits: [{ old: "hi", new: "bye" }] });
    expect(js).not.toHaveProperty("agent_view");
    const added = await c.ok("kartka_edit", { ref: id, base_version: 2, files: [{ path: "b.css", text: "a{}" }] });
    expect(added).not.toHaveProperty("agent_view");
    const kept = await c.ok("kartka_publish", {
      ref: id,
      base_version: 3,
      files: [
        { path: "index.html", keep: true },
        { path: "b.css", keep: true },
      ],
    });
    expect(kept).not.toHaveProperty("agent_view");
    const same = await c.ok("kartka_publish", {
      ref: id,
      base_version: 4,
      files: [
        { path: "index.html", text: PAGE },
        { path: "b.css", keep: true },
      ],
    });
    expect(same).not.toHaveProperty("agent_view");
    expect(feedback.cache.size).toBe(1);

    // A changed index.html: by edits, by files, by a full replace without the base manifest. With no warning, the
    // field comes only when the page part's length moved by 20 % or more: then it holds the preview alone.
    const edited = await c.ok("kartka_edit", { ref: id, base_version: 5, edits: [{ old: "<head>", new: `<head>${DESC}` }] });
    expect(view(edited)).toEqual({ preview: expect.stringContaining("Description: A synthetic test page.") });
    const byFile = await c.ok("kartka_edit", { ref: id, base_version: 6, files: [{ path: "index.html", text: listPage(3) }] });
    expect(view(byFile)).toEqual({ preview: expect.stringContaining("Item 2") });
    const small = await c.ok("kartka_edit", { ref: id, base_version: 7, edits: [{ old: "Item 1<", new: "Item one<" }] });
    expect(small).not.toHaveProperty("agent_view");
    expect(Object.keys(small)).toEqual(["id", "title", "version", "open_url"]);
    const replaced = await c.ok("kartka_publish", { ref: id, base_version: 8, files: [{ path: "index.html", text: PAGE }] });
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
    const replaced = await c.ok("kartka_publish", { ref: pub["id"], base_version: 1, files: [{ path: "index.html", text: empty }] });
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
    expect(refused).toMatchObject({ error: "invalid", path: "index.html", reason: "Notes are not a template: remove {{ from the data-k-notes block." });
    expect(calls.puts).toBe(0);

    const pub = await c.ok("kartka_publish", { title: "Notes", files: [{ path: "index.html", text: shopPage(["bread"]) }] });
    const id = pub["id"] as ArtifactId;
    const live = await r2Keys(id);
    const puts = calls.puts;
    const edit = await c.err("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "means bought.", new: "means {{x}}." }] });
    expect(edit).toMatchObject({ error: "invalid", path: "index.html" });
    expect(calls.puts).toBe(puts);
    expect(await r2Keys(id)).toEqual(live);
    // {{ elsewhere in the page is not a notes template.
    const fine = await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h1>Shop</h1>", new: "<h1>Shop {{ }}</h1>" }] });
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

    // kartka_publish: the cache entry of the previous rev, written by the publish before.
    expect(codes(await c.ok("kartka_publish", { ref: id, base_version: 2, files: [{ path: "index.html", text: listPage(10) }] }))).toEqual([]);
    expect(codes(await c.ok("kartka_publish", { ref: id, base_version: 3, files: [{ path: "index.html", text: listPage(7) }] }))).toEqual([
      "content_dropped",
    ]);

    // A cache miss skips the check: no R2 read at all.
    await c.ok("kartka_publish", { ref: id, base_version: 4, files: [{ path: "index.html", text: listPage(10) }] });
    feedback.cache.clear();
    const gets = calls.gets;
    const miss = await c.ok("kartka_publish", { ref: id, base_version: 5, files: [{ path: "index.html", text: listPage(7) }] });
    expect(codes(miss)).toEqual([]);
    expect(calls.gets).toBe(gets);
    expect(calls.agentView).toBe(0);

    // The cache comes before the base text: a cached extract of the base rev spares the second pass.
    await c.ok("kartka_publish", { ref: id, base_version: 6, files: [{ path: "index.html", text: listPage(3) }] });
    feedback.cache.set(`${id}/${await revOf(id)}`, await extractView(listPage(10)));
    const fromCache = await c.ok("kartka_edit", { ref: id, base_version: 7, edits: [{ old: "Item 0", new: "Item zero" }] });
    expect(codes(fromCache)).toEqual(["content_dropped"]);
  });

  it("orphan_state: one agentView as the member when the row ids change; none otherwise; a failure keeps the publish", async () => {
    const { deps, calls } = watched();
    const c = await client("agent-orphan@example.com", deps);
    const pub = await c.ok("kartka_publish", { title: "Shop", files: [{ path: "index.html", text: shopPage(["bread", "milk", "eggs"]) }] });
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
    const h1 = await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h1>Shop</h1>", new: "<h1>Shop today</h1>" }] });
    expect(codes(h1)).toEqual([]);
    expect(calls.agentView).toBe(0);

    // "milk" leaves the island while ticks/milk stays: one request, one warning.
    const old = islandJson(["bread", "milk", "eggs"]);
    const moved = await c.ok("kartka_edit", { ref: id, base_version: 2, edits: [{ old, new: islandJson(["bread", "eggs"]) }] });
    expect(calls.agentView).toBe(1);
    expect(view(moved)?.warnings).toEqual([{ code: "orphan_state", where: "ticks", fix: AGENT_FIX.orphan_state }]);

    // A replace whose previous extract is in the cache, with new ids that match every document: one request, no warning.
    const back = await c.ok("kartka_publish", { ref: id, base_version: 3, files: [{ path: "index.html", text: shopPage(["bread", "milk"]) }] });
    expect(calls.agentView).toBe(2);
    expect(codes(back)).toEqual([]);

    // agentView fails: the publish and the other warnings stay.
    const broken = watched({ failAgentView: true });
    const b = await client("agent-orphan@example.com", broken.deps);
    const page = shopPage(["bread"]).replace(DESC, "");
    const failed = await b.ok("kartka_publish", { ref: id, base_version: 4, files: [{ path: "index.html", text: page }] });
    expect(broken.calls.agentView).toBe(1);
    expect(failed["version"]).toBe(5);
    expect(codes(failed)).toEqual(["no_description"]);
  });
});

describe("links", () => {
  it("create, list (re-minted URL), use as a non-member at the link's level, revoke", async () => {
    const owner = await client("linker@example.com");
    const other = await client("friend@example.com");
    const { id } = await publish(owner, "Links");

    const data = await owner.ok("link_create", { ref: id, person: "Alice", level: "data" });
    const view = await owner.ok("link_create", { ref: id, person: "Bob", level: "view", expires_in: 3600 });
    // About the new link only (7.1): no id, no nulls; expires_at only when it expires.
    expect(data).toEqual({ link_id: expect.any(String), person: "Alice", level: "data", url: expect.any(String) });
    expect(Object.keys(view)).toEqual(["link_id", "person", "level", "url", "expires_at"]);
    const dataUrl = data["url"] as string;
    const ref = parseRef(dataUrl);
    expect(ref?.kind).toBe("link");
    if (ref?.kind !== "link") throw new Error("unreachable");
    expect(await verifyLinkToken(env.K_LINK, id, ref.token)).toEqual({ kind: "link", linkId: data["link_id"] });

    const listed = await owner.ok("link_list", { ref: id });
    const links = listed["links"] as Record<string, unknown>[];
    expect(links.map((l) => l["link_id"]).sort()).toEqual([data["link_id"], view["link_id"]].sort());
    expect(links.find((l) => l["link_id"] === data["link_id"])?.["url"]).toBe(dataUrl);

    // A non-member acts through the link: data level can write, view level cannot.
    expect((await other.err("data_get", { ref: id, path: "tasks/t1" }))["error"]).toBe("not_found");
    const w = await other.ok("data_write", { ref: dataUrl, ops: [{ op: "set", path: "tasks/t1", data: { title: "Bread" } }] });
    expect(w["versions"]).toEqual([1]);
    const viewWrite = await other.err("data_write", {
      ref: view["url"],
      ops: [{ op: "set", path: "tasks/t2", data: { title: "Milk" } }],
    });
    expect(viewWrite["error"]).toBe("forbidden");
    expect((await other.ok("data_get", { ref: view["url"], path: "tasks/t1" }))["doc"]).toMatchObject({
      data: { title: "Bread" },
      v: 1,
    });
    // Links never grant owner tools.
    expect((await other.err("link_list", { ref: dataUrl }))["error"]).toBe("not_found");
    expect((await other.err("kartka_edit", { ref: dataUrl, base_version: 1, edits: [{ old: "a", new: "b" }] }))["error"]).toBe(
      "not_found",
    );

    // A member who passes a view link still writes as themselves.
    const own = await owner.ok("data_write", { ref: view["url"], ops: [{ op: "set", path: "tasks/t3", data: { x: 1 } }] });
    expect(own["versions"]).toEqual([1]);

    const revoked = await owner.ok("link_revoke", { ref: id, link_id: data["link_id"] });
    expect(typeof revoked["revoked_at"]).toBe("string");
    expect(await owner.err("link_revoke", { ref: id, link_id: "AAAAAAAA" })).toEqual({
      error: "not_found",
      reason: "no such link or artifact; link_list shows the link ids",
    });
    const after = (await owner.ok("link_list", { ref: id }))["links"] as Record<string, unknown>[];
    // A dead link: revoked_at and no url; a live one: url and no revoked_at, never an active field or a null.
    const dead = after.find((l) => l["link_id"] === data["link_id"]);
    expect(Object.keys(dead ?? {})).toEqual(["link_id", "person", "level", "created_at", "revoked_at"]);
    expect(Object.keys(after.find((l) => l["link_id"] === view["link_id"]) ?? {})).toEqual(["link_id", "person", "level", "created_at", "expires_at", "url"]);
    expect((await other.err("data_get", { ref: dataUrl, path: "tasks/t1" }))["error"]).toBe("revoked");
  });

  it("checks a link's MAC and the arguments before any DO", async () => {
    const c = await client("linker@example.com", realDeps({ artifact: throwingArtifact }));
    const forged = `${ORIGIN.shell}/abc123def456/AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA/`;
    expect((await c.err("data_get", { ref: forged, path: "tasks/t1" }))["error"]).toBe("invalid");
    expect((await c.err("data_get", { ref: "abc123def456", path: "tasks" }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: "abc123def456", collection: "tasks/t1" }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: "abc123def456", collection: "t", limit: 0 }))["error"]).toBe("invalid");
    expect((await c.err("data_write", { ref: "abc123def456", ops: [] }))["error"]).toBe("invalid");
    expect((await c.err("data_write", { ref: forged, ops: [{ op: "set", path: "a/b", data: {} }] }))["error"]).toBe("invalid");
    for (const writeId of ["bad key.1", "run-0001", "run-0001.01", "short.1", `${"a".repeat(63)}.1`]) {
      const e = await c.err("data_write", { ref: "abc123def456", ops: [{ op: "set", path: "a/b", data: {} }], writeId });
      expect(e, writeId).toMatchObject({ error: "invalid", field: "writeId" });
    }
    // A path that is not collection/id names the op and the form (documents in answers carry only their id).
    const bare = await c.err("data_write", { ref: "abc123def456", ops: [{ op: "set", path: "a/b", data: {} }, { op: "delete", path: "t1" }] });
    expect(bare).toEqual({ error: "invalid", field: "ops[1].path", reason: 'collection/id, e.g. "tasks/t1"' });
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ op: "delete", path: `a/${i}` }));
    expect((await c.err("data_write", { ref: "abc123def456", ops: tooMany }))["error"]).toBe("too_large");
    expect((await c.err("link_revoke", { ref: "abc123def456", link_id: "no" }))["error"]).toBe("invalid");
    expect((await c.err("link_create", { ref: "abc123def456", person: " ", level: "view" }))["error"]).toBe("invalid");
    expect((await c.err("link_create", { ref: "abc123def456", person: "A", level: "view", expires_in: 5 }))["error"]).toBe(
      "invalid",
    );
    expect((await c.err("kartka_read", { ref: `${ORIGIN.shell}/invite/abc123def456/AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA` }))["error"]).toBe(
      "invalid",
    );
  });

  it("link_log: a summary row per link or member by default; events: true lists each open (7.1)", async () => {
    const deps = realDeps();
    const owner = await client("logger@example.com", deps);
    const { id } = await publish(owner, "Log");
    const link = await owner.ok("link_create", { ref: id, person: "Alice", level: "view" });
    const lid = link["link_id"] as string;
    const at = Date.UTC(2026, 11, 20, 10, 0, 0);
    deps.opensFake.events = [
      { at, via: "ws", subject: "link", id: lid, person: "Alice", country: "DE" },
      { at: at - 1000, via: "data.json", subject: "link", id: lid, person: "Alice", country: null },
      // The owner looked at Alice's link as a card in Claude (4.7): told apart from Alice opening it.
      { at: at - 2000, via: "chat", subject: "link", id: lid, person: "Alice", country: "DE" },
      { at: at + 500, via: "ws", subject: "member", id: "m-internal", person: "logger", country: null },
    ];
    // The summary: newest last open first; a member row has no id (a member id is internal).
    expect(await owner.ok("link_log", { ref: id })).toEqual({
      id,
      people: [
        { person: "logger", member: true, opens: 1, first: "2026-12-20T10:00:00Z", last: "2026-12-20T10:00:00Z", via: ["ws"] },
        {
          person: "Alice",
          link_id: lid,
          opens: 3,
          first: "2026-12-20T09:59:58Z",
          last: "2026-12-20T10:00:00Z",
          via: ["chat", "data.json", "ws"],
          countries: ["DE"],
        },
      ],
    });
    expect(deps.opensFake.calls.at(-1)).toEqual({ artifactId: id, opts: { summary: true } });
    await owner.ok("link_log", { ref: id, link_id: lid, since: "2026-12-01T00:00:00Z" });
    expect(deps.opensFake.calls.at(-1)).toEqual({ artifactId: id, opts: { summary: true, id: lid, since: Date.UTC(2026, 11, 1) } });

    const log = await owner.ok("link_log", { ref: id, link_id: lid, since: "2026-12-01T00:00:00Z", events: true, limit: 10 });
    expect(log).toEqual({
      id,
      events: [
        { at: "2026-12-20T10:00:00Z", person: "Alice", via: "ws", link_id: lid, country: "DE" },
        { at: "2026-12-20T09:59:59Z", person: "Alice", via: "data.json", link_id: lid },
        { at: "2026-12-20T09:59:58Z", person: "Alice", via: "chat", link_id: lid, country: "DE" },
      ],
    });
    expect(deps.opensFake.calls.at(-1)).toEqual({ artifactId: id, opts: { limit: 11, id: lid, since: Date.UTC(2026, 11, 1) } });
    const all = (await owner.ok("link_log", { ref: id, events: true }))["events"] as Record<string, unknown>[];
    expect(all[0]).toEqual({ at: "2026-12-20T10:00:00Z", person: "logger", via: "ws", member: true });

    // limit and cursor page the raw events only.
    for (const extra of [{ limit: 10 }, { cursor: "eyJrIjoibyJ9" }]) {
      const e = await owner.err("link_log", { ref: id, ...extra });
      expect(e).toMatchObject({ error: "invalid", field: Object.keys(extra)[0], reason: "limit and cursor page the raw events: add events: true" });
    }
    expect((await owner.err("link_log", { ref: id, since: "yesterday" }))["error"]).toBe("invalid");
  });

  it("link_log checks access and queries the log together; a refusal wins over the query's answer or error", async () => {
    const deps = realDeps();
    const owner = await client("log-race@example.com", deps);
    const { id } = await publish(owner, "Race");
    deps.opensFake.events = [{ at: Date.UTC(2026, 11, 20), via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: null }];
    const stranger = await client("nosy@example.com", deps);
    for (const events of [false, true]) {
      const e = await stranger.err("link_log", { ref: id, events });
      expect(e).toMatchObject({ error: "not_found" });
      expect(JSON.stringify(e)).not.toContain("Alice");
    }
    // The query fails while the access check refuses: the refusal is the answer, not internal.
    const broken = { list: () => Promise.reject(new Error("AE down")), summary: () => Promise.reject(new Error("AE down")) };
    const nosy = await client("nosy@example.com", realDeps({ opens: broken }));
    expect(await nosy.err("link_log", { ref: id })).toMatchObject({ error: "not_found" });
    expect(await nosy.err("link_log", { ref: id, events: true })).toMatchObject({ error: "not_found" });
    // For the owner the query's failure stays a failure.
    const mine = await client("log-race@example.com", realDeps({ opens: broken }));
    expect((await mine.err("link_log", { ref: id }))["error"]).toBe("internal");
  });

  it("link_log sets cut when the query hit its group cap", async () => {
    const at = Date.UTC(2026, 11, 20);
    const groups = Array.from({ length: OPENS_GROUPS_MAX }, (_, i) => ({
      subject: "link" as const,
      id: "AbCdEfGh",
      person: "Alice",
      via: "ws" as const,
      country: `C${i}`,
      opens: 1,
      first: at - i * 1000,
      last: at - i * 1000,
    }));
    const deps = realDeps();
    deps.opens = { list: async () => [], summary: async () => groups };
    const c = await client("log-cut@example.com", deps);
    const { id } = await publish(c, "Cut");
    const r = await c.ok("link_log", { ref: id });
    expect(r["cut"]).toBe(true);
    expect((r["people"] as Record<string, unknown>[])[0]).toMatchObject({ person: "Alice", opens: OPENS_GROUPS_MAX });
  });
});

describe("data tools", () => {
  it("ifVersion on existing documents, conflicts with the current doc, retries with writeId, since", async () => {
    const c = await client("data@example.com");
    const { id } = await publish(c, "Data");
    const first = await c.ok("data_write", { ref: id, ops: [{ op: "set", path: "tasks/t1", data: { title: "Bread", n: 1 } }] });
    const seq1 = first["seq"] as number;
    expect(first).toEqual({ id, versions: [1], seq: seq1 });

    const noVersion = await c.err("data_write", { ref: id, ops: [{ op: "update", path: "tasks/t1", data: { n: 2 } }] });
    expect(noVersion).toMatchObject({ error: "conflict", index: 0, path: "tasks/t1", current: { v: 1, data: { title: "Bread", n: 1 } } });
    const stale = await c.err("data_write", { ref: id, ops: [{ op: "update", path: "tasks/t1", data: { n: 2 }, ifVersion: 7 }] });
    expect(stale).toMatchObject({ error: "conflict", current: { v: 1 } });
    // update of a missing document: the next step, not the hint about artifacts.
    expect(await c.err("data_write", { ref: id, ops: [{ op: "update", path: "tasks/none", data: { n: 1 }, ifVersion: 0 }] })).toEqual({
      error: "not_found",
      index: 0,
      path: "tasks/none",
      reason: "update needs an existing document; set creates one",
    });

    const args = {
      ref: id,
      ops: [
        { op: "update", path: "tasks/t1", data: { n: 2 }, ifVersion: 1 },
        { op: "set", path: "tasks/t2", data: { title: "Milk" }, ifVersion: 0 },
      ],
      writeId: "run-0001.1",
    };
    const w = await c.ok("data_write", args);
    expect(w).not.toHaveProperty("replayed");
    const again = await c.ok("data_write", args);
    expect(again).toMatchObject({ replayed: true, versions: w["versions"] });
    // Without a writeId, the same retry is a conflict that shows the current document.
    const { writeId: _, ...bare } = args;
    expect(await c.err("data_write", bare)).toMatchObject({ error: "conflict", index: 0, current: { v: 2 } });

    // The agent sent the path: the answer has no path, id or per-document seq (7.1).
    const got = await c.ok("data_get", { ref: id, path: "tasks/t1" });
    expect(got).toEqual({ id, doc: { v: 2, data: { title: "Bread", n: 2 } }, seq: w["seq"] });
    expect((await c.ok("data_get", { ref: id, path: "tasks/zz" }))["doc"]).toBeNull();

    const q = await c.ok("data_query", {
      ref: id,
      collection: "tasks",
      where: [{ field: "title", op: "==", value: "Milk" }],
      orderBy: { field: "title", dir: "asc" },
      limit: 5,
    });
    expect(q["docs"]).toEqual([{ id: "t2", v: 1, data: { title: "Milk" } }]);
    const changes = await c.ok("data_query", { ref: id, collection: "tasks", since: seq1 });
    expect((changes["docs"] as { id: string }[]).map((d) => d.id).sort()).toEqual(["t1", "t2"]);
    expect(changes["reset"]).toBeUndefined();

    await c.ok("data_write", { ref: id, ops: [{ op: "delete", path: "tasks/t2", ifVersion: 1 }] });
    const del = await c.ok("data_query", { ref: id, collection: "tasks", since: w["seq"] });
    expect(del["docs"]).toEqual([{ id: "t2", v: 2, deleted: true }]);

    // where with since reports documents that left the filter; a full read of one page has seq and no cursor.
    const milk = await c.ok("data_query", { ref: id, collection: "tasks", where: [{ field: "title", op: "==", value: "Bread" }], since: 0 });
    expect(milk["left"]).toEqual([]);
    const paged = await c.ok("data_query", { ref: id, collection: "tasks", limit: 1 });
    expect(paged["cursor"]).toBeUndefined();
    expect(typeof paged["seq"]).toBe("number");
    expect((await c.err("data_query", { ref: id, collection: "tasks", since: 0, orderBy: { field: "title", dir: "asc" } }))["error"]).toBe(
      "invalid",
    );
    expect((await c.err("data_query", { ref: id, collection: "tasks", cursor: "tasks" }))["error"]).toBe("invalid");

    // Re-create after a delete by someone else in between: the retry answers replayed and the document stays deleted.
    const made = { ref: id, ops: [{ op: "set", path: "tasks/t3", data: { title: "Eggs" }, ifVersion: 0 }], writeId: "run-0001.2" };
    await c.ok("data_write", made);
    await c.ok("data_write", { ref: id, ops: [{ op: "delete", path: "tasks/t3", ifVersion: 1 }], writeId: "other-01.1" });
    expect(await c.ok("data_write", made)).toMatchObject({ replayed: true, versions: [2] });
    expect((await c.ok("data_get", { ref: id, path: "tasks/t3" }))["doc"]).toBeNull();
  });

  it("files_list gives 24 h content URLs", async () => {
    const c = await client("files@example.com");
    const { id } = await publish(c, "Files");
    const stub = realDeps().artifact(id);
    const rec = await stub.recordFile(
      { kind: "member", email: "files@example.com" },
      { id: "abcdefghij012345" as FileId, name: "photo.webp", type: "image/webp", size: 10 },
    );
    expect(rec.ok).toBe(true);
    const list = await c.ok("files_list", { ref: id });
    const files = list["files"] as Record<string, unknown>[];
    expect(files).toHaveLength(1);
    // The caller uploaded it, so no by; one URL base for every file (7.1).
    expect(files[0]).toEqual({ id: "abcdefghij012345", name: "photo.webp", type: "image/webp", size: 10, at: expect.stringMatching(/:\d\dZ$/) });
    const url = new URL(`${list["url_base"] as string}${files[0]?.["id"] as string}`);
    expect(url.origin).toBe(ORIGIN.content);
    const [, pathId, ct, rev, f, fid] = url.pathname.split("/");
    expect([pathId, f, fid]).toEqual([id, "_f", "abcdefghij012345"]);
    // Signed for the current rev, the one in the URL.
    const meta = await stub.getMeta({ kind: "member", email: "files@example.com" });
    expect(meta.ok && meta.meta.rev).toBe(rev);
    const claims = await verifyContentToken(env.K_CONTENT, id, rev ?? "", ct ?? "");
    expect(claims).not.toBeNull();
    expect(Date.parse(list["url_expires_at"] as string)).toBe((claims?.exp ?? 0) * 1000);
  });
});

describe("members, list and trash", () => {
  it("member by email: the author adds and removes, editors work like owners except the trash and members", async () => {
    const alice = await client("alice@example.com");
    const me = await client("Me@Example.com");
    const third = await client("third@example.com");
    const { id } = await publish(alice, "Shared plan");

    expect((await me.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    const added = await alice.ok("member", { ref: id, email: " Me@Example.com " });
    expect(added).toEqual({
      id,
      email: "me@example.com",
      added: true,
      members: [
        { email: "alice@example.com", role: "author" },
        { email: "me@example.com", role: "editor" },
      ],
    });
    expect((await alice.ok("member", { ref: id, email: "me@example.com" }))["added"]).toBe(false);
    expect(await alice.err("member", { ref: id, email: "not an email" })).toMatchObject({ error: "invalid", field: "email" });
    expect(await alice.err("member", { ref: id, email: "not an email", remove: true })).toMatchObject({ error: "invalid", field: "email" });

    await spaceSynced(id);
    const listed = (await me.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    expect(listed.find((a) => a["id"] === id)).toMatchObject({ role: "editor", title: "Shared plan" });

    // An editor works like an owner, except for the trash and the members.
    const edited = await me.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Hello", new: "Hi" }] });
    expect(edited["version"]).toBe(2);
    expect((await me.err("kartka_trash", { ref: id }))["error"]).toBe("forbidden");
    expect((await me.err("kartka_trash", { ref: id, restore: true }))["error"]).toBe("forbidden");
    expect((await me.err("member", { ref: id, email: "third@example.com" }))["error"]).toBe("forbidden");
    await alice.ok("member", { ref: id, email: "third@example.com" });
    expect((await me.err("member", { ref: id, email: "third@example.com", remove: true }))["error"]).toBe("forbidden");
    expect((await me.err("member", { ref: id, email: "alice@example.com", remove: true }))["error"]).toBe("forbidden");
    expect((await alice.err("member", { ref: id, email: "alice@example.com", remove: true }))["error"]).toBe("forbidden");
    // The author's Space sees the new version's title row too.
    await spaceSynced(id);
    const authorList = (await alice.ok("kartka_list", { query: "shared" }))["artifacts"] as Record<string, unknown>[];
    expect(authorList.map((a) => a["id"])).toContain(id);
    // role only for an artifact shared with you.
    expect(authorList.find((a) => a["id"] === id)?.["role"]).toBeUndefined();
    const editorList = (await me.ok("kartka_list", { query: "shared" }))["artifacts"] as Record<string, unknown>[];
    expect(editorList.find((a) => a["id"] === id)?.["role"]).toBe("editor");

    const links = await alice.ok("link_list", { ref: id });
    expect(links["members"]).toEqual([
      { email: "alice@example.com", role: "author" },
      { email: "me@example.com", role: "editor" },
      { email: "third@example.com", role: "editor" },
    ]);

    const removed = await alice.ok("member", { ref: id, email: "THIRD@example.com", remove: true });
    expect(removed).toEqual({
      id,
      email: "third@example.com",
      removed: true,
      members: [
        { email: "alice@example.com", role: "author" },
        { email: "me@example.com", role: "editor" },
      ],
    });
    expect((await third.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    await spaceSynced(id);
    expect(((await third.ok("kartka_list", {}))["artifacts"] as { id: string }[]).map((a) => a.id)).not.toContain(id);
    expect((await alice.ok("member", { ref: id, email: "third@example.com", remove: true }))["removed"]).toBe(false);
  });

  it("an editor leaves with their own email", async () => {
    const author = await client("lead@example.com");
    const ed = await client("helper@example.com");
    const { id } = await publish(author, "Team");
    await author.ok("member", { ref: id, email: "helper@example.com" });
    expect((await ed.chunk("kartka_read", { ref: id })).head["version"]).toBe(1);
    expect(await ed.ok("member", { ref: id, email: "helper@example.com", remove: true })).toEqual({
      id,
      email: "helper@example.com",
      removed: true,
      left: true,
    });
    await spaceSynced(id);
    expect(((await ed.ok("kartka_list", {}))["artifacts"] as { id: string }[]).map((a) => a.id)).not.toContain(id);
    expect((await ed.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    expect((await author.ok("link_list", { ref: id }))["members"]).toEqual([{ email: "lead@example.com", role: "author" }]);
  });

  it("kartka_trash moves to the trash and back with restore: true; both are idempotent; kartka_list lists the pattern once", async () => {
    const c = await client("trash@example.com");
    const { id } = await publish(c, "Trash me");
    const del = await c.ok("kartka_trash", { ref: `${ORIGIN.shell}/open/${id}` });
    expect(Object.keys(del)).toEqual(["id", "purge_at"]);
    expect(Date.parse(del["purge_at"] as string) - Date.now()).toBeGreaterThan(30 * 24 * 3600 * 1000 - 60_000);
    // Again: the same purge time.
    expect(await c.ok("kartka_trash", { ref: id })).toEqual(del);
    expect((await c.err("data_get", { ref: id, path: "a/b" }))["error"]).toBe("trashed");
    await spaceSynced(id);
    const trashed = await c.ok("kartka_list", { trashed: true });
    expect(trashed["open_url"]).toBe(`${ORIGIN.shell}/open/<id>`);
    const row = (trashed["artifacts"] as Record<string, unknown>[]).find((a) => a["id"] === id);
    // No role: author is the default.
    expect(Object.keys(row ?? {})).toEqual(["id", "title", "updated_at", "trashed_at"]);
    const live = (await c.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    expect(live.map((a) => a["id"])).not.toContain(id);
    expect(await c.ok("kartka_trash", { ref: id, restore: true })).toEqual({ id, restored: true });
    expect(await c.ok("kartka_trash", { ref: id, restore: true })).toEqual({ id, restored: true });
    expect((await c.chunk("kartka_read", { ref: id })).head["version"]).toBe(1);
    await spaceSynced(id);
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
              return (...a: unknown[]) => (t as unknown as Record<string | symbol, (...x: unknown[]) => unknown>)[prop]?.(...a);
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
    const jwt = await accessJwt(keys.privateKey, { email: "worker@example.com" }, { aud: env.ACCESS_AUD });
    const c = new Client(jwt, null);
    const { id } = await publish(c, "Via Worker");
    const replaced = await c.ok("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: PAGE }] });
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

describe("guide", () => {
  it("answers plain text: the basics by default, kartka.d.ts and the details as topics", async () => {
    const c = await client("guide@example.com");
    const basics = await c.text("guide", {});
    expect(basics.startsWith("# kartka")).toBe(true);
    expect(basics).toContain("https://cdn.jsdelivr.net");
    expect(basics).toContain("textContent");
    expect(basics).not.toContain("interface Kartka");
    const api = await c.text("guide", { topic: "api" });
    expect(api).toContain("interface Kartka");
    expect(api).not.toContain("## Page rules");
    // The old "all" topic is gone: the SDK refuses it against the schema.
    expect((await c.call("guide", { topic: "all" })).isError).toBe(true);
    // Agent uploads (9.8 step 5): one pointer and the outside-images line in the basics, the flow in its topic.
    expect(basics).toContain('guide {topic: "upload"}');
    expect(basics).toContain("Images from other https sites work when the full URL is written");
    expect(basics).toContain("250 MB per version");
    const up = await c.text("guide", { topic: "upload" });
    expect(new TextEncoder().encode(up).byteLength).toBeLessThan(1536);
    for (const s of ["sha256sum", "stat -c %s", "kartka_upload", "--data-binary @FILE", '{path, upload: "<id>"}', "keep: true", "HEIC to JPEG at full size", "do not compress", "allowed domains", HOST.shell]) {
      expect(up, s).toContain(s);
    }
    // Views, Back and scroll (9.12): the rule in the basics, the details as a topic.
    expect(basics).toContain("## Views and Back");
    expect(basics).toContain('"nav": views, Back, the photo viewer, scroll.');
    const nav = await c.text("guide", { topic: "nav" });
    expect(nav.startsWith("# Views, Back and scroll")).toBe(true);
    expect(nav).toContain("data-k-zoom");
    const tools = await c.text("guide", { topic: "tools" });
    expect(tools).toContain("kartka_upload {ref?, files: [{path, size, sha256, type?}]}");
    expect(tools).toContain("unsupported_media");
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

  async function car(c: Client): Promise<ArtifactId> {
    const r = await c.ok("kartka_publish", { title: "Car", files: [{ path: "index.html", text: HTML }, { path: "dot.png", base64: PNG_B64 }] });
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
    expect((await c.chunk("kartka_read", { ref: id, raw: true, offset: HTML.indexOf("Price"), limit: 5 })).body).toBe("Price");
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
    expect(await c.err("kartka_read", { ref: id, raw: true })).toMatchObject({ error: "not_found", path: "index.html" });
    const other = await car(c);
    expect((await c.chunk("kartka_read", { ref: other, raw: true })).body).toBe(HTML);
    await Promise.all(deps.deferred);
    await env.BUCKET.delete(`a/${other}/${await revOf(other)}/index.html`);
    expect((await c.chunk("kartka_read", { ref: other, raw: true, offset: 10 })).body).toBe(HTML.slice(10));
    // Another path of the same rev is its own entry.
    expect(await c.err("kartka_read", { ref: id, path: "dot.png", find: "x" })).toMatchObject({ error: "invalid", field: "find" });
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
    expect(await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Price: 1200", new: "Price: 1100" }] })).toMatchObject({ version: 2 });
    for (const [args, field] of [
      [{ find: "" }, "find"],
      [{ find: "x", offset: 0 }, "find"],
      [{ find: "x", limit: 5 }, "find"],
      [{ find: "x", around: 2001 }, "around"],
      [{ find: "x", around: -1 }, "around"],
      [{ find: "x", path: "dot.png" }, "find"],
    ] as const) {
      expect(await c.err("kartka_read", { ref: id, ...args }), JSON.stringify(args)).toMatchObject({ error: "invalid", field });
    }
  });

  it("known_version: one line while it is current; after a change the file list with each sha, on any piece", async () => {
    const c = await client("poller@example.com");
    const id = await car(c);
    expect(await c.text("kartka_read", { ref: id, known_version: 1 })).toBe(JSON.stringify({ id, version: 1, unchanged: true }));
    // known_version spares only a plain read: find and a later piece still answer, and bad input is still invalid.
    expect((await c.chunk("kartka_read", { ref: id, known_version: 1, find: "Price" })).head).toEqual({ id, version: 1, matches: 1 });
    const piece = await c.chunk("kartka_read", { ref: id, known_version: 1, offset: 5, limit: 4 });
    expect(piece).toEqual({ head: { id, version: 1, next_offset: 9 }, body: ELIDED.slice(5, 9) });
    expect(await c.err("kartka_read", { ref: id, known_version: 1, find: "x", path: "dot.png" })).toMatchObject({ error: "invalid", field: "find" });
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
    const pub = await c.ok("kartka_publish", { title: "Plan", files: [{ path: "index.html", text: html }, { path: "dot.png", base64: PNG_B64 }] });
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
      expect((await c.chunk("kartka_read", { ref: id, ...args })).body.startsWith("<!doctype"), JSON.stringify(args)).toBe(true);
    }
    // around has an effect only with find: alone, it gives the outline (7.1).
    expect((await c.chunk("kartka_read", { ref: id, around: 400 })).body).toBe(outline.body);
    // Outline text is escaped: as a find it can match nothing, and the answer says why.
    expect(await c.text("kartka_read", { ref: id, find: "done/\\<step id\\>" })).toBe(`${JSON.stringify({ id, version: 1, matches: 0 })}\n${FIND_NONE}`);
    // A link sees its level in the header.
    const link = await c.ok("link_create", { ref: id, person: "Ann", level: "view" });
    expect((await c.chunk("kartka_read", { ref: link["url"] as string })).head).toMatchObject({ id, level: "view" });
    // No index.html at the rev (a commit between the two reads): the header and one line.
    const other = (await c.ok("kartka_publish", { title: "Gone", files: [{ path: "index.html", text: html }] }))["id"] as ArtifactId;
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
    const pub = await c.err("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: pasted }] });
    expect(pub).toMatchObject({ error: "invalid", path: "index.html", reason: expect.stringContaining("raw: true") });
    const fresh = await client("marker@example.com", realDeps({ artifact: throwingArtifact }));
    expect(await fresh.err("kartka_publish", { title: "Copy", files: [{ path: "index.html", text: pasted }] })).toMatchObject({ error: "invalid" });
    const edits = (e: { old: string; new: string }) => fresh.err("kartka_edit", { ref: id, base_version: 1, edits: [e] });
    expect(await edits({ old: "…[3 KB elided]", new: "x" })).toMatchObject({
      error: "invalid",
      path: "index.html",
      index: 0,
      reason: expect.stringContaining("old holds the elided-data marker"),
    });
    expect(await edits({ old: "Car", new: "…[3 KB elided]" })).toMatchObject({ error: "invalid", index: 0, reason: expect.stringContaining("raw: true") });
    // A new file's text is checked with the other inputs, after the version check and before any write.
    const added = await c.err("kartka_edit", { ref: id, base_version: 1, files: [{ path: "copy.html", text: pasted }] });
    expect(added).toMatchObject({ error: "invalid", path: "copy.html" });
    // The ellipsis may be retyped or dropped, and text sent as base64 is checked too.
    const replace = (file: Record<string, string>) => c.err("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", ...file }] });
    expect(await replace({ text: pasted.replaceAll("…[", "...[") })).toMatchObject({ error: "invalid", path: "index.html" });
    expect(await replace({ text: pasted.replaceAll("…[", "[") })).toMatchObject({ error: "invalid", path: "index.html" });
    const b64Page = b64(new TextEncoder().encode("<p>…[3 KB elided]</p><p>tail</p>"));
    expect(await replace({ base64: b64Page })).toMatchObject({ error: "invalid", path: "index.html", reason: expect.stringContaining("raw: true") });
    // A stored file that holds the marker text already (published before the guard) can still be edited elsewhere.
    await env.BUCKET.put(`a/${id}/${await revOf(id)}/index.html`, "<p>…[3 KB elided]</p><p>tail</p>");
    expect(await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "tail", new: "end" }] })).toMatchObject({ version: 2 });
  });
});

describe("data_query {ref}: the collections overview (ARCHITECTURE 7.1)", () => {
  it("counts live documents per collection, nested ones too, in one DO request; filters need a collection", async () => {
    const c = await client("overview@example.com");
    const { id } = await publish(c, "Overview");
    expect(await c.ok("data_query", { ref: id })).toEqual({ id, collections: {}, seq: 0 });
    const w = await c.ok("data_write", {
      ref: id,
      ops: [
        { op: "set", path: "tasks/t1", data: {} },
        { op: "set", path: "tasks/t2", data: {} },
        { op: "set", path: "tasks/t1/notes/n1", data: {} },
        { op: "set", path: "ticks/a", data: {} },
      ],
    });
    await c.ok("data_write", { ref: id, ops: [{ op: "delete", path: "ticks/a", ifVersion: 1 }] });
    const all = await c.ok("data_query", { ref: id });
    expect(all).toEqual({ id, collections: { tasks: 2, "tasks/t1/notes": 1 }, seq: (w["seq"] as number) + 1 });
    for (const field of ["where", "orderBy", "limit", "since", "cursor"] as const) {
      const value = { where: [{ field: "a", op: "==", value: 1 }], orderBy: { field: "a", dir: "asc" }, limit: 1, since: 0, cursor: "x" }[field];
      expect(await c.err("data_query", { ref: id, [field]: value }), field).toMatchObject({
        error: "invalid",
        field,
        reason: "needs collection; data_query {ref} alone lists the collections",
      });
    }
    // The same access as a read: a stranger gets not_found.
    const stranger = await client("stranger@example.com");
    expect((await stranger.err("data_query", { ref: id }))["error"]).toBe("not_found");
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
    const again = await c.ok("kartka_publish", { ref: id, base_version: 1, files, links: [{ person: "Carol", level: "view" }] });
    expect(again).toMatchObject({ id, version: 2, links: [{ person: "Carol", link_id: expect.any(String) }] });
    // Without links the answer has no links field. A replace without keep does not load the base manifest, so it
    // counts index.html as changed and gives agent_view (7).
    expect(Object.keys(await c.ok("kartka_publish", { ref: id, base_version: 2, files }))).toEqual(["id", "title", "version", "open_url", "agent_view"]);
  });

  it("checks every link before anything is written", async () => {
    const c = await client("pub-links-bad@example.com", realDeps({ artifact: throwingArtifact }));
    const ok = { person: "Alice", level: "view" };
    const cases: [unknown[], Record<string, unknown>][] = [
      [Array.from({ length: 21 }, () => ok), { field: "links", reason: "at most 20 links; link_create makes more" }],
      [[ok, ok, { person: "  ", level: "view" }], { field: "links[2].person" }],
      [[{ person: "x".repeat(65), level: "data" }], { field: "links[0].person" }],
      [[ok, { ...ok, expires_in: 5 }], { field: "links[1].expires_in" }],
    ];
    for (const [links, details] of cases) {
      expect(await c.err("kartka_publish", { title: "No", files, links }), JSON.stringify(details)).toMatchObject({ error: "invalid", ...details });
    }
    expect(await c.err("kartka_publish", { title: "No", files, links: [ok, { person: "A", level: "owner" }] })).toMatchObject({
      error: "invalid",
      field: "links[1].level",
      reason: "view or data",
    });
    // An empty list is no links (models often fill an optional array with []): the publish goes through.
    const plain = await (await client("pub-links-empty@example.com")).ok("kartka_publish", { title: "Empty", files, links: [] });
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
            return (...a: unknown[]) => (t as unknown as Record<string | symbol, (...x: unknown[]) => unknown>)[prop]?.(...a);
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
  const warningsOf = (r: Record<string, unknown>): View["warnings"] | undefined => (r["agent_view"] as View | undefined)?.warnings;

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

  async function newCard(c: Client, head = REACH, body = "<p>Recipe</p>"): Promise<ArtifactId> {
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
    const again = await c.ok("kartka_edit", { ref: list, base_version: 1, files: [{ path: "index.html", text: card(`<a href="kartka:${both}">x</a>`) }] });
    expect(warningsOf(again)?.map((w) => [w.code, w.where])).toEqual([
      ["not_yours", both],
      ["not_reachable", both],
    ]);
    // Clean edges: no warning (the minimal agent_view has no warnings field then); the list itself is reachable now.
    const clean = await c.ok("kartka_publish", { ref: list, base_version: 2, files: [{ path: "index.html", text: card(`<a href="kartka:${reachable}">ok</a>`, REACH) }] });
    expect(warningsOf(clean)).toBeUndefined();
    expect(await stored(list, me)).toEqual({ links: [reachable], reach: "view" });
  });

  it("a small edit whose only news is a link warning answers agent_view with that warning alone (decision 86)", async () => {
    const c = await client("links-minimal@example.com");
    const text = "Shopping for the week. ".repeat(12);
    const pub = await c.ok("kartka_publish", { title: "Plain", files: [{ path: "index.html", text: card(`<p>${text}</p>`) }] });
    expect(warningsOf(pub)).toBeUndefined();
    const unknown = newArtifactId();
    const edit = await c.ok("kartka_edit", {
      ref: pub["id"],
      base_version: 1,
      edits: [{ old: "<p>Shopping", new: `<p><a href="kartka:${unknown}">Shopping</a>` }],
    });
    // No preview (the page part moved by less than 20 %) and no chars: only the warning.
    expect(edit["agent_view"]).toEqual({ warnings: [{ code: "unknown_card", where: unknown, fix: AGENT_FIX.unknown_card }] });
  });

  it("checks only the edges that the publisher vouches for: an edge that another member added keeps its voucher", async () => {
    const me = "links-voucher@example.com";
    const ed = "links-voucher-ed@example.com";
    const c = await client(me);
    const e = await client(ed);
    const mine = await newCard(c);
    const theirs = await newCard(e);
    const pub = await c.ok("kartka_publish", { title: "Shared list", files: [{ path: "index.html", text: card(`<a href="kartka:${mine}">a</a>`) }] });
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
    const c = await client(me);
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
    const js = await (await client(me, d2)).ok("kartka_edit", { ref: id, base_version: 1, files: [{ path: "more.json", text: `["kartka:${extra}"]` }] });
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
    await c.ok("kartka_edit", { ref: id, base_version: 1, path: "app.js", edits: [{ old: `kartka:${inJs}`, new: "nothing" }] });
    expect(await stored(id, me)).toEqual({ links: [inIndex, inCss, inJson], reach: "view" });
    // Deleting a file drops its edges; index.html is still kept.
    await c.ok("kartka_edit", { ref: id, base_version: 2, delete: ["data.json"] });
    expect(await stored(id, me)).toEqual({ links: [inIndex, inCss], reach: "view" });
    // A changed index.html without the meta closes the card; its own edges go with it.
    await c.ok("kartka_edit", { ref: id, base_version: 3, files: [{ path: "index.html", text: card("<p>none</p>") }] });
    expect(await stored(id, me)).toEqual({ links: [inCss], reach: null });
    // "data" opens it for writes too.
    await c.ok("kartka_edit", { ref: id, base_version: 4, edits: [{ old: "</title>", new: `</title><meta name="kartka-reach" content="data">` }] });
    expect((await stored(id, me)).reach).toBe("data");
  });

  it("an extract that throws sends reach null (fail closed); the edges still come from the regex", async () => {
    const me = "links-throw@example.com";
    const target = newArtifactId();
    const throwing = { ...memoryFeedback(), extract: async () => Promise.reject(new Error("extractor bug")) };
    const c = await client(me, realDeps({ agentFeedback: throwing }));
    const pub = await c.ok("kartka_publish", { title: "Throws", files: [{ path: "index.html", text: card(`<a href="kartka:${target}">t</a>`, REACH) }] });
    expect(pub).not.toHaveProperty("agent_view");
    expect(await stored(pub["id"] as ArtifactId, me)).toEqual({ links: [target], reach: null });
  });

  it("the secret scan refuses a follow URL (a token of another card) in a page", async () => {
    const c = await client("links-secret@example.com");
    const url = `${ORIGIN.shell}/r7m2k9q4x1ba/s3h8p0v6n2cd~AbCdEfGh.${"M".repeat(22)}/`;
    const refused = await c.err("kartka_publish", { title: "Leak", files: [{ path: "index.html", text: card(`<a href="${url}">x</a>`) }] });
    expect(refused).toMatchObject({ error: "secret_detected", findings: [{ path: "index.html", kind: "kartka_link" }] });
  });
});

describe("guide: links between cards", () => {
  it("one bullet in the basics, the topic with the example, and the three codes in the tools topic", async () => {
    const c = await client("guide-links@example.com");
    const basics = await c.text("guide", {});
    expect(basics).toContain('Link to your other pages with <a href="kartka:ID"> (kartka:ID#ROW for one row); it holds no token.');
    expect(basics).toContain('<meta name="kartka-reach" content="view">');
    expect(basics).toContain('- "links": links between your pages, with an example.');
    const links = await c.text("guide", { topic: "links" });
    expect(links.startsWith("# Links between your pages")).toBe(true);
    for (const s of ["kartka:ID#ROW", "At most 100 pages", 'content="view"', '"data"', "Example: a shopping list and recipes", "unknown_card", "not_yours", "not_reachable"]) {
      expect(links, s).toContain(s);
    }
    // Moving between cards (9.13): a tap opens the linked page in place, and Back returns; in chat a tap opens the
    // browser. Nothing says "not yet" any more.
    for (const s of ["A tap opens the linked page in place", "Back returns to this page as it was", "Only <a href> opens pages", "In Claude chat a tap opens the browser"]) {
      expect(links, s).toContain(s);
    }
    expect(links).not.toContain("the browser does not yet.");
    // The bullet wraps: the words match across the line break.
    expect(basics.replace(/\s+/g, " ")).toContain("a tap opens it in place, Back returns, AI chats read it too.");
    expect(basics).not.toContain("not yet in the browser.");
    // The voucher rule (4.11 item 3): a link stays with the member who added it.
    expect(links).toContain("the link stays theirs while it is in the page");
    // 2,041 B measured after the merge with the MCP optimisation, plus the 71 B of every MCP cap.
    expect(new TextEncoder().encode(links).byteLength).toBeLessThanOrEqual(2_112);
    const tools = await c.text("guide", { topic: "tools" });
    expect(tools).toContain("unknown_card, not_yours, not_reachable");
  });
});

describe("follow URLs as refs (ARCHITECTURE 4.5, 4.11)", () => {
  it("the tools that act with a token refuse a follow URL; the owner tools take its card id; link_log shows from", async () => {
    const deps = realDeps();
    const me = "follow-ref@example.com";
    const c = await client(me, deps);
    const { id } = await publish(c, "Recipe");
    const from = newArtifactId();
    const root = await mintLinkToken(env.K_LINK, from, "AbCdEfGh" as LinkId);
    const url = `${ORIGIN.shell}/${id}/${from}~${root}/`;
    const refusals: [string, Record<string, unknown>][] = [
      ["kartka_read", { ref: url }], // the outline (7.1)
      ["kartka_read", { ref: url, path: "index.html" }],
      ["data_get", { ref: url, path: "tasks/t1" }],
      ["data_query", { ref: url }], // the collections overview (7.1)
      ["data_query", { ref: url, collection: "tasks" }],
      ["data_write", { ref: url, ops: [{ op: "set", path: "tasks/t1", data: {} }] }],
      ["files_list", { ref: url }],
      ["kartka_show", { ref: url }],
      ["viewer_open", { ref: url }],
    ];
    for (const [tool, args] of refusals) {
      expect(await c.err(tool, args), tool).toMatchObject({ error: "invalid", field: "ref" });
    }
    // An owner tool acts as the member on the path's card; the token is ignored.
    const link = await c.ok("link_create", { ref: url, person: "Alice", level: "view" });
    expect(link["url"]).toMatch(new RegExp(`^${ORIGIN.shell}/${id}/[^~/]+/$`));
    const at = Date.UTC(2026, 11, 20, 10, 0, 0);
    deps.opensFake.events = [
      { at, via: "ws", subject: "link", id: "AbCdEfGh", person: "Ann", country: null, from },
      { at: at - 1000, via: "ws", subject: "link", id: link["link_id"] as string, person: "Alice", country: null },
    ];
    const log = await c.ok("link_log", { ref: url, events: true });
    expect(log["events"]).toEqual([
      { at: "2026-12-20T10:00:00Z", person: "Ann", via: "ws", link_id: "AbCdEfGh", from },
      { at: "2026-12-20T09:59:59Z", person: "Alice", via: "ws", link_id: link["link_id"] },
    ]);
    // The summary keeps the follow's row apart and names the card it came through (4.11 item 10).
    deps.opensFake.events.push({ at: at - 2000, via: "agent", subject: "link", id: "AbCdEfGh", person: "Ann", country: null });
    const people = await c.ok("link_log", { ref: url });
    expect(people["people"]).toEqual([
      { person: "Ann", link_id: "AbCdEfGh", opens: 1, first: "2026-12-20T10:00:00Z", last: "2026-12-20T10:00:00Z", via: ["ws"], from },
      { person: "Alice", link_id: link["link_id"], opens: 1, first: "2026-12-20T09:59:59Z", last: "2026-12-20T09:59:59Z", via: ["ws"] },
      { person: "Ann", link_id: "AbCdEfGh", opens: 1, first: "2026-12-20T09:59:58Z", last: "2026-12-20T09:59:58Z", via: ["agent"] },
    ]);
  });
});

// mcp module: tool flows end to end over the real ArtifactDO, SpaceDO and R2, with a fake opens log.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArtifactId, FileId } from "@kartka/proto/ids";
import { artifactPrefixes, type ArtifactStub } from "../src/contracts.ts";
import { PUBLISH_FILE_MAX_BYTES } from "../src/publish.ts";
import { parseRef, verifyContentToken, verifyLinkToken } from "../src/tokens.ts";
import { Client, PAGE, PNG, PNG_B64, accessJwt, installAccessKeys, realDeps, type Keys } from "./mcp-helpers.ts";
import { HOST, ORIGIN } from "../src/hosts.ts";

let keys: Keys;
beforeAll(async () => {
  keys = await installAccessKeys();
});

async function client(email: string, deps = realDeps()): Promise<Client> {
  return new Client(await accessJwt(keys.privateKey, { email }), deps);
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
  return { id: r["id"] as ArtifactId, version: r["version"] as number, rev: r["rev"] as string };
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

    const read = await c.chunk("kartka_read", { ref: id });
    expect(read.body).toBe(PAGE);
    expect(read.head).toMatchObject({ version: 1, level: "owner", offset: 0 });
    expect(read.head["next_offset"]).toBeUndefined();
    expect((read.head["files"] as { path: string }[]).map((f) => f.path)).toEqual(["app.js", "img/dot.png", "index.html"]);
    // A binary file: its metadata only, no base64 for the model to pay for.
    const png = await c.chunk("kartka_read", { ref: id, path: "img/dot.png" });
    expect(png).toMatchObject({ head: { path: "img/dot.png", type: "image/png", size: PNG.byteLength, binary: true }, body: "" });
    expect((png.head["files"] as unknown[]).length).toBe(3);

    const edited = await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "<h1>Hello</h1>", new: "<h1>Bye</h1>" }] });
    expect(edited["version"]).toBe(2);
    await Promise.all(deps.deferred);
    const rev2 = edited["rev"] as string;
    // The old revision is gone; untouched files were carried over byte for byte.
    expect(await r2Keys(id)).toEqual([`a/${id}/${rev2}/app.js`, `a/${id}/${rev2}/img/dot.png`, `a/${id}/${rev2}/index.html`]);
    expect((await c.chunk("kartka_read", { ref: id })).body).toContain("<h1>Bye</h1>");
    expect((await c.chunk("kartka_read", { ref: id, path: "img/dot.png" })).head).toMatchObject({ version: 2, binary: true, size: PNG.byteLength });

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
    expect(await r2Keys(id)).toEqual([`a/${id}/${replaced["rev"] as string}/index.html`]);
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
    expect(none).toMatchObject({ error: "edit_not_found", index: 0 });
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

describe("links", () => {
  it("create, list (re-minted URL), use as a non-member at the link's level, revoke", async () => {
    const owner = await client("linker@example.com");
    const other = await client("friend@example.com");
    const { id } = await publish(owner, "Links");

    const data = await owner.ok("link_create", { ref: id, person: "Alice", level: "data" });
    const view = await owner.ok("link_create", { ref: id, person: "Bob", level: "view", expires_in: 3600 });
    expect(data).toMatchObject({ person: "Alice", level: "data", active: true, expires_at: null });
    expect(typeof view["expires_at"]).toBe("string");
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
    const after = (await owner.ok("link_list", { ref: id }))["links"] as Record<string, unknown>[];
    expect(after.find((l) => l["link_id"] === data["link_id"])).toMatchObject({ active: false, url: null });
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

  it("link_log maps the opens log and is for members only", async () => {
    const deps = realDeps();
    const owner = await client("logger@example.com", deps);
    const { id } = await publish(owner, "Log");
    const link = await owner.ok("link_create", { ref: id, person: "Alice", level: "view" });
    const at = Date.UTC(2026, 11, 20, 10, 0, 0);
    deps.opensFake.events = [
      { at, via: "ws", subject: "link", id: link["link_id"] as string, person: "Alice", country: "DE" },
      { at: at - 1000, via: "data.json", subject: "link", id: link["link_id"] as string, person: "Alice", country: null },
      // The owner looked at Alice's link as a card in Claude (4.7): told apart from Alice opening it.
      { at: at - 2000, via: "chat", subject: "link", id: link["link_id"] as string, person: "Alice", country: "DE" },
    ];
    const log = await owner.ok("link_log", { ref: id, link_id: link["link_id"], since: "2026-12-01T00:00:00Z", limit: 10 });
    expect(log["events"]).toEqual([
      { at: "2026-12-20T10:00:00.000Z", via: "ws", subject: "link", id: link["link_id"], person: "Alice", country: "DE" },
      { at: "2026-12-20T09:59:59.000Z", via: "data.json", subject: "link", id: link["link_id"], person: "Alice", country: null },
      { at: "2026-12-20T09:59:58.000Z", via: "chat", subject: "link", id: link["link_id"], person: "Alice", country: "DE" },
    ]);
    expect(deps.opensFake.calls.at(-1)).toEqual({
      artifactId: id,
      opts: { limit: 11, id: link["link_id"], since: Date.UTC(2026, 11, 1) },
    });
    const stranger = await client("nosy@example.com", deps);
    const calls = deps.opensFake.calls.length;
    expect((await stranger.err("link_log", { ref: id }))["error"]).toBe("not_found");
    expect(deps.opensFake.calls.length).toBe(calls);
    expect((await owner.err("link_log", { ref: id, since: "yesterday" }))["error"]).toBe("invalid");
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

    expect((await c.ok("data_get", { ref: id, path: "tasks/t1" }))["doc"]).toMatchObject({ data: { title: "Bread", n: 2 }, v: 2 });
    expect((await c.ok("data_get", { ref: id, path: "tasks/zz" }))["doc"]).toBeNull();

    const q = await c.ok("data_query", {
      ref: id,
      collection: "tasks",
      where: [{ field: "title", op: "==", value: "Milk" }],
      orderBy: { field: "title", dir: "asc" },
      limit: 5,
    });
    expect((q["docs"] as { path: string }[]).map((d) => d.path)).toEqual(["tasks/t2"]);
    const changes = await c.ok("data_query", { ref: id, collection: "tasks", since: seq1 });
    expect((changes["docs"] as { path: string }[]).map((d) => d.path).sort()).toEqual(["tasks/t1", "tasks/t2"]);
    expect(changes["reset"]).toBeUndefined();

    await c.ok("data_write", { ref: id, ops: [{ op: "delete", path: "tasks/t2", ifVersion: 1 }] });
    const del = await c.ok("data_query", { ref: id, collection: "tasks", since: w["seq"] });
    expect(del["docs"]).toEqual([expect.objectContaining({ path: "tasks/t2", deleted: true })]);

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
    expect(files[0]).toMatchObject({ id: "abcdefghij012345", name: "photo.webp", type: "image/webp", size: 10 });
    const url = new URL(files[0]?.["url"] as string);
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
  it("members by email: the author adds and removes, editors work like owners except delete and members", async () => {
    const alice = await client("alice@example.com");
    const me = await client("Me@Example.com");
    const third = await client("third@example.com");
    const { id } = await publish(alice, "Shared plan");

    expect((await me.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    const added = await alice.ok("member_add", { ref: id, email: " Me@Example.com " });
    expect(added).toEqual({
      id,
      email: "me@example.com",
      added: true,
      members: [
        { email: "alice@example.com", role: "author" },
        { email: "me@example.com", role: "editor" },
      ],
    });
    expect((await alice.ok("member_add", { ref: id, email: "me@example.com" }))["added"]).toBe(false);
    expect(await alice.err("member_add", { ref: id, email: "not an email" })).toMatchObject({ error: "invalid", field: "email" });

    const listed = (await me.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    expect(listed.find((a) => a["id"] === id)).toMatchObject({ role: "editor", title: "Shared plan" });

    // An editor works like an owner, except for the trash and the members.
    const edited = await me.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Hello", new: "Hi" }] });
    expect(edited["version"]).toBe(2);
    expect((await me.err("kartka_delete", { ref: id }))["error"]).toBe("forbidden");
    expect((await me.err("member_add", { ref: id, email: "third@example.com" }))["error"]).toBe("forbidden");
    await alice.ok("member_add", { ref: id, email: "third@example.com" });
    expect((await me.err("member_remove", { ref: id, email: "third@example.com" }))["error"]).toBe("forbidden");
    expect((await me.err("member_remove", { ref: id, email: "alice@example.com" }))["error"]).toBe("forbidden");
    expect((await alice.err("member_remove", { ref: id, email: "alice@example.com" }))["error"]).toBe("forbidden");
    // The author's Space sees the new version's title row too.
    const authorList = (await alice.ok("kartka_list", { query: "shared" }))["artifacts"] as Record<string, unknown>[];
    expect(authorList.map((a) => a["id"])).toContain(id);

    const links = await alice.ok("link_list", { ref: id });
    expect(links["members"]).toEqual([
      { email: "alice@example.com", role: "author" },
      { email: "me@example.com", role: "editor" },
      { email: "third@example.com", role: "editor" },
    ]);

    const removed = await alice.ok("member_remove", { ref: id, email: "THIRD@example.com" });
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
    expect(((await third.ok("kartka_list", {}))["artifacts"] as { id: string }[]).map((a) => a.id)).not.toContain(id);
    expect((await alice.ok("member_remove", { ref: id, email: "third@example.com" }))["removed"]).toBe(false);
  });

  it("an editor leaves with their own email", async () => {
    const author = await client("lead@example.com");
    const ed = await client("helper@example.com");
    const { id } = await publish(author, "Team");
    await author.ok("member_add", { ref: id, email: "helper@example.com" });
    expect((await ed.chunk("kartka_read", { ref: id })).head["version"]).toBe(1);
    expect(await ed.ok("member_remove", { ref: id, email: "helper@example.com" })).toEqual({
      id,
      email: "helper@example.com",
      removed: true,
      left: true,
    });
    expect(((await ed.ok("kartka_list", {}))["artifacts"] as { id: string }[]).map((a) => a.id)).not.toContain(id);
    expect((await ed.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    expect((await author.ok("link_list", { ref: id }))["members"]).toEqual([{ email: "lead@example.com", role: "author" }]);
  });

  it("kartka_delete and kartka_restore", async () => {
    const c = await client("trash@example.com");
    const { id } = await publish(c, "Trash me");
    const del = await c.ok("kartka_delete", { ref: `${ORIGIN.shell}/open/${id}` });
    expect(Date.parse(del["purge_at"] as string) - Date.parse(del["trashed_at"] as string)).toBe(30 * 24 * 3600 * 1000);
    expect((await c.err("data_get", { ref: id, path: "a/b" }))["error"]).toBe("trashed");
    const trashed = (await c.ok("kartka_list", { trashed: true }))["artifacts"] as Record<string, unknown>[];
    expect(trashed.map((a) => a["id"])).toContain(id);
    const live = (await c.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    expect(live.map((a) => a["id"])).not.toContain(id);
    await c.ok("kartka_restore", { ref: id });
    expect((await c.chunk("kartka_read", { ref: id })).head["version"]).toBe(1);
  });
});

describe("through the deployed Worker", () => {
  it("publishes and replaces with production deps; the old revision is deleted in waitUntil", async () => {
    const jwt = await accessJwt(keys.privateKey, { email: "worker@example.com" }, { aud: env.ACCESS_AUD });
    const c = new Client(jwt, null);
    const { id } = await publish(c, "Via Worker");
    const replaced = await c.ok("kartka_publish", { ref: id, base_version: 1, files: [{ path: "index.html", text: PAGE }] });
    const want = [`a/${id}/${replaced["rev"] as string}/index.html`];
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
    const tools = await c.text("guide", { topic: "tools" });
    expect(tools).toContain("kartka_upload {ref?, files: [{path, size, sha256, type?}]}");
    expect(tools).toContain("unsupported_media");
  });
});

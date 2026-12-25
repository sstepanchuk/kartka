// mcp tools/data.ts: the data tools end to end over the real ArtifactDO, SpaceDO and R2, with a fake opens log.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ArtifactId, FileId } from "@kartka/proto/ids";
import { verifyContentToken } from "../../../src/tokens/mac.ts";
import { McpClient, viaHandler } from "../../support/mcp.ts";
import { PAGE, PNG_B64, revOf } from "../../support/seed.ts";
import { signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";
import { ORIGIN } from "@kartka/site/hosts";

async function client(email: string, deps = realDeps()): Promise<McpClient> {
  return new McpClient(await signAccess(email), { transport: viaHandler(deps) });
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

describe("data tools", () => {
  it("ifVersion on existing documents, conflicts with the current doc, retries with writeId, since", async () => {
    const c = await client("data@example.com");
    const { id } = await publish(c, "Data");
    const first = await c.ok("data_write", {
      ref: id,
      ops: [{ op: "set", path: "tasks/t1", data: { title: "Bread", n: 1 } }],
    });
    const seq1 = first["seq"] as number;
    expect(first).toEqual({ id, versions: [1], seq: seq1 });

    const noVersion = await c.err("data_write", { ref: id, ops: [{ op: "update", path: "tasks/t1", data: { n: 2 } }] });
    expect(noVersion).toMatchObject({
      error: "conflict",
      index: 0,
      path: "tasks/t1",
      current: { v: 1, data: { title: "Bread", n: 1 } },
    });
    const stale = await c.err("data_write", {
      ref: id,
      ops: [{ op: "update", path: "tasks/t1", data: { n: 2 }, ifVersion: 7 }],
    });
    expect(stale).toMatchObject({ error: "conflict", current: { v: 1 } });
    // update of a missing document: the next step, not the hint about artifacts.
    expect(
      await c.err("data_write", { ref: id, ops: [{ op: "update", path: "tasks/none", data: { n: 1 }, ifVersion: 0 }] }),
    ).toEqual({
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
    const milk = await c.ok("data_query", {
      ref: id,
      collection: "tasks",
      where: [{ field: "title", op: "==", value: "Bread" }],
      since: 0,
    });
    expect(milk["left"]).toEqual([]);
    const paged = await c.ok("data_query", { ref: id, collection: "tasks", limit: 1 });
    expect(paged["cursor"]).toBeUndefined();
    expect(typeof paged["seq"]).toBe("number");
    expect(
      (await c.err("data_query", { ref: id, collection: "tasks", since: 0, orderBy: { field: "title", dir: "asc" } }))[
        "error"
      ],
    ).toBe("invalid");
    expect((await c.err("data_query", { ref: id, collection: "tasks", cursor: "tasks" }))["error"]).toBe("invalid");

    // Re-create after a delete by someone else in between: the retry answers replayed and the document stays deleted.
    const made = {
      ref: id,
      ops: [{ op: "set", path: "tasks/t3", data: { title: "Eggs" }, ifVersion: 0 }],
      writeId: "run-0001.2",
    };
    await c.ok("data_write", made);
    await c.ok("data_write", {
      ref: id,
      ops: [{ op: "delete", path: "tasks/t3", ifVersion: 1 }],
      writeId: "other-01.1",
    });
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
    expect(files[0]).toEqual({
      id: "abcdefghij012345",
      name: "photo.webp",
      type: "image/webp",
      size: 10,
      at: expect.stringMatching(/:\d\dZ$/),
    });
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
      const value = {
        where: [{ field: "a", op: "==", value: 1 }],
        orderBy: { field: "a", dir: "asc" },
        limit: 1,
        since: 0,
        cursor: "x",
      }[field];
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

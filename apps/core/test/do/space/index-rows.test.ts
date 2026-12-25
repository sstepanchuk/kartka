// SpaceDO, the owner's index (ARCHITECTURE 5.3): upsert, list order and filters, trash flags, remove.
import type { ArtifactId } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { spaceStub } from "../../../src/contracts/stubs.ts";
import { type SpaceEntry } from "../../../src/contracts/space-rpc.ts";

const id = (s: string) => s.padEnd(12, "0") as ArtifactId;

function entry(i: string, title: string, updatedAt: number, extra: Partial<SpaceEntry> = {}): SpaceEntry {
  return { id: id(i), title, role: "author", updatedAt, trashedAt: null, ...extra };
}

describe("SpaceDO", () => {
  it("upsert inserts and replaces; list is newest first and hides the trash by default", async () => {
    const space = spaceStub(env.SPACE, "List@Example.com ");
    await space.upsert(entry("a", "Alpha", 100));
    await space.upsert(entry("b", "Beta", 300, { role: "editor" }));
    await space.upsert(entry("c", "Gamma", 200));
    await space.upsert(entry("a", "Alpha 2", 400));
    const list = await space.list();
    expect(list.map((e) => e.id)).toEqual([id("a"), id("b"), id("c")]);
    expect(list[0]).toEqual(entry("a", "Alpha 2", 400));
    expect(list[1]?.role).toBe("editor");
    // Same DO under the normalized name.
    expect(await spaceStub(env.SPACE, "list@example.com").list()).toHaveLength(3);
  });

  it("markTrashed, list({trashed}), restore and remove; absent rows are no-ops", async () => {
    const space = spaceStub(env.SPACE, "trash@example.com");
    await space.upsert(entry("t1", "One", 1));
    await space.upsert(entry("t2", "Two", 2));
    await space.markTrashed(id("t1"), 50);
    expect((await space.list()).map((e) => e.id)).toEqual([id("t2")]);
    expect(await space.list({ trashed: true })).toEqual([entry("t1", "One", 1, { trashedAt: 50 })]);
    expect((await space.list({ trashed: false })).map((e) => e.id)).toEqual([id("t2")]);

    await space.restore(id("t1"));
    expect((await space.list()).map((e) => e.id)).toEqual([id("t2"), id("t1")]);
    await space.remove(id("t2"));
    expect((await space.list()).map((e) => e.id)).toEqual([id("t1")]);

    await space.markTrashed(id("zz"), 1);
    await space.restore(id("zz"));
    await space.remove(id("zz"));
    expect(await space.list({ trashed: true })).toEqual([]);
  });

  it("query is a case-insensitive substring; %, _ and \\ are literal", async () => {
    const space = spaceStub(env.SPACE, "query@example.com");
    await space.upsert(entry("q1", "Shopping list", 1));
    await space.upsert(entry("q2", "100% done", 2));
    await space.upsert(entry("q3", "snake_case notes", 3));
    await space.upsert(entry("q4", "path\\to\\file", 4));
    await space.upsert(entry("q5", "Список покупок", 5));
    await space.upsert(entry("q6", "1000 done", 6));
    await space.upsert(entry("q7", "snakeXcase", 7));

    const ids = async (query: string) => (await space.list({ query })).map((e) => e.id);
    expect(await ids("SHOP")).toEqual([id("q1")]);
    expect(await ids("%")).toEqual([id("q2")]);
    expect(await ids("0% d")).toEqual([id("q2")]);
    expect(await ids("_")).toEqual([id("q3")]);
    expect(await ids("e_c")).toEqual([id("q3")]);
    expect(await ids("\\")).toEqual([id("q4")]);
    expect(await ids("h\\t")).toEqual([id("q4")]);
    // Cyrillic folds too (SQLite LIKE would not).
    expect(await ids("список")).toEqual([id("q5")]);
    expect(await ids("ПОКУП")).toEqual([id("q5")]);
    // Blank query means no filter.
    expect(await ids("  ")).toHaveLength(7);
    expect(await ids("nothing")).toEqual([]);
  });

  it("query applies inside the trash too", async () => {
    const space = spaceStub(env.SPACE, "qt@example.com");
    await space.upsert(entry("w1", "Old plan", 1, { trashedAt: 5 }));
    await space.upsert(entry("w2", "New plan", 2));
    expect((await space.list({ query: "plan", trashed: true })).map((e) => e.id)).toEqual([id("w1")]);
    expect((await space.list({ query: "plan" })).map((e) => e.id)).toEqual([id("w2")]);
  });
});

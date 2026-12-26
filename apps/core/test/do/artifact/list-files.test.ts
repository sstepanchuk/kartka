// ArtifactDO.listFiles' page: the rows after a row, at most `limit` of them, in the order of the whole list; no page
// or a malformed one is `invalid` (the page is required since MG3's release, CODEMAP rule 11).
import { newFileId, type FileId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LIST_FILES_LIMIT_MAX, type FileRow } from "../../../src/contracts/artifact-rpc.ts";
import { seedCard, SEED_AUTHOR } from "../../support/seed.ts";

const author = { kind: "member", email: SEED_AUTHOR } as const;

/** Rows written straight into the card's `files` table: two at each `at`, so ties fall to the id. */
async function insertFiles(id: string, n: number): Promise<void> {
  await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (_i, state) => {
    for (let i = 0; i < n; i++) {
      state.storage.sql.exec(
        "INSERT INTO files (id, name, type, size, by, at) VALUES (?, ?, 'text/plain', 1, 'p', ?)",
        newFileId(),
        `f${i}.txt`,
        1000 + Math.floor(i / 2),
      );
    }
  });
}

describe("listFiles' page", () => {
  it("cuts the whole list at a row and a limit", async () => {
    const card = await seedCard();
    await insertFiles(card.id, 9);
    const all = await card.stub.listFiles(author, { limit: LIST_FILES_LIMIT_MAX });
    if (!all.ok) throw new Error(all.error);
    expect(all.files).toHaveLength(9);
    const ids = (files: FileRow[]) => files.map((f) => f.id);
    const first = await card.stub.listFiles(author, { limit: 4 });
    expect(first.ok && ids(first.files)).toEqual(ids(all.files.slice(0, 4)));
    // After a row: strictly later `at`, or the same `at` and a greater id.
    for (const k of [0, 3, 4, 8]) {
      const after = all.files[k] as FileRow;
      const page = await card.stub.listFiles(author, { after: { at: after.at, id: after.id }, limit: 3 });
      expect(page.ok && ids(page.files), `after ${k}`).toEqual(ids(all.files.slice(k + 1, k + 4)));
    }
    // A cursor's id need not be a file id; it compares as text.
    const page = await card.stub.listFiles(author, { after: { at: 1000, id: "~" }, limit: LIST_FILES_LIMIT_MAX });
    expect(page.ok && ids(page.files)).toEqual(ids(all.files.slice(2)));
  });

  it("refuses a malformed page; access is checked first", async () => {
    const card = await seedCard();
    const bad: unknown[] = [
      undefined,
      {},
      { limit: 0 },
      { limit: LIST_FILES_LIMIT_MAX + 1 },
      { limit: 1.5 },
      { limit: "2" },
      { limit: 2, extra: 1 },
      { limit: 2, after: { at: 1 } },
      { limit: 2, after: { at: -1, id: "a" } },
      { limit: 2, after: { at: 1, id: "x".repeat(65) } },
      { limit: 2, after: { at: 1, id: "a", more: 1 } },
      null,
    ];
    for (const p of bad)
      expect(await card.stub.listFiles(author, p as { limit: number }), JSON.stringify(p)).toEqual({
        ok: false,
        error: "invalid",
      });
    expect(await card.stub.listFiles({ kind: "member", email: "stranger@example.com" }, { limit: 0 })).toEqual({
      ok: false,
      error: "not_found",
    });
    expect((await card.stub.listFiles(author, { after: { at: 0, id: "" as FileId }, limit: 1 })).ok).toBe(true);
  });
});

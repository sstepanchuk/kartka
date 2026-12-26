// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/files.ts: people's uploads: recordFile,
// canUpload, listFiles, getFile, forgetFile. Fixtures: ./support.ts.
import { FILE_MAX_BYTES, UPLOAD_BYTES_PER_DAY_MAX } from "@kartka/proto/data";
import { newFileId, type FileId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LIST_FILES_LIMIT_MAX } from "../../../src/contracts/artifact-rpc.ts";
import { AUTHOR, linkClaims, member, newLink, ownerClaims, seed } from "./support.ts";

describe("files", () => {
  it("recordFile at data level; listFiles and getFile at any level", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view");
    const id = newFileId();
    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error();
    const r = await s.stub.recordFile(linkClaims(data), { id, name: "photo.webp", type: "image/webp", size: 1234 });
    // The current rev, which the caller signs the reply URL's content token for.
    expect(r).toMatchObject({
      ok: true,
      file: { id, name: "photo.webp", type: "image/webp", size: 1234, by: "Carol" },
      rev: meta.meta.rev,
    });
    // Same id again never overwrites.
    expect(await s.stub.recordFile(linkClaims(data), { id, name: "x", type: "image/png", size: 1 })).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(
      await s.stub.recordFile(linkClaims(view), { id: newFileId(), name: "x", type: "image/png", size: 1 }),
    ).toEqual({
      ok: false,
      error: "forbidden",
    });
    for (const f of [
      { id: "short", name: "x", type: "image/png", size: 1 },
      { id: newFileId(), name: "", type: "image/png", size: 1 },
      { id: newFileId(), name: "x", type: "image/png", size: -1 },
      { id: newFileId(), name: "x", type: "image/png", size: 26 * 1024 * 1024 },
    ]) {
      expect(await s.stub.recordFile(member(AUTHOR), f as never)).toEqual({ ok: false, error: "invalid" });
    }
    const list = await s.stub.listFiles(linkClaims(view), { limit: LIST_FILES_LIMIT_MAX });
    expect(list.ok && list.files.map((f) => f.id)).toEqual([id]);
    expect(list.ok && list.rev).toBe(meta.meta.rev);
    expect(await s.stub.getFile(linkClaims(view), id)).toMatchObject({ ok: true, file: { id } });
    expect(await s.stub.getFile(linkClaims(view), newFileId())).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.getFile(linkClaims(view), "nope" as FileId)).toEqual({ ok: false, error: "not_found" });
  });

  it("canUpload answers as recordFile would and writes nothing (the shell asks it before it reads a photo)", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view");
    const gone = await newLink(s, "data");
    expect((await s.stub.revokeLink(member(AUTHOR), gone.id)).ok).toBe(true);
    expect(await s.stub.canUpload(linkClaims(data), 1234)).toEqual({ ok: true });
    expect(await s.stub.canUpload(member(AUTHOR), 1234)).toEqual({ ok: true });
    expect(await s.stub.canUpload(linkClaims(view), 1234)).toEqual({ ok: false, error: "forbidden" });
    // A person's link learns no reason (decision 119): revoked and trashed are both not_found.
    expect(await s.stub.canUpload(linkClaims(gone), 1234)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.canUpload(member("stranger@example.com"), 1)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.canUpload(linkClaims(data), FILE_MAX_BYTES + 1)).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.canUpload(linkClaims(data), -1)).toEqual({ ok: false, error: "invalid" });
    // Past today's byte ceiling: refused like recordFile.
    expect(await s.stub.canUpload(linkClaims(data), UPLOAD_BYTES_PER_DAY_MAX + 1)).toEqual({
      ok: false,
      error: "invalid",
    });
    const rows = await runInDurableObject(s.raw, (_i, st) => st.storage.sql.exec("SELECT id FROM files").toArray());
    expect(rows).toEqual([]);
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await s.stub.canUpload(linkClaims(data), 1)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.canUpload(ownerClaims(s.author), 1)).toEqual({ ok: false, error: "trashed" });
  });
});

describe("forgetFile", () => {
  it("drops only the caller's own row", async () => {
    const s = await seed();
    const a = await newLink(s, "data", "A");
    const b = await newLink(s, "data", "B");
    const id = newFileId();
    expect((await s.stub.recordFile(linkClaims(a), { id, name: "x.png", type: "image/png", size: 1 })).ok).toBe(true);
    expect(await s.stub.forgetFile(linkClaims(b), id)).toEqual({ ok: true });
    expect((await s.stub.getFile(member(AUTHOR), id)).ok).toBe(true);
    expect(await s.stub.forgetFile(linkClaims(a), id)).toEqual({ ok: true });
    expect(await s.stub.getFile(member(AUTHOR), id)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.forgetFile(linkClaims(await newLink(s, "view")), id)).toEqual({
      ok: false,
      error: "forbidden",
    });
  });
});

// The publish pipeline over MCP (publish/pipeline.ts; ARCHITECTURE 7, 9.3, 9.8): kartka_upload,
// publish with {upload} and {keep}, kartka_edit with files and delete, the daily ceiling, the version limits, the
// cleaner and extras seams.
// The shell's PUT is played here by writing the staged object and calling uploadStored, as `/up` does; the PUT
// itself is tested in test/routes/people/up.test.ts and test/e2e/uploads.test.ts.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX } from "@kartka/proto/data";
import type { ArtifactId } from "@kartka/proto/ids";
import { spaceStub } from "../../src/contracts/stubs.ts";
import { type StagedUpload } from "../../src/contracts/space-rpc.ts";
import { ASSET_MAX_BYTES, assetKey, stagedKey } from "../../src/contracts/r2-keys.ts";
import { parseUploadToken, uploadKeyOf, type UploadId } from "../../src/lib/upload-token.ts";
import { ORIGIN } from "@kartka/site/hosts";
import type { VersionExtras, VersionText } from "../../src/images/types.ts";
import { cleanMedia, type MediaCleaner } from "../../src/media/index.ts";
import { PUBLISH_FILE_MAX_BYTES } from "../../src/publish/inputs.ts";
import { McpClient, textOf, viaHandler } from "../support/mcp.ts";
import { PAGE, PNG, PNG_B64 } from "../support/seed.ts";
import { signAccess } from "../support/access.ts";
import { fakeSpace, realDeps } from "../support/deps.ts";
import {
  APP0,
  EOI,
  ICC,
  IDAT,
  IEND,
  IHDR,
  PNG_SIG,
  SECRET,
  SOI,
  VP8L,
  bytes as fileBytes,
  cameraExif,
  chunk,
  contains,
  exifApp1,
  jpegFrame,
  minimalTiff,
  riff,
  riffChunk,
  vp8x,
} from "../media/fixtures.ts";

const MiB = 1024 * 1024;
const enc = new TextEncoder();

async function client(email: string, deps = realDeps()): Promise<McpClient> {
  return new McpClient(await signAccess(email), { transport: viaHandler(deps) });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Deterministic bytes that look like nothing in particular. */
function bytesOf(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** A "JPEG": the cleaner doubles here do not parse, they only see the bytes. */
const jpeg = (n: number, seed = 1): Uint8Array => {
  const b = bytesOf(n, seed);
  b.set([0xff, 0xd8, 0xff], 0);
  return b;
};

type Answer = { path: string; upload: UploadId; curl: string };

/** The PUT URL: the last quoted word of the answer's curl line (7.1: no separate target). */
function urlOf(a: Answer | undefined): string {
  const m = /'([^']+)'$/.exec(a?.curl ?? "");
  if (!m?.[1]) throw new Error(`no URL in curl: ${a?.curl}`);
  return m[1];
}

async function declare(c: McpClient, files: Record<string, Uint8Array>, ref?: string): Promise<Answer[]> {
  const decl = await Promise.all(
    Object.entries(files).map(async ([path, b]) => ({ path, size: b.byteLength, sha256: await sha256(b) })),
  );
  const r = await c.ok("kartka_upload", { ...(ref !== undefined ? { ref } : {}), files: decl });
  return r["files"] as Answer[];
}

/** What the shell's PUT does once the bytes checked out: the staged object, then the row (9.8 step 2). */
async function put(email: string, a: Answer, bytes: Uint8Array): Promise<void> {
  const token = new URL(urlOf(a)).pathname.split("/")[2] ?? "";
  const parsed = parseUploadToken(token);
  if (!parsed) throw new Error(`bad upload url ${urlOf(a)}`);
  const key = await uploadKeyOf(parsed.secret);
  if (!key || key.id !== a.upload) throw new Error("token does not match the upload id");
  await env.BUCKET.put(stagedKey(parsed.spaceId, key.id), bytes);
  const r = await spaceStub(env.SPACE, email).uploadStored(
    key.id,
    key.tokenHash,
    { size: bytes.byteLength, sha256: await sha256(bytes), cleaned: false },
    Date.now(),
  );
  if (!r) throw new Error("uploadStored refused");
}

/** Declares and stores files; the upload ids by path. */
async function upload(
  c: McpClient,
  email: string,
  files: Record<string, Uint8Array>,
  ref?: string,
): Promise<Record<string, UploadId>> {
  const answers = await declare(c, files, ref);
  const out: Record<string, UploadId> = {};
  for (const a of answers) {
    await put(email, a, files[a.path] as Uint8Array);
    out[a.path] = a.upload;
  }
  return out;
}

async function objectBytes(key: string): Promise<Uint8Array | null> {
  const obj = await env.BUCKET.get(key);
  return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
}

/** The card's `agent_uploads` counter (do/schema.ts COUNTER): `d` its day, `n` files, `b` bytes; null if never set. */
async function agentUploads(id: ArtifactId): Promise<unknown> {
  return runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (_i, st) => {
    const r = st.storage.sql
      .exec<{ day: number; n: number; bytes: number }>("SELECT day, n, bytes FROM counters WHERE k = 'agent_uploads'")
      .toArray()[0];
    return r === undefined ? null : { d: r.day, n: r.n, b: r.bytes };
  });
}

type Pub = { id: ArtifactId; version: number; rev: string; files: { path: string; size: number; type: string }[] };

/** A publish or edit answer with the version's rev and files from the DO: the answer does not list the files (7.1). */
async function pubOf(answer: Promise<Record<string, unknown>>): Promise<Pub> {
  const r = await answer;
  const id = r["id"] as ArtifactId;
  const meta = await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (_i, st) => {
    const rows = st.storage.sql
      .exec<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k IN ('rev', 'manifest')")
      .toArray();
    return new Map(rows.map((row) => [row.k, row.v]));
  });
  const files = JSON.parse(meta.get("manifest") ?? "[]") as Pub["files"];
  return {
    ...r,
    id,
    version: r["version"] as number,
    rev: meta.get("rev") ?? "",
    files: files.map((f) => ({ path: f.path, size: f.size, type: f.type })),
  };
}

// ---------------------------------------------------------------------------------------------------------

describe("kartka_upload", () => {
  it("answers an upload id and a curl line per file, in order; the URL is on the shell host", async () => {
    const now = Date.UTC(2026, 11, 22, 10, 0, 0);
    const email = "Up-Answer@Example.com";
    const deps = realDeps({ now: () => now });
    const c = await client(email, deps);
    const photo = jpeg(1000);
    const r = await c.ok("kartka_upload", {
      files: [
        { path: "photos/cat.jpg", size: photo.byteLength, sha256: await sha256(photo), type: "image/jpeg" },
        { path: "notes.txt", size: 5, sha256: "a".repeat(64), type: "text/plain" },
        { path: "clip.mov", size: 25 * MiB, sha256: "b".repeat(64) },
      ],
    });
    expect(Object.keys(r)).toEqual(["files"]);
    const files = r["files"] as Answer[];
    expect(files.map((f) => f.path)).toEqual(["photos/cat.jpg", "notes.txt", "clip.mov"]);
    const spaceId = deps.spaceId("up-answer@example.com");
    expect(spaceId).toMatch(/^[0-9a-f]{64}$/);
    for (const [i, type] of ["image/jpeg", "text/plain; charset=utf-8", "video/quicktime"].entries()) {
      const f = files[i] as Answer;
      // No target (7.1, Q108): the URL is in curl.
      expect(Object.keys(f)).toEqual(["path", "upload", "curl"]);
      expect(f.upload).toMatch(/^[A-Za-z0-9_-]{22}$/);
      const url = urlOf(f);
      expect(url.startsWith(`${ORIGIN.shell}/up/${spaceId}.`)).toBe(true);
      const parsed = parseUploadToken(url.slice(`${ORIGIN.shell}/up/`.length));
      expect((await uploadKeyOf(parsed?.secret ?? ""))?.id).toBe(f.upload);
      expect(f.curl).toBe(`curl --fail-with-body -sS -X PUT -H 'Content-Type: ${type}' --data-binary @FILE '${url}'`);
    }
    // Rows exist and wait for the PUT.
    const space = spaceStub(env.SPACE, email);
    const first = files[0] as Answer;
    const key = await uploadKeyOf(parseUploadToken(urlOf(first).split("/up/")[1] ?? "")?.secret ?? "");
    expect(await space.uploadFind(first.upload, key?.tokenHash ?? "", now)).toMatchObject({
      path: "photos/cat.jpg",
      state: "pending",
      artifactId: null,
    });
  });

  it("refuses bad declarations before any DO, with the path named", async () => {
    const c = await client(
      "up-refuse@example.com",
      realDeps({
        artifact: () => {
          throw new Error("no DO");
        },
        space: () => {
          throw new Error("no DO");
        },
      }),
    );
    const ok = { path: "a.jpg", size: 10, sha256: "a".repeat(64) };
    const cases: [unknown[], string, Record<string, unknown>?][] = [
      [[], "invalid", { field: "files" }],
      [Array.from({ length: 21 }, (_, i) => ({ ...ok, path: `p${i}.jpg` })), "invalid", { field: "files" }],
      [[{ ...ok, sha256: "A".repeat(64) }], "invalid", { path: "a.jpg", field: "sha256" }],
      [[{ ...ok, sha256: "a".repeat(63) }], "invalid", { field: "sha256" }],
      [[{ ...ok, size: 0 }], "invalid", { field: "size" }],
      [[{ ...ok, size: -5 }], "invalid", { field: "size" }],
      [[{ ...ok, size: ASSET_MAX_BYTES + 1 }], "too_large", { path: "a.jpg", max: ASSET_MAX_BYTES }],
      [
        [{ ...ok, path: "big.txt", size: PUBLISH_FILE_MAX_BYTES + 1 }],
        "too_large",
        { path: "big.txt", max: PUBLISH_FILE_MAX_BYTES },
      ],
      [[{ ...ok, path: "data.bin", size: PUBLISH_FILE_MAX_BYTES + 1 }], "too_large", { max: PUBLISH_FILE_MAX_BYTES }],
      [[{ ...ok, path: "IMG_0001.HEIC" }], "unsupported_media", { path: "IMG_0001.HEIC" }],
      [[{ ...ok, path: "x.heif" }], "unsupported_media", {}],
      [[ok, ok], "invalid", { path: "a.jpg", reason: "duplicate path" }],
      [[{ ...ok, path: "../a.jpg" }], "invalid", {}],
      [[{ ...ok, path: "_f/a.jpg" }], "invalid", {}],
      [[{ ...ok, type: "image/png" }], "invalid", { field: "type" }],
    ];
    for (const [files, error, details] of cases) {
      const e = await c.err("kartka_upload", { files });
      expect(e, JSON.stringify(files).slice(0, 100)).toMatchObject({ error, ...(details ?? {}) });
    }
    // A reason that names the next step takes the place of the generic hint (7.1).
    const heic = await c.err("kartka_upload", { files: [{ ...ok, path: "x.heic" }] });
    expect(heic["reason"]).toContain("convert it to JPEG at full size");
    expect(heic["hint"]).toBeUndefined();
    // The type is compared without parameters and case.
    const fine = await client("up-refuse@example.com");
    expect(
      (await fine.ok("kartka_upload", { files: [{ ...ok, path: "n.txt", type: "Text/Plain; charset=UTF-8" }] }))[
        "files"
      ],
    ).toHaveLength(1);
  });

  it("a ref binds the uploads to it and must be the caller's live artifact", async () => {
    const owner = await client("up-ref@example.com");
    const pub = await pubOf(owner.ok("kartka_publish", { title: "Mine", files: [{ path: "index.html", text: PAGE }] }));
    const [a] = await declare(owner, { "a.jpg": jpeg(10) }, pub.id);
    const key = await uploadKeyOf(parseUploadToken(urlOf(a).split("/up/")[1] ?? "")?.secret ?? "");
    expect(
      await spaceStub(env.SPACE, "up-ref@example.com").uploadFind(
        a?.upload as UploadId,
        key?.tokenHash ?? "",
        Date.now(),
      ),
    ).toMatchObject({
      artifactId: pub.id,
    });
    const stranger = await client("up-stranger@example.com");
    expect(
      await stranger.err("kartka_upload", { ref: pub.id, files: [{ path: "a.jpg", size: 1, sha256: "a".repeat(64) }] }),
    ).toMatchObject({ error: "not_found" });
    expect((await owner.ok("kartka_trash", { ref: pub.id }))["id"]).toBe(pub.id);
    expect(
      await owner.err("kartka_upload", { ref: pub.id, files: [{ path: "a.jpg", size: 1, sha256: "a".repeat(64) }] }),
    ).toMatchObject({ error: "trashed" });
    expect(
      await owner.err("kartka_upload", {
        ref: "not an id",
        files: [{ path: "a.jpg", size: 1, sha256: "a".repeat(64) }],
      }),
    ).toMatchObject({ error: "invalid", field: "ref" });
  });

  it("the person's 24-hour caps answer rate_limited with the hint", async () => {
    const c = await client("up-caps@example.com");
    const twenty = (i: number) =>
      Array.from({ length: 20 }, (_, j) => ({ path: `p${i}/${j}.png`, size: 1, sha256: "a".repeat(64) }));
    for (let i = 0; i < 25; i++) await c.ok("kartka_upload", { files: twenty(i) });
    const e = await c.err("kartka_upload", { files: [{ path: "one.png", size: 1, sha256: "a".repeat(64) }] });
    expect(e).toMatchObject({
      error: "rate_limited",
      reason: expect.stringContaining("500 uploads or 2 GB declared in 24 hours"),
    });
    expect(e["hint"]).toBeUndefined();
  });
});

describe("kartka_publish with {upload}, and kartka_edit replace: true with {upload} and {keep}", () => {
  it("a new artifact from unbound uploads: stored bytes, manifest of the stored bytes, single use", async () => {
    const email = "pub-up@example.com";
    const deps = realDeps();
    const c = await client(email, deps);
    const photo = jpeg(3000, 2);
    const notes = enc.encode("Shopping: bread, milk.\n");
    const ids = await upload(c, email, { "photos/cat.jpg": photo, "notes.txt": notes });
    const pub = await pubOf(
      c.ok("kartka_publish", {
        title: "Uploads",
        files: [
          { path: "index.html", text: PAGE },
          { path: "photos/cat.jpg", upload: ids["photos/cat.jpg"] },
          { path: "notes.txt", upload: ids["notes.txt"] },
        ],
      }),
    );
    expect(pub.version).toBe(1);
    expect(pub.files).toEqual([
      { path: "index.html", size: enc.encode(PAGE).byteLength, type: "text/html; charset=utf-8" },
      { path: "notes.txt", size: notes.byteLength, type: "text/plain; charset=utf-8" },
      { path: "photos/cat.jpg", size: photo.byteLength, type: "image/jpeg" },
    ]);
    expect(await objectBytes(assetKey(pub.id, pub.rev as never, "photos/cat.jpg"))).toEqual(photo);
    const head = await env.BUCKET.head(assetKey(pub.id, pub.rev as never, "photos/cat.jpg"));
    expect(head?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(head?.customMetadata?.["sha256"]).toBe(await sha256(photo));
    const meta = await c.chunk("kartka_read", { ref: pub.id, path: "notes.txt" });
    expect(meta.body).toBe("Shopping: bread, milk.\n");
    // Staged objects are gone; the uploads are used (marked after the answer: 7.1).
    await Promise.all(deps.deferred);
    const spaceId = realDeps().spaceId(email);
    for (const id of Object.values(ids)) expect(await env.BUCKET.head(stagedKey(spaceId, id))).toBeNull();
    const again = await c.err("kartka_publish", {
      title: "Again",
      files: [
        { path: "index.html", text: PAGE },
        { path: "photos/cat.jpg", upload: ids["photos/cat.jpg"] },
      ],
    });
    expect(again).toMatchObject({
      error: "invalid",
      upload: ids["photos/cat.jpg"],
      reason: expect.stringContaining("already used"),
    });
    // Both count toward the artifact's day.
    const day = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    expect(await agentUploads(pub.id)).toEqual({ d: day, n: 2, b: photo.byteLength + notes.byteLength });
  });

  it("every claim refusal names the upload; a path other than the declared one is invalid", async () => {
    const email = "pub-claim@example.com";
    const c = await client(email);
    const other = await pubOf(c.ok("kartka_publish", { title: "Other", files: [{ path: "index.html", text: PAGE }] }));
    const target = await pubOf(
      c.ok("kartka_publish", { title: "Target", files: [{ path: "index.html", text: PAGE }] }),
    );
    const [pending] = await declare(c, { "p.jpg": jpeg(10) });
    const elsewhere = await upload(c, email, { "e.jpg": jpeg(10, 3) }, other.id);
    const free = await upload(c, email, { "f.jpg": jpeg(10, 4) });
    const replace = (files: unknown[]) =>
      c.err("kartka_edit", {
        ref: target.id,
        base_version: 1,
        replace: true,
        files: [{ path: "index.html", text: PAGE }, ...files],
      });
    expect(await replace([{ path: "x.jpg", upload: "Z".repeat(22) }])).toEqual({
      error: "not_found",
      path: "x.jpg",
      upload: "Z".repeat(22),
      reason: "no such upload, or older than 24 hours: call kartka_upload again",
    });
    expect(await replace([{ path: "p.jpg", upload: pending?.upload }])).toMatchObject({
      error: "invalid",
      reason: expect.stringContaining("not uploaded yet"),
    });
    expect(await replace([{ path: "e.jpg", upload: elsewhere["e.jpg"] }])).toMatchObject({
      error: "invalid",
      reason: expect.stringContaining("another artifact"),
    });
    expect(await replace([{ path: "renamed.jpg", upload: free["f.jpg"] }])).toMatchObject({
      error: "invalid",
      path: "renamed.jpg",
      reason: "this upload was declared for f.jpg",
    });
    expect(await replace([{ path: "f.jpg", upload: "short" }])).toMatchObject({ error: "invalid", path: "f.jpg" });
    expect(await replace([{ path: "f.jpg", upload: free["f.jpg"], text: "x" }])).toMatchObject({
      error: "invalid",
      reason: expect.stringContaining("exactly one"),
    });
    // Another person's upload id is unknown to the caller's Space.
    const stranger = await client("pub-claim-stranger@example.com");
    const theirs = await stranger.err("kartka_publish", {
      title: "S",
      files: [
        { path: "index.html", text: PAGE },
        { path: "f.jpg", upload: free["f.jpg"] },
      ],
    });
    expect(theirs).toMatchObject({ error: "not_found" });
    // The bound one works for its own artifact; the free one still works.
    const ok = await c.ok("kartka_edit", {
      ref: other.id,
      base_version: 1,
      replace: true,
      files: [
        { path: "index.html", text: PAGE },
        { path: "e.jpg", upload: elsewhere["e.jpg"] },
        { path: "f.jpg", upload: free["f.jpg"] },
      ],
    });
    expect(ok["version"]).toBe(2);
    // An uploaded text file is checked for kartka_read's elision marker too (7.1).
    const pasted = await upload(
      c,
      email,
      { "copy.html": new TextEncoder().encode('<img src="data:image/jpeg;base64,...[215 KB elided]">') },
      target.id,
    );
    expect(await replace([{ path: "copy.html", upload: pasted["copy.html"] }])).toMatchObject({
      error: "invalid",
      path: "copy.html",
      reason: expect.stringContaining("raw: true"),
    });
  });

  it("kartka_edit replace: true: a stale base_version is conflict and the upload stays usable; keep carries files over unread", async () => {
    const email = "pub-keep@example.com";
    const c = await client(email);
    const photo = jpeg(5000, 5);
    const v1 = await pubOf(
      c.ok("kartka_publish", {
        title: "Keep",
        files: [
          { path: "index.html", text: PAGE },
          { path: "style.css", text: "p{}" },
        ],
      }),
    );
    const ids = await upload(c, email, { "photo.jpg": photo }, v1.id);
    const stale = await c.err("kartka_edit", {
      ref: v1.id,
      base_version: 7,
      replace: true,
      files: [
        { path: "index.html", text: PAGE },
        { path: "photo.jpg", upload: ids["photo.jpg"] },
      ],
    });
    expect(stale).toMatchObject({ error: "conflict", version: 1 });
    // Nothing of the refused version stays in R2.
    const listed = await env.BUCKET.list({ prefix: `a/${v1.id}/` });
    expect(listed.objects.every((o) => o.key.startsWith(`a/${v1.id}/${v1.rev}/`))).toBe(true);
    const v2 = await pubOf(
      c.ok("kartka_edit", {
        ref: v1.id,
        base_version: 1,
        replace: true,
        files: [
          { path: "index.html", text: `${PAGE}<!-- 2 -->` },
          { path: "style.css", keep: true },
          { path: "photo.jpg", upload: ids["photo.jpg"] },
        ],
      }),
    );
    expect(v2.files.map((f) => f.path)).toEqual(["index.html", "photo.jpg", "style.css"]);
    // keep only: a republish without sending the photo again.
    const v3 = await pubOf(
      c.ok("kartka_edit", {
        ref: v1.id,
        base_version: 2,
        replace: true,
        title: "Kept",
        files: [
          { path: "index.html", keep: true },
          { path: "photo.jpg", keep: true },
        ],
      }),
    );
    expect(v3).toMatchObject({ version: 3, title: "Kept" });
    expect(v3.files.map((f) => f.path)).toEqual(["index.html", "photo.jpg"]);
    expect(await objectBytes(assetKey(v1.id, v3.rev as never, "photo.jpg"))).toEqual(photo);
    expect((await env.BUCKET.head(assetKey(v1.id, v3.rev as never, "photo.jpg")))?.customMetadata?.["sha256"]).toBe(
      await sha256(photo),
    );
    expect((await c.chunk("kartka_read", { ref: v1.id, path: "index.html" })).body).toBe(`${PAGE}<!-- 2 -->`);

    expect(
      await c.err("kartka_edit", {
        ref: v1.id,
        base_version: 3,
        replace: true,
        files: [
          { path: "index.html", keep: true },
          { path: "gone.css", keep: true },
        ],
      }),
    ).toMatchObject({
      error: "not_found",
      path: "gone.css",
    });
    expect(
      await c.err("kartka_edit", {
        ref: v1.id,
        base_version: 1,
        replace: true,
        files: [{ path: "index.html", keep: true }],
      }),
    ).toMatchObject({ error: "conflict", version: 3 });
    expect(await c.err("kartka_publish", { title: "New", files: [{ path: "index.html", keep: true }] })).toMatchObject({
      error: "invalid",
      reason: "keep: true works only in kartka_edit with replace: true (it keeps the file of base_version)",
    });
    const stranger = await client("pub-keep-stranger@example.com");
    expect(
      await stranger.err("kartka_edit", {
        ref: v1.id,
        base_version: 3,
        replace: true,
        files: [{ path: "index.html", keep: true }],
      }),
    ).toMatchObject({ error: "not_found" });
  });

  it("kartka_edit replace: true takes an unbound upload once; a file it does not name is gone (decision 117)", async () => {
    const email = "edit-replace-up@example.com";
    const deps = realDeps();
    const c = await client(email, deps);
    const photo = jpeg(4000, 6);
    const v1 = await pubOf(
      c.ok("kartka_publish", {
        title: "Album",
        files: [
          { path: "index.html", text: PAGE },
          { path: "old.css", text: "p{}" },
        ],
      }),
    );
    const ids = await upload(c, email, { "photos/new.jpg": photo });
    const files = [
      { path: "index.html", keep: true },
      { path: "photos/new.jpg", upload: ids["photos/new.jpg"] },
    ];
    const v2 = await pubOf(
      c.ok("kartka_edit", { ref: v1.id, base_version: 1, replace: true, title: "Album 2", files }),
    );
    expect(v2).toMatchObject({ version: 2, title: "Album 2" });
    expect(v2.files.map((f) => f.path)).toEqual(["index.html", "photos/new.jpg"]);
    expect(await objectBytes(assetKey(v1.id, v2.rev as never, "photos/new.jpg"))).toEqual(photo);
    expect(await objectBytes(assetKey(v1.id, v2.rev as never, "old.css"))).toBeNull();
    // The upload is used: a second replace with it is refused, and nothing of that call stays.
    await Promise.all(deps.deferred);
    const again = await c.err("kartka_edit", { ref: v1.id, base_version: 2, replace: true, files });
    expect(again).toMatchObject({
      error: "invalid",
      upload: ids["photos/new.jpg"],
      reason: expect.stringContaining("already used"),
    });
    expect((await c.chunk("kartka_read", { ref: v1.id })).head).toMatchObject({ version: 2 });
  });

  it("uploaded files that are not media are scanned for secrets", async () => {
    const email = "pub-scan@example.com";
    const c = await client(email);
    const ids = await upload(c, email, { "config.yaml": enc.encode("aws_key: AKIAIOSFODNN7EXAMPLE\n") });
    const e = await c.err("kartka_publish", {
      title: "Leak",
      files: [
        { path: "index.html", text: PAGE },
        { path: "config.yaml", upload: ids["config.yaml"] },
      ],
    });
    expect(e).toMatchObject({ error: "secret_detected", findings: [{ path: "config.yaml", kind: "aws_access_key" }] });
  });

  it("version limits: files that are not media 10 MB per version, everything 250 MB, 100 files", async () => {
    const email = "pub-limits@example.com";
    const c = await client(email);
    const two = (i: number) => bytesOf(2 * MiB, i).map((b) => 0x41 + (b % 26));
    const texts: Record<string, Uint8Array> = {};
    for (let i = 0; i < 5; i++) texts[`t${i}.txt`] = two(i);
    const ids = await upload(c, email, texts);
    const files = Object.entries(ids).map(([path, id]) => ({ path, upload: id }));
    // 10 MB of uploaded text plus a small index.html is over the version's 10 MB.
    expect(
      await c.err("kartka_publish", { title: "Many", files: [{ path: "index.html", text: PAGE }, ...files] }),
    ).toMatchObject({
      error: "too_large",
      reason: expect.stringContaining("not media per version"),
    });
    // A refused publish releases its claims: the same uploads work in a smaller version.
    expect(
      (
        await c.ok("kartka_publish", {
          title: "Fewer",
          files: [{ path: "index.html", text: PAGE }, ...files.slice(0, 4)],
        })
      )["version"],
    ).toBe(1);

    // 250 MB: sizes come from the claim, so a fake Space stands in for eleven 25 MB videos (no R2 read happens).
    const fakeUploads: StagedUpload[] = Array.from({ length: 11 }, (_, i) => ({
      id: `${"V".repeat(21)}${String.fromCharCode(65 + i)}` as UploadId,
      path: `v${i}.mp4`,
      key: `up/x/${i}`,
      size: ASSET_MAX_BYTES,
      sha256: "a".repeat(64),
      type: "video/mp4",
    }));
    const space = fakeSpace({
      uploadsClaim: async () => ({ ok: true, uploads: fakeUploads }),
      uploadsRelease: async () => {},
    });
    const big = await client(email, realDeps({ space: () => space }));
    const e = await big.err("kartka_publish", {
      title: "Big",
      files: [{ path: "index.html", text: PAGE }, ...fakeUploads.map((u) => ({ path: u.path, upload: u.id }))],
    });
    expect(e).toMatchObject({ error: "too_large", reason: expect.stringContaining("per version") });
    const count = Array.from({ length: 100 }, (_, i) => ({ path: `f${i}.css`, keep: true }));
    expect(
      await c.err("kartka_publish", { title: "x", files: [{ path: "index.html", text: PAGE }, ...count] }),
    ).toMatchObject({ error: "too_large" });
  });
});

describe("the artifact's daily upload ceiling (9.8 step 4)", () => {
  /** Sets today's agent count and drops the DO's cached budget, so the next commit reads it. */
  async function seedAgentUploads(id: ArtifactId, n: number, b: number): Promise<void> {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    const d = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    await runInDurableObject(stub, (_i, st) => {
      st.storage.sql.exec(
        "INSERT OR REPLACE INTO counters (k, day, n, bytes) VALUES ('agent_uploads', ?, ?, ?)",
        d,
        n,
        b,
      );
    });
    await evictDurableObject(stub);
  }

  it("a publish or an edit past 1 GB or 10,000 files a day is rate_limited; nothing stays and the upload is kept", async () => {
    const email = "ceiling@example.com";
    const deps = realDeps();
    const c = await client(email, deps);
    const v1 = await pubOf(c.ok("kartka_publish", { title: "Ceiling", files: [{ path: "index.html", text: PAGE }] }));
    const photo = jpeg(1000, 12);
    const ids = await upload(c, email, { "a.jpg": photo }, v1.id);

    await seedAgentUploads(v1.id, 1, UPLOAD_BYTES_PER_DAY_MAX - photo.byteLength + 1);
    const byBytes = await c.err("kartka_edit", {
      ref: v1.id,
      base_version: 1,
      replace: true,
      files: [
        { path: "index.html", keep: true },
        { path: "a.jpg", upload: ids["a.jpg"] },
      ],
    });
    expect(byBytes).toMatchObject({
      error: "rate_limited",
      scope: "artifact",
      reason: expect.stringContaining("resets at 00:00 UTC"),
    });
    await seedAgentUploads(v1.id, UPLOAD_FILES_PER_DAY_MAX, 0);
    expect(
      await c.err("kartka_edit", { ref: v1.id, base_version: 1, files: [{ path: "a.jpg", upload: ids["a.jpg"] }] }),
    ).toMatchObject({ error: "rate_limited" });
    await Promise.all(deps.deferred);
    // Only version 1's objects; the version and the count did not move.
    const keys = (await env.BUCKET.list({ prefix: `a/${v1.id}/` })).objects.map((o) => o.key);
    expect(keys).toEqual([`a/${v1.id}/${v1.rev}/index.html`]);
    expect((await c.chunk("kartka_read", { ref: v1.id })).head["version"]).toBe(1);
    expect(await agentUploads(v1.id)).toMatchObject({ n: UPLOAD_FILES_PER_DAY_MAX, b: 0 });

    // Exactly at the ceiling is still allowed, with the same upload.
    await seedAgentUploads(v1.id, UPLOAD_FILES_PER_DAY_MAX - 1, UPLOAD_BYTES_PER_DAY_MAX - photo.byteLength);
    const v2 = await pubOf(
      c.ok("kartka_edit", { ref: v1.id, base_version: 1, files: [{ path: "a.jpg", upload: ids["a.jpg"] }] }),
    );
    expect(v2.version).toBe(2);
    expect(await agentUploads(v1.id)).toMatchObject({ n: UPLOAD_FILES_PER_DAY_MAX, b: UPLOAD_BYTES_PER_DAY_MAX });
    // Kept files and inline files do not count.
    const v3 = await pubOf(
      c.ok("kartka_edit", { ref: v1.id, base_version: 2, files: [{ path: "b.css", text: "p{}" }] }),
    );
    expect(v3.version).toBe(3);
  });
});

describe("kartka_edit with files and delete", () => {
  async function base(c: McpClient): Promise<Pub> {
    return await pubOf(
      c.ok("kartka_publish", {
        title: "Edit",
        files: [
          { path: "index.html", text: PAGE },
          { path: "app.js", text: "console.log(1);" },
          { path: "old.css", text: "p{}" },
          { path: "img/dot.png", base64: PNG_B64 },
        ],
      }),
    );
  }

  it("only files, only delete, and all three in one call: one version each, the rest kept", async () => {
    const email = "edit-files@example.com";
    const deps = realDeps();
    const c = await client(email, deps);
    const v1 = await base(c);
    const photo = jpeg(4000, 9);
    const ids = await upload(c, email, { "photos/a.jpg": photo });
    const v2 = await pubOf(
      c.ok("kartka_edit", {
        ref: v1.id,
        base_version: 1,
        files: [
          { path: "photos/a.jpg", upload: ids["photos/a.jpg"] },
          { path: "app.js", text: "console.log(2);" },
        ],
      }),
    );
    expect(v2.version).toBe(2);
    expect(v2.files.map((f) => f.path)).toEqual(["app.js", "img/dot.png", "index.html", "old.css", "photos/a.jpg"]);
    expect((await c.chunk("kartka_read", { ref: v1.id, path: "app.js" })).body).toBe("console.log(2);");
    expect(await objectBytes(assetKey(v1.id, v2.rev as never, "img/dot.png"))).toEqual(PNG);

    const v3 = await pubOf(c.ok("kartka_edit", { ref: v1.id, base_version: 2, delete: ["old.css"] }));
    expect(v3.files.map((f) => f.path)).toEqual(["app.js", "img/dot.png", "index.html", "photos/a.jpg"]);

    const more = await upload(c, email, { "photos/b.jpg": jpeg(100, 10) });
    const v4 = await pubOf(
      c.ok("kartka_edit", {
        ref: v1.id,
        base_version: 3,
        edits: [{ old: "<h1>Hello</h1>", new: '<h1>Hi</h1><img src="photos/b.jpg">' }],
        files: [{ path: "photos/b.jpg", upload: more["photos/b.jpg"] }],
        delete: ["photos/a.jpg", "img/dot.png"],
      }),
    );
    expect(v4.version).toBe(4);
    expect(v4.files.map((f) => f.path)).toEqual(["app.js", "index.html", "photos/b.jpg"]);
    expect((await c.chunk("kartka_read", { ref: v1.id, path: "index.html" })).body).toContain(
      '<h1>Hi</h1><img src="photos/b.jpg">',
    );
    await Promise.all(deps.deferred);
    const keys = (await env.BUCKET.list({ prefix: `a/${v1.id}/` })).objects.map((o) => o.key).sort();
    expect(keys).toEqual(["app.js", "index.html", "photos/b.jpg"].map((p) => `a/${v1.id}/${v4.rev}/${p}`));
  });

  it("refuses bad requests with the path named, before any write", async () => {
    const c = await client("edit-bad@example.com");
    const v1 = await base(c);
    const edit = (args: Record<string, unknown>) => c.err("kartka_edit", { ref: v1.id, base_version: 1, ...args });
    expect(await edit({})).toMatchObject({ error: "invalid", reason: "give edits, files or delete" });
    expect(await edit({ edits: [] })).toMatchObject({ error: "invalid" });
    expect(await edit({ delete: ["index.html"] })).toMatchObject({ error: "invalid", path: "index.html" });
    expect(await edit({ delete: ["nope.css"] })).toMatchObject({ error: "not_found", path: "nope.css" });
    expect(await edit({ path: "app.js", delete: ["old.css"] })).toMatchObject({ error: "invalid", field: "path" });
    expect(await edit({ files: [{ path: "a.css", text: "x" }], delete: ["a.css"] })).toMatchObject({
      error: "invalid",
      path: "a.css",
    });
    expect(await edit({ delete: ["old.css", "old.css"] })).toMatchObject({ error: "invalid", path: "old.css" });
    expect(
      await edit({ edits: [{ old: "Hello", new: "x" }], files: [{ path: "index.html", text: "x" }] }),
    ).toMatchObject({ error: "invalid", path: "index.html" });
    expect(await edit({ files: [{ path: "old.css", keep: true }] })).toMatchObject({
      error: "invalid",
      path: "old.css",
      reason: expect.stringMatching(/drop keep/),
    });
    expect(await edit({ files: [{ path: "x.jpg", upload: "Z".repeat(22) }] })).toMatchObject({ error: "not_found" });
    expect(await c.err("kartka_edit", { ref: v1.id, base_version: 9, delete: ["old.css"] })).toMatchObject({
      error: "conflict",
      version: 1,
    });
    expect((await c.chunk("kartka_read", { ref: v1.id })).head["version"]).toBe(1);
  });
});

describe("the cleaner and extras seams", () => {
  it("a fake versionExtras gets every text file in manifest order, and its extras land under the new rev", async () => {
    const email = "seam-extras@example.com";
    const seen: VersionText[][] = [];
    const extras: VersionExtras = (texts) => {
      seen.push([...texts]);
      return [{ name: "_img.json", body: JSON.stringify(texts.map((t) => t.path)), contentType: "application/json" }];
    };
    const deps = realDeps({ versionExtras: extras });
    const c = await client(email, deps);
    const ids = await upload(c, email, { "notes.md": enc.encode("# Notes\n"), "pic.jpg": jpeg(50) });
    const v1 = await pubOf(
      c.ok("kartka_publish", {
        title: "Extras",
        files: [
          { path: "index.html", text: PAGE },
          { path: "style.css", base64: btoa("body{background:url(https://example.org/a.png)}") },
          { path: "notes.md", upload: ids["notes.md"] },
          { path: "pic.jpg", upload: ids["pic.jpg"] },
          { path: "dot.png", base64: PNG_B64 },
        ],
      }),
    );
    expect(seen[0]?.map((t) => [t.path, t.type])).toEqual([
      ["index.html", "text/html; charset=utf-8"],
      ["notes.md", "text/markdown; charset=utf-8"],
      ["style.css", "text/css; charset=utf-8"],
    ]);
    expect(seen[0]?.[1]?.text).toBe("# Notes\n");
    expect(seen[0]?.[2]?.text).toContain("https://example.org/a.png");
    expect(new TextDecoder().decode((await objectBytes(`a/${v1.id}/${v1.rev}/_img.json`)) ?? new Uint8Array())).toBe(
      JSON.stringify(["index.html", "notes.md", "style.css"]),
    );
    // Not a file of the version.
    expect(v1.files.map((f) => f.path)).not.toContain("_img.json");
    // kartka_edit: kept text files are read back for it; the extras move with the new rev.
    const v2 = await pubOf(c.ok("kartka_edit", { ref: v1.id, base_version: 1, edits: [{ old: "Hello", new: "Hey" }] }));
    expect(seen[1]?.map((t) => t.path)).toEqual(["index.html", "notes.md", "style.css"]);
    expect(seen[1]?.[0]?.text).toContain("Hey");
    expect(seen[1]?.[2]?.text).toContain("https://example.org/a.png");
    expect(await env.BUCKET.head(`a/${v1.id}/${v2.rev}/_img.json`)).not.toBeNull();
    await Promise.all(deps.deferred);
    expect(await env.BUCKET.head(`a/${v1.id}/${v1.rev}/_img.json`)).toBeNull();
  });

  it("a fake cleaner sees every base64 file with its path's type, never text; a refusal is unsupported_media", async () => {
    const calls: [string, number][] = [];
    const clean: MediaCleaner = (bytes, type) => {
      calls.push([type, bytes.byteLength]);
      if (type === "image/heic" || bytes[0] === 0x00)
        return { ok: false, code: "heif", reason: "HEIC: convert it to JPEG at full size." };
      // Pretend to strip the last byte of every image.
      return type.startsWith("image/")
        ? { ok: true, bytes: bytes.subarray(0, bytes.byteLength - 1), format: "png", removed: ["exif"] }
        : { ok: true, bytes, format: null, removed: [] };
    };
    const c = await client("seam-clean@example.com", realDeps({ clean }));
    const pub = await pubOf(
      c.ok("kartka_publish", {
        title: "Clean",
        files: [
          { path: "index.html", text: PAGE },
          { path: "dot.png", base64: PNG_B64 },
          { path: "font.woff2", base64: btoa("wOF2") },
        ],
      }),
    );
    expect(calls).toEqual([
      ["image/png", PNG.byteLength],
      ["font/woff2", 4],
    ]);
    // The cleaned bytes are what is stored and hashed.
    expect(pub.files.find((f) => f.path === "dot.png")?.size).toBe(PNG.byteLength - 1);
    expect(await objectBytes(assetKey(pub.id, pub.rev as never, "dot.png"))).toEqual(
      PNG.subarray(0, PNG.byteLength - 1),
    );
    const refused = await c.err("kartka_publish", {
      title: "No",
      files: [
        { path: "index.html", text: PAGE },
        { path: "pic.jpg", base64: btoa("\u0000abc") },
      ],
    });
    expect(refused).toEqual({
      error: "unsupported_media",
      path: "pic.jpg",
      reason: "HEIC: convert it to JPEG at full size.",
    });
    // kartka_edit's inline files go through it too.
    const e = await c.err("kartka_edit", {
      ref: pub.id,
      base_version: 1,
      files: [{ path: "pic.jpg", base64: btoa("\u0000abc") }],
    });
    expect(e).toMatchObject({ error: "unsupported_media", path: "pic.jpg" });
  });

  it("a 25 MB uploaded file is copied by streaming, never read whole", async () => {
    const email = "seam-stream@example.com";
    const readWhole: string[] = [];
    // R2 with every whole-body read recorded; streaming reads (`body`) are not.
    const bucket = new Proxy(env.BUCKET, {
      get(target, prop) {
        if (prop !== "get") {
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        }
        return async (key: string) => {
          const obj = await target.get(key);
          if (!obj) return obj;
          const whole =
            <T>(read: () => Promise<T>) =>
            () => {
              readWhole.push(key);
              return read();
            };
          return {
            key: obj.key,
            size: obj.size,
            body: obj.body,
            httpMetadata: obj.httpMetadata,
            customMetadata: obj.customMetadata,
            arrayBuffer: whole(() => obj.arrayBuffer()),
            bytes: whole(() => obj.bytes()),
            text: whole(() => obj.text()),
            json: whole(() => obj.json()),
            blob: whole(() => obj.blob()),
          } as unknown as R2ObjectBody;
        };
      },
    });
    const deps = realDeps({ bucket });
    const c = await client(email, deps);
    const video = bytesOf(ASSET_MAX_BYTES, 77);
    const ids = await upload(c, email, { "clip.mp4": video });
    const v1 = await pubOf(
      c.ok("kartka_publish", {
        title: "Video",
        files: [
          { path: "index.html", text: PAGE },
          { path: "clip.mp4", upload: ids["clip.mp4"] },
        ],
      }),
    );
    expect(v1.files.find((f) => f.path === "clip.mp4")?.size).toBe(ASSET_MAX_BYTES);
    // An edit keeps it: copied again, still never read.
    const v2 = await pubOf(
      c.ok("kartka_edit", { ref: v1.id, base_version: 1, edits: [{ old: "Hello", new: "Video" }] }),
    );
    expect(readWhole.some((k) => k.endsWith("clip.mp4") || k.includes(ids["clip.mp4"] as string))).toBe(false);
    const head = await env.BUCKET.head(assetKey(v1.id, v2.rev as never, "clip.mp4"));
    expect(head?.size).toBe(ASSET_MAX_BYTES);
    expect(head?.httpMetadata?.contentType).toBe("video/mp4");
    expect(head?.customMetadata?.["sha256"]).toBe(await sha256(video));
    const copied = await objectBytes(assetKey(v1.id, v2.rev as never, "clip.mp4"));
    expect(copied && (await sha256(copied))).toBe(await sha256(video));
    // The edited file was read, as it must be.
    expect(readWhole.some((k) => k.endsWith("/index.html"))).toBe(true);
  }, 60_000);

  it("an uploaded or kept object gone at copy time is not_found, and nothing of the version stays", async () => {
    const email = "seam-gone@example.com";
    const c = await client(email);
    const ids = await upload(c, email, { "a.jpg": jpeg(10, 11) });
    await env.BUCKET.delete(stagedKey(realDeps().spaceId(email), ids["a.jpg"] as UploadId));
    const e = await c.err("kartka_publish", {
      title: "Gone",
      files: [
        { path: "index.html", text: PAGE },
        { path: "a.jpg", upload: ids["a.jpg"] },
      ],
    });
    expect(e).toMatchObject({
      error: "not_found",
      path: "a.jpg",
      reason: expect.stringContaining("kartka_upload again"),
    });
    expect(textOf(await c.call("kartka_list", {}))).not.toContain("Gone");
  });
});

// ---------------------------------------------------------------------------------------------------------
// Review fixes: leases, refusal details, races with another commit, data:image URIs and kept media.

function base64Of(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** A JPEG whose Exif holds a GPS block and camera fields (the SECRET marker), and the same photo without them. */
const GPS_JPEG = fileBytes(SOI, APP0, exifApp1(cameraExif(false, 6)), ICC, jpegFrame(), EOI);
const CLEAN_JPEG = fileBytes(SOI, APP0, ICC, ICC, jpegFrame(), EOI);

describe("upload leases and refusal details", () => {
  it("a refused upload is named by its path, and an upload another publish holds is a conflict until released", async () => {
    const email = "lease-mcp@example.com";
    const c = await client(email);
    const ids = await upload(c, email, { "a.jpg": jpeg(500, 3) });
    const id = ids["a.jpg"] as UploadId;
    const space = spaceStub(env.SPACE, email);
    expect((await space.uploadsClaim([id], "art000000009" as ArtifactId, Date.now(), "other")).ok).toBe(true);
    const files = [
      { path: "index.html", text: PAGE },
      { path: "a.jpg", upload: id },
    ];
    expect(await c.err("kartka_publish", { title: "Held", files })).toMatchObject({
      error: "conflict",
      path: "a.jpg",
      upload: id,
    });
    await space.uploadsRelease([id], "other");
    expect((await c.ok("kartka_publish", { title: "Free", files }))["version"]).toBe(1);
  });

  it("two publishes that race for one upload: exactly one commits it", async () => {
    const email = "lease-race@example.com";
    const c = await client(email);
    const ids = await upload(c, email, { "a.jpg": jpeg(500, 4) });
    const files = [
      { path: "index.html", text: PAGE },
      { path: "a.jpg", upload: ids["a.jpg"] },
    ];
    const [x, y] = await Promise.all([
      c.call("kartka_publish", { title: "X", files }),
      c.call("kartka_publish", { title: "Y", files }),
    ]);
    expect([x, y].filter((r) => !r.isError)).toHaveLength(1);
    const loser = JSON.parse(textOf([x, y].find((r) => r.isError) ?? x)) as Record<string, unknown>;
    expect(["conflict", "invalid"]).toContain(loser["error"]);
  });

  it("kartka_upload past the person's ceiling says which ceiling and when it frees", async () => {
    const retryAt = Date.UTC(2026, 11, 23, 9, 30);
    const space = fakeSpace({ uploadsCreate: async () => ({ ok: false, error: "rate_limited", retryAt }) });
    const c = await client("ceiling-person@example.com", realDeps({ space: () => space }));
    const e = await c.err("kartka_upload", { files: [{ path: "a.jpg", size: 10, sha256: "a".repeat(64) }] });
    expect(e).toMatchObject({
      error: "rate_limited",
      scope: "person",
      reason: expect.stringContaining("2026-12-23T09:30:00"),
    });
  });

  it("a kept file that vanished because another commit landed is a conflict, not not_found", async () => {
    const email = "keep-race@example.com";
    const plain = realDeps();
    const c = await client(email, plain);
    const v1 = await pubOf(
      c.ok("kartka_publish", {
        title: "Race",
        files: [
          { path: "index.html", text: PAGE },
          { path: "app.js", text: "console.log(1);" },
        ],
      }),
    );
    const keptKey = assetKey(v1.id, v1.rev as never, "app.js" as never);
    let armed = true;
    const bucket = {
      get: async (key: string, o?: R2GetOptions) => {
        if (armed && key === keptKey) {
          armed = false;
          // Another commit lands between this edit's base check and its read of the kept file.
          await c.ok("kartka_edit", { ref: v1.id, base_version: 1, files: [{ path: "x.css", text: "p{}" }] });
          await Promise.all(plain.deferred);
          return env.BUCKET.get(key, o);
        }
        return env.BUCKET.get(key, o);
      },
      head: (key: string) => env.BUCKET.head(key),
      put: (...a: Parameters<R2Bucket["put"]>) => env.BUCKET.put(...a),
      list: (o?: R2ListOptions) => env.BUCKET.list(o),
      delete: (k: string | string[]) => env.BUCKET.delete(k),
    } as unknown as R2Bucket;
    const racing = await client(email, realDeps({ bucket }));
    const e = await racing.err("kartka_edit", { ref: v1.id, base_version: 1, files: [{ path: "y.css", text: "p{}" }] });
    expect(e).toMatchObject({ error: "conflict", version: 2, base_version: 1 });
  });
});

describe("photos inlined as data:image URIs", () => {
  it("refuses a text file whose data:image photo carries location or camera data, inline or uploaded", async () => {
    const email = "data-uri@example.com";
    const deps = realDeps({ clean: cleanMedia });
    const c = await client(email, deps);
    const html = `<!doctype html><img src="data:image/jpeg;base64,${base64Of(GPS_JPEG)}">`;
    expect(await c.err("kartka_publish", { title: "D", files: [{ path: "index.html", text: html }] })).toMatchObject({
      error: "unsupported_media",
      path: "index.html",
      reason: expect.stringContaining("exif"),
    });
    // JSON escapes "/" as "\/"; base64 has "/" too.
    const json = JSON.stringify({ img: `data:image/jpeg;base64,${base64Of(GPS_JPEG)}` }).replaceAll("/", "\\/");
    expect(json).toContain("data:image\\/jpeg");
    expect(
      await c.err("kartka_publish", {
        title: "D",
        files: [
          { path: "index.html", text: PAGE },
          { path: "d.json", text: json },
        ],
      }),
    ).toMatchObject({
      error: "unsupported_media",
      path: "d.json",
    });
    const ids = await upload(c, email, { "d.json": enc.encode(json) });
    expect(
      await c.err("kartka_publish", {
        title: "D",
        files: [
          { path: "index.html", text: PAGE },
          { path: "d.json", upload: ids["d.json"] },
        ],
      }),
    ).toMatchObject({
      error: "unsupported_media",
      path: "d.json",
    });
    // A clean photo, and a short data:image fragment a script completes at run time, pass.
    const ok = `<img src="data:image/jpeg;base64,${base64Of(CLEAN_JPEG)}"><script>img.src = "data:image/png;base64," + b64;</script>`;
    expect((await c.ok("kartka_publish", { title: "D", files: [{ path: "index.html", text: ok }] }))["version"]).toBe(
      1,
    );
  });

  it("lets a chart's PNG with plain text chunks through, but not a PNG whose text holds an Exif profile", async () => {
    const c = await client("data-uri-png@example.com", realDeps({ clean: cleanMedia }));
    const png = (key: string, value: string): string =>
      base64Of(
        fileBytes(PNG_SIG, IHDR, chunk("tEXt", `${key}\0${value}`), chunk("pHYs", new Uint8Array(9)), IDAT, IEND),
      );
    const chart = `<img src="data:image/png;base64,${png("Software", "Matplotlib version3.9.2, https://matplotlib.org/")}">`;
    expect(
      (await c.ok("kartka_publish", { title: "Chart", files: [{ path: "index.html", text: chart }] }))["version"],
    ).toBe(1);
    const profile = `<img src="data:image/png;base64,${png("Raw profile type exif", `GPS ${SECRET}`)}">`;
    expect(await c.err("kartka_publish", { title: "P", files: [{ path: "index.html", text: profile }] })).toMatchObject(
      {
        error: "unsupported_media",
        path: "index.html",
      },
    );
  });

  it("lets a PNG or WebP through whose Exif holds only the orientation (Q83), but not one with camera data", async () => {
    const c = await client("data-uri-orientation@example.com", realDeps({ clean: cleanMedia }));
    const png = (exif: Uint8Array): string => base64Of(fileBytes(PNG_SIG, IHDR, chunk("eXIf", exif), IDAT, IEND));
    const webp = (exif: Uint8Array): string => base64Of(riff(vp8x(0x08), VP8L, riffChunk("EXIF", exif)));
    const turned = `<img src="data:image/png;base64,${png(minimalTiff(false, 6))}"><img src="data:image/webp;base64,${webp(minimalTiff(true, 6))}">`;
    expect(
      (await c.ok("kartka_publish", { title: "Turned", files: [{ path: "index.html", text: turned }] }))["version"],
    ).toBe(1);
    for (const img of [`png;base64,${png(cameraExif(false, 6))}`, `webp;base64,${webp(cameraExif(true, 6))}`]) {
      expect(
        await c.err("kartka_publish", {
          title: "T",
          files: [{ path: "index.html", text: `<img src="data:image/${img}">` }],
        }),
      ).toMatchObject({
        error: "unsupported_media",
        reason: expect.stringContaining("exif"),
      });
    }
  });

  it("kartka_edit checks only the text its edits add, so an old page with such a photo can still be fixed", async () => {
    const email = "data-uri-edit@example.com";
    // The page was published before the check (a cleaner that keeps everything stands in for that time).
    const old = await client(email, realDeps());
    const page = `<!doctype html><h1>Helo</h1><img src="data:image/jpeg;base64,${base64Of(GPS_JPEG)}">`;
    const v1 = await pubOf(old.ok("kartka_publish", { title: "Old", files: [{ path: "index.html", text: page }] }));
    const c = await client(email, realDeps({ clean: cleanMedia }));
    expect(
      (await c.ok("kartka_edit", { ref: v1.id, base_version: 1, edits: [{ old: "Helo", new: "Hello" }] }))["version"],
    ).toBe(2);
    const add = `<img src="data:image/jpeg;base64,${base64Of(GPS_JPEG)}"><h1>`;
    expect(
      await c.err("kartka_edit", { ref: v1.id, base_version: 2, edits: [{ old: "<h1>", new: add }] }),
    ).toMatchObject({
      error: "unsupported_media",
      path: "index.html",
    });
  });
});

describe("kept files that predate the media cleaner", () => {
  it("are cleaned once when kept, with the new size in the manifest and the mark on the new object", async () => {
    const email = "reclean@example.com";
    // Version 1 is written raw (a cleaner that keeps everything), then loses its mark: a pre-cleaner object.
    const old = await client(email, realDeps());
    const v1 = await pubOf(
      old.ok("kartka_publish", {
        title: "Old",
        files: [
          { path: "index.html", text: PAGE },
          { path: "photo.jpg", base64: base64Of(GPS_JPEG) },
        ],
      }),
    );
    const key = assetKey(v1.id, v1.rev as never, "photo.jpg" as never);
    const raw = await objectBytes(key);
    expect(raw !== null && contains(raw, SECRET)).toBe(true);
    await env.BUCKET.put(key, raw as Uint8Array, { httpMetadata: { contentType: "image/jpeg" } });

    const deps = realDeps({ clean: cleanMedia });
    const c = await client(email, deps);
    const v2 = await pubOf(
      c.ok("kartka_edit", { ref: v1.id, base_version: 1, files: [{ path: "b.css", text: "p{}" }] }),
    );
    const photo = v2.files.find((f) => f.path === "photo.jpg");
    expect(photo?.size).toBeLessThan(GPS_JPEG.length);
    const obj = await env.BUCKET.get(assetKey(v1.id, v2.rev as never, "photo.jpg" as never));
    const stored = new Uint8Array((await obj?.arrayBuffer()) ?? new ArrayBuffer(0));
    expect(contains(stored, SECRET)).toBe(false);
    expect(stored.length).toBe(photo?.size);
    expect(obj?.customMetadata?.["cleaned"]).toBe("1");
    expect(obj?.customMetadata?.["sha256"]).toBe(await sha256(stored));
    // A marked object is copied as it is on the next keep.
    const v3 = await pubOf(
      c.ok("kartka_edit", { ref: v1.id, base_version: 2, files: [{ path: "c.css", text: "p{}" }] }),
    );
    expect(v3.files.find((f) => f.path === "photo.jpg")?.size).toBe(photo?.size);
  });
});

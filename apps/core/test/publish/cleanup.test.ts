// The publish pipeline's cleanup (ARCHITECTURE 9.3 steps 4-6, 9.8): which failure deletes the written revision, which
// gives the leased uploads back, and in what order. A refusal before the commit and a refused commit delete the
// prefix, then release the lease; a commit whose outcome is unknown (it threw, or its cleanup did) keeps the lease
// until it expires, and deletes the prefix only when the DO says the revision is not live. Pinned through
// kartka_publish with one leased upload, on a logging bucket and fake Space and Artifact stubs.

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArtifactId } from "@kartka/proto/ids";
import type { ArtifactStub, SpaceStub } from "../../src/contracts/stubs.ts";
import type { StagedUpload } from "../../src/contracts/space-rpc.ts";
import type { UploadId } from "../../src/lib/upload-token.ts";
import { McpClient, viaHandler } from "../support/mcp.ts";
import { PAGE } from "../support/seed.ts";
import { signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

const EMAIL = "cleanup@example.com";
const UPLOAD = `${"C".repeat(21)}A` as UploadId;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5]);
const FILES = [
  { path: "index.html", text: PAGE },
  { path: "a.jpg", upload: UPLOAD },
];

let jwt: string;
beforeAll(async () => {
  jwt = await signAccess(EMAIL);
});

/** `a/<id>/<rev>/` with the id and the rev of this publish left out. */
const plain = (key: string): string => key.replace(/^a\/[a-z0-9]{12}\/[^/]+\//, "a/ID/REV/");

type World = { log: string[]; nonces: string[] };

/** The staged upload under a fresh key; `stored: false` leaves its bytes out of R2. */
async function staged(stored = true): Promise<StagedUpload> {
  const key = `up/cleanup/${crypto.randomUUID()}`;
  if (stored) await env.BUCKET.put(key, JPEG);
  return {
    id: UPLOAD,
    path: "a.jpg" as StagedUpload["path"],
    key,
    size: JPEG.byteLength,
    sha256: "a".repeat(64),
    type: "image/jpeg",
  };
}

function space(w: World, u: StagedUpload, path = u.path): SpaceStub {
  return {
    uploadsClaim: async (_ids: unknown, _id: unknown, _now: unknown, nonce: string) => {
      w.log.push("claim");
      w.nonces.push(nonce);
      return { ok: true, uploads: [{ ...u, path }] };
    },
    uploadsRelease: async (_ids: unknown, nonce: string) => {
      w.log.push("release");
      w.nonces.push(nonce);
    },
    uploadsUse: async () => {
      w.log.push("use");
    },
  } as unknown as SpaceStub;
}

/** env.BUCKET, logging every put and delete; `failDelete` makes a delete throw. */
function bucket(w: World, failDelete = false): R2Bucket {
  return {
    get: (k: string, o?: R2GetOptions) => env.BUCKET.get(k, o),
    head: (k: string) => env.BUCKET.head(k),
    list: (o?: R2ListOptions) => env.BUCKET.list(o),
    put: (k: string, v: never, o?: R2PutOptions) => {
      w.log.push(`put ${plain(k)}`);
      return env.BUCKET.put(k, v, o);
    },
    delete: async (k: string | string[]) => {
      w.log.push(`delete ${[k].flat().map(plain).join(",")}`);
      if (failDelete) throw new Error("R2 outage");
      return env.BUCKET.delete(k);
    },
  } as unknown as R2Bucket;
}

type Commit = "refused" | "throws";
type Live = "live" | "not live" | "unknown";

/** An Artifact stub whose create is refused or throws; getMeta answers whether the attempted rev is live. */
function artifact(
  w: World,
  commit: Commit,
  live: Live = "not live",
): { stub: ArtifactStub; id: () => ArtifactId | null } {
  let attempted: { id: ArtifactId; rev: string } | null = null;
  const stub = {
    create: async (input: { id: ArtifactId; rev: string }) => {
      w.log.push("create");
      attempted = { id: input.id, rev: input.rev };
      if (commit === "throws") throw new Error("DO outage");
      return { ok: false, error: "rate_limited" };
    },
    getMeta: async () => {
      w.log.push("getMeta");
      if (live === "unknown") throw new Error("DO outage");
      if (live === "not live") return { ok: false, error: "not_found" };
      return { ok: true, meta: { rev: attempted?.rev }, access: { ok: true, level: "owner" } };
    },
  } as unknown as ArtifactStub;
  return { stub, id: () => attempted?.id ?? null };
}

async function keysOf(id: ArtifactId | null): Promise<string[]> {
  if (id === null) return [];
  return (await env.BUCKET.list({ prefix: `a/${id}/` })).objects.map((o) => plain(o.key));
}

const WRITTEN = ["put a/ID/REV/a.jpg", "put a/ID/REV/index.html"];
const DELETED = "delete a/ID/REV/a.jpg,a/ID/REV/index.html";

/** The log without the puts (their order is the pool's), and the puts sorted. */
function split(log: readonly string[]): { steps: string[]; puts: string[] } {
  return { steps: log.filter((l) => !l.startsWith("put ")), puts: log.filter((l) => l.startsWith("put ")).sort() };
}

describe("publish cleanup: the written revision and the upload lease", () => {
  it("a refusal before any write releases the lease and writes nothing", async () => {
    const w: World = { log: [], nonces: [] };
    const u = await staged();
    const deps = realDeps({ space: () => space(w, u, "b.jpg" as StagedUpload["path"]), bucket: bucket(w) });
    const e = await new McpClient(jwt, { transport: viaHandler(deps) }).err("kartka_publish", {
      title: "T",
      files: FILES,
    });
    expect(e).toMatchObject({
      error: "invalid",
      path: "a.jpg",
      upload: UPLOAD,
      reason: "this upload was declared for b.jpg",
    });
    expect(w.log).toEqual(["claim", "release"]);
    expect(w.nonces[0]).toBe(w.nonces[1]);
  });

  it("a copy whose source is gone deletes what was written, then releases the lease", async () => {
    const w: World = { log: [], nonces: [] };
    const u = await staged(false);
    const deps = realDeps({ space: () => space(w, u), bucket: bucket(w) });
    const e = await new McpClient(jwt, { transport: viaHandler(deps) }).err("kartka_publish", {
      title: "T",
      files: FILES,
    });
    expect(e).toMatchObject({
      error: "not_found",
      path: "a.jpg",
      upload: UPLOAD,
      reason: "the uploaded bytes are gone: call kartka_upload again",
    });
    const { steps, puts } = split(w.log);
    expect(puts).toEqual(["put a/ID/REV/index.html"]);
    expect(steps).toEqual(["claim", "delete a/ID/REV/index.html", "release"]);
    expect(w.nonces[0]).toBe(w.nonces[1]);
  });

  it("a refused commit deletes the written revision, then releases the lease", async () => {
    const w: World = { log: [], nonces: [] };
    const u = await staged();
    const a = artifact(w, "refused");
    const deps = realDeps({ space: () => space(w, u), bucket: bucket(w), artifact: () => a.stub });
    const e = await new McpClient(jwt, { transport: viaHandler(deps) }).err("kartka_publish", {
      title: "T",
      files: FILES,
    });
    expect(e).toMatchObject({ error: "rate_limited", scope: "artifact" });
    const { steps, puts } = split(w.log);
    expect(puts).toEqual(WRITTEN);
    expect(steps).toEqual(["claim", "create", DELETED, "release"]);
    expect(await keysOf(a.id())).toEqual([]);
  });

  it("a refused commit whose cleanup throws is an unknown outcome: the lease stays", async () => {
    const w: World = { log: [], nonces: [] };
    const u = await staged();
    const a = artifact(w, "refused");
    const deps = realDeps({ space: () => space(w, u), bucket: bucket(w, true), artifact: () => a.stub });
    const e = await new McpClient(jwt, { transport: viaHandler(deps) }).err("kartka_publish", {
      title: "T",
      files: FILES,
    });
    expect(e["error"]).toBe("internal");
    expect(split(w.log).steps).toEqual(["claim", "create", DELETED]);
    await env.BUCKET.delete((await env.BUCKET.list({ prefix: `a/${a.id()}/` })).objects.map((o) => o.key));
  });

  const thrown: [Live, string[], string[]][] = [
    ["not live", ["claim", "create", "getMeta", DELETED], []],
    ["live", ["claim", "create", "getMeta"], ["a/ID/REV/a.jpg", "a/ID/REV/index.html"]],
    ["unknown", ["claim", "create", "getMeta"], ["a/ID/REV/a.jpg", "a/ID/REV/index.html"]],
  ];
  for (const [live, steps, left] of thrown) {
    it(`a commit that throws keeps the lease; the DO says the rev is ${live}: ${left.length === 0 ? "deleted" : "kept"}`, async () => {
      const w: World = { log: [], nonces: [] };
      const u = await staged();
      const a = artifact(w, "throws", live);
      const deps = realDeps({ space: () => space(w, u), bucket: bucket(w), artifact: () => a.stub });
      const e = await new McpClient(jwt, { transport: viaHandler(deps) }).err("kartka_publish", {
        title: "T",
        files: FILES,
      });
      expect(e["error"]).toBe("internal");
      expect(split(w.log).steps).toEqual(steps);
      expect(await keysOf(a.id())).toEqual(left);
      if (left.length > 0)
        await env.BUCKET.delete((await env.BUCKET.list({ prefix: `a/${a.id()}/` })).objects.map((o) => o.key));
    });
  }

  it("a commit marks the uploads used after it, in the background, and gives no lease back", async () => {
    const w: World = { log: [], nonces: [] };
    const u = await staged();
    const deps = realDeps({ space: () => space(w, u), bucket: bucket(w) });
    const r = await new McpClient(jwt, { transport: viaHandler(deps) }).ok("kartka_publish", {
      title: "T",
      files: FILES,
    });
    expect(r["version"]).toBe(1);
    const { steps, puts } = split(w.log);
    expect(puts).toEqual(WRITTEN);
    expect(steps).toEqual(["claim", "use"]);
    await Promise.all(deps.deferred);
    expect(await keysOf(r["id"] as ArtifactId)).toEqual(["a/ID/REV/a.jpg", "a/ID/REV/index.html"]);
  });
});

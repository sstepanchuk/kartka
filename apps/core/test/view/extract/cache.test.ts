// The extract cache (view/extract/cache.ts; ARCHITECTURE 9.10 step 6).
import { describe, expect, it } from "vitest";
import { EXTRACT_VERSION, type Extract } from "../../../src/view/extract/model.ts";
import {
  extractCacheKey,
  loadExtract,
  readExtract,
  writeExtract,
  type ExtractStore,
} from "../../../src/view/extract/cache.ts";
import type { AgentView } from "../../../src/contracts/artifact-rpc.ts";
import { ORIGIN } from "@kartka/site/hosts";
import { SHOP_HTML } from "../fixtures.ts";

describe("the extract cache", () => {
  const id = "k3x9qv7m2p4a" as AgentView["id"];
  const rev = "v3-abcdefgh" as AgentView["rev"];

  function fakeStore(objects: Record<string, string>): ExtractStore & {
    entries: Map<string, Response>;
    reads: string[];
    waits: Promise<unknown>[];
  } {
    const entries = new Map<string, Response>();
    const reads: string[] = [];
    const waits: Promise<unknown>[] = [];
    const cache = {
      match: async (key: string) => entries.get(key)?.clone(),
      put: async (key: string, res: Response) => {
        entries.set(key, res);
      },
    } as unknown as Cache;
    const bucket = {
      get: async (key: string) => {
        reads.push(key);
        const text = objects[key];
        return text === undefined ? null : { body: new Response(text).body };
      },
    } as unknown as R2Bucket;
    return { cache, bucket, waitUntil: (p) => waits.push(p), entries, reads, waits };
  }

  it("the key holds the shell origin, id, rev and version only", () => {
    expect(extractCacheKey(id, rev)).toBe(`${ORIGIN.shell}/__extract/${id}/${rev}/${EXTRACT_VERSION}`);
    // Version 2: kartka: links in the page lines (links between cards). Entries of version 1 are never read again.
    expect(EXTRACT_VERSION).toBe(2);
    expect(extractCacheKey(id, rev)).toBe(`${ORIGIN.shell}/__extract/${id}/${rev}/2`);
  });

  it("miss: one R2 read of index.html at the rev, then a cache put; hit: no R2 read", async () => {
    const store = fakeStore({ [`a/${id}/${rev}/index.html`]: SHOP_HTML });
    const first = await loadExtract(store, id, rev);
    expect(first?.title).toBe("Weekly shopping");
    expect(store.reads).toEqual([`a/${id}/${rev}/index.html`]);
    await Promise.all(store.waits);
    const put = store.entries.get(extractCacheKey(id, rev));
    expect(put?.headers.get("Cache-Control")).toBe("max-age=2592000");
    const again = await loadExtract(store, id, rev);
    expect(again).toEqual(first);
    expect(store.reads).toHaveLength(1);
  });

  it("no object: null, and nothing cached", async () => {
    const store = fakeStore({});
    expect(await loadExtract(store, id, rev)).toBeNull();
    expect(store.entries.size).toBe(0);
  });

  it("an entry of another version or a broken entry is a miss; cache errors never throw", async () => {
    const store = fakeStore({});
    store.entries.set(extractCacheKey(id, rev), Response.json({ v: EXTRACT_VERSION + 1, title: "" }));
    expect(await readExtract(store, id, rev)).toBeNull();
    store.entries.set(extractCacheKey(id, rev), new Response("{"));
    expect(await readExtract(store, id, rev)).toBeNull();
    const broken: ExtractStore = {
      cache: {
        match: async () => {
          throw new Error("down");
        },
        put: () => {
          throw new Error("down");
        },
      } as unknown as Cache,
      bucket: store.bucket,
      waitUntil: () => {
        throw new Error("no context");
      },
    };
    expect(await readExtract(broken, id, rev)).toBeNull();
    expect(() => writeExtract(broken, id, rev, {} as Extract)).not.toThrow();
  });
});

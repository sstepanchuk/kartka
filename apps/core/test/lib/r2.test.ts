// R2 batch deletes (lib/r2.ts), on the test bucket and on a recording one: every key goes, in batches of
// R2_BATCH, and deletePrefix lists from the start each time (no cursor).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deleteKeys, deletePrefix, R2_BATCH } from "../../src/lib/r2.ts";

type Call =
  | { op: "list"; prefix: string | undefined; limit: number | undefined; cursor: string | undefined }
  | { op: "delete"; n: number };

/** The test bucket, with its list and delete calls written down. */
function recorded(calls: Call[]): R2Bucket {
  const b = env.BUCKET;
  return {
    list: (o?: R2ListOptions) => {
      calls.push({ op: "list", prefix: o?.prefix, limit: o?.limit, cursor: o?.cursor });
      return b.list(o);
    },
    delete: (keys: string | string[]) => {
      calls.push({ op: "delete", n: Array.isArray(keys) ? keys.length : 1 });
      return b.delete(keys);
    },
  } as R2Bucket;
}

async function putMany(prefix: string, n: number): Promise<void> {
  for (let i = 0; i < n; i += 50) {
    await Promise.all(
      Array.from({ length: Math.min(50, n - i) }, (_, j) =>
        env.BUCKET.put(`${prefix}${String(i + j).padStart(5, "0")}`, "x"),
      ),
    );
  }
}

async function countUnder(prefix: string): Promise<number> {
  return (await env.BUCKET.list({ prefix, limit: R2_BATCH })).objects.length;
}

describe("deletePrefix", () => {
  it("deletes every key under the prefix and nothing beside it, a page of R2_BATCH at a time from the start", async () => {
    await putMany("r2t/a/", R2_BATCH + 5);
    await putMany("r2t/b/", 3);
    const calls: Call[] = [];
    await deletePrefix(recorded(calls), "r2t/a/");
    expect(await countUnder("r2t/a/")).toBe(0);
    expect(await countUnder("r2t/b/")).toBe(3);
    const list = { op: "list", prefix: "r2t/a/", limit: R2_BATCH, cursor: undefined };
    expect(calls).toEqual([list, { op: "delete", n: R2_BATCH }, list, { op: "delete", n: 5 }]);
  });

  it("an empty prefix is one list and no delete", async () => {
    const calls: Call[] = [];
    await deletePrefix(recorded(calls), "r2t/none/");
    expect(calls).toEqual([{ op: "list", prefix: "r2t/none/", limit: R2_BATCH, cursor: undefined }]);
  });
});

describe("deleteKeys", () => {
  it("deletes the keys in batches of R2_BATCH; none is no call", async () => {
    await putMany("r2t/k/", R2_BATCH + 1);
    const keys = Array.from({ length: R2_BATCH + 1 }, (_, i) => `r2t/k/${String(i).padStart(5, "0")}`);
    const calls: Call[] = [];
    await deleteKeys(recorded(calls), keys);
    expect(calls).toEqual([
      { op: "delete", n: R2_BATCH },
      { op: "delete", n: 1 },
    ]);
    expect(await countUnder("r2t/k/")).toBe(0);
    const none: Call[] = [];
    await deleteKeys(recorded(none), []);
    expect(none).toEqual([]);
  });
});

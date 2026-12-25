// `kartka.use("storage")` (page-api.ts KvStore): key-value over the `kv` collection, documents `kv/<key>` with
// body `{ value }`. Shared and live like any other data, because it is ordinary db documents.

import type { JsonValue } from "@kartka/proto/data";
import { isPathSegment } from "@kartka/proto/paths";
import type * as Page from "@kartka/proto/page-api";
import { KartkaError } from "./errors.ts";
import { copyOut } from "./values.ts";

const KV_COLLECTION = "kv";

export function createKv(db: Page.Db): Page.KvStore {
  const kv = db.collection<{ value: JsonValue }>(KV_COLLECTION);
  const ref = (key: unknown): Page.DocumentReference<{ value: JsonValue }> => {
    if (!isPathSegment(key)) throw new KartkaError("invalid", `bad key: ${String(key)}`);
    return kv.doc(key);
  };
  return Object.freeze({
    async get(key: string): Promise<JsonValue | undefined> {
      const v = (await ref(key).get()).data()?.value;
      // Snapshots are frozen; a KV read hands out a value the page may change.
      return copyOut(v);
    },
    set: async (key: string, value: JsonValue) => ref(key).set({ value }),
    delete: async (key: string) => ref(key).delete(),
    async list(prefix = ""): Promise<string[]> {
      if (typeof prefix !== "string") throw new KartkaError("invalid", "prefix must be a string");
      const snap = await kv.get();
      return snap.docs
        .map((d) => d.id)
        .filter((id) => id.startsWith(prefix))
        .sort();
    },
  });
}

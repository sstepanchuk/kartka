// Frozen snapshots handed to pages (page-api.ts DocumentSnapshot, QuerySnapshot).

import type { BridgeDoc, SnapshotMetadata } from "@kartka/proto/bridge";
import type { JsonObject } from "@kartka/proto/data";
import type * as Page from "@kartka/proto/page-api";
import { deepFreeze } from "./values.ts";

const metadata = (fromCache: boolean, hasPendingWrites: boolean): Page.SnapshotMetadata =>
  Object.freeze({ fromCache, hasPendingWrites });

export function docSnapshot(path: string, doc: BridgeDoc | undefined, meta: SnapshotMetadata): Page.DocumentSnapshot {
  const data: JsonObject | undefined = doc === undefined ? undefined : deepFreeze(doc.data);
  return Object.freeze({
    id: path.slice(path.lastIndexOf("/") + 1),
    path,
    exists: data !== undefined,
    version: doc?.v ?? 0,
    data: () => data,
    metadata: metadata(meta.fromCache, meta.hasPendingWrites || doc?.pending === true),
  });
}

export function querySnapshot(docs: BridgeDoc[], meta: SnapshotMetadata): Page.QuerySnapshot {
  const snaps = Object.freeze(
    docs.map((d) => docSnapshot(d.path, d, { fromCache: meta.fromCache, hasPendingWrites: false })),
  );
  // Frozen array typed as mutable: page-api.ts promises an array, and freezing keeps every listener's copy intact.
  return Object.freeze({
    docs: snaps as Page.DocumentSnapshot[],
    size: snaps.length,
    empty: snaps.length === 0,
    metadata: metadata(meta.fromCache, meta.hasPendingWrites || docs.some((d) => d.pending === true)),
  });
}

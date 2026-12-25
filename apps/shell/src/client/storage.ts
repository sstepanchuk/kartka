// A page's Web Storage on its host (decision 124, item B24; ARCHITECTURE 9.2 `storage.*`): the shell's half of the
// page's localStorage and sessionStorage (rt/storage.ts is the page's). Each area of a page is one JSON object of
// string items under the page's key in a store of the host: by link this device's localStorage and this tab's
// sessionStorage (browserStore: a top reload keeps both), in chat the card's memory for both. An area is read and
// written whole and changed key by key, so keys a change does not name stay as another tab left them; it is the page's
// own data and goes nowhere else. Its items name every new frame (proto storage.ts STORAGE_NAME_PREFIX), and what the
// frame has not seen follows on its port as `storage.changed` (the Shell keeps what each frame has seen).

import {
  STORAGE_MAX_BYTES,
  STORAGE_NAME_PREFIX,
  type StorageArea,
  type StorageChanges,
  type StorageItems,
} from "@kartka/proto/storage";
import { isPlainObject, jsonByteLength } from "@kartka/proto/json";
import type { ArtifactId } from "@kartka/proto/ids";
import { appError } from "./cache.ts";

/** A store of the host: browserStore over the browser's, or memoryStore. It never refuses a write. */
type HostStore = Pick<Storage, "getItem" | "setItem">;

/** A page's areas on its host (ShellDeps `storage` and `session`). */
type PageStores = { readonly id: ArtifactId; readonly storage: HostStore; readonly session: HostStore };

/** The key of a page's area in a store of the host (one store per area). */
export function storageKey(id: ArtifactId): string {
  return `kartka:${id}`;
}

function storeOf(p: PageStores, area: StorageArea): HostStore {
  return area === "local" ? p.storage : p.session;
}

/**
 * The items of `area` that the host holds; null when it holds none: never stored, lost (evicted, or cleared by the
 * person or the browser), or unreadable (a store that throws, bad JSON, no map). A value that is no string is dropped.
 */
export function readArea(p: PageStores, area: StorageArea): StorageItems | null {
  try {
    const m: unknown = JSON.parse(storeOf(p, area).getItem(storageKey(p.id)) ?? "null");
    return isPlainObject(m)
      ? Object.fromEntries(Object.entries(m).filter((e): e is [string, string] => typeof e[1] === "string"))
      : null;
  } catch {
    return null;
  }
}

/** `items` with `changes` applied, as a new object. Any string is a key, `__proto__` included (Object.fromEntries). */
export function applyChanges(items: StorageItems, changes: StorageChanges): StorageItems {
  const m = new Map(Object.entries(items));
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) m.delete(k);
    else m.set(k, v);
  }
  return Object.fromEntries(m);
}

/**
 * Read, change, write: keys the changes do not name stay as another tab of this page left them. Where the host holds
 * no area, the changes apply to `held`: for an area the host lost (evicted, or cleared by the person or the browser)
 * the Shell passes what the frame holds, so the area comes back whole at the frame's next write and is never stored in
 * part. A page's own clear stores `{}`, so it is no lost area. Past STORAGE_MAX_BYTES it is `too_large` and stores nothing (with this tab's items another tab's
 * may pass the cap).
 */
export function updateArea(p: PageStores, area: StorageArea, changes: StorageChanges, held: StorageItems = {}): void {
  const next = applyChanges(readArea(p, area) ?? held, changes);
  if (jsonByteLength(next, STORAGE_MAX_BYTES) > STORAGE_MAX_BYTES) throw appError("too_large");
  storeOf(p, area).setItem(storageKey(p.id), JSON.stringify(next));
}

/** The name of a frame of page `id`, which rt reads at parse time: both areas. */
export function frameName(id: ArtifactId, local: StorageItems, session: StorageItems): string {
  return `${STORAGE_NAME_PREFIX}${id}:${JSON.stringify({ local, session })}`;
}

/** What differs from the items `was` to the items `now`, as changes; null when nothing does. */
export function diffItems(was: StorageItems, now: StorageItems): StorageChanges | null {
  const out = new Map<string, string | null>(Object.keys(was).map((k) => [k, null]));
  // An inherited property is never a string, so `was[k] === v` holds only for an item of `was`.
  for (const [k, v] of Object.entries(now)) was[k] === v ? out.delete(k) : out.set(k, v);
  return out.size === 0 ? null : Object.fromEntries(out);
}

/** A store in memory: the chat card's areas. */
export function memoryStore(): HostStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

/** The key of a browser store's areas in the order of their use, least recent first, one key after another. */
const USED = "kartka";

/** A refusal for want of room: QuotaExceededError, or its legacy names (QUOTA_EXCEEDED_ERR, code 22; Firefox's NS_ERROR_DOM_QUOTA_REACHED, 1014). */
const isQuota = (e: unknown): boolean => /quota/i.test((e as Error)?.name);

/**
 * The host store over the browser's localStorage or this tab's sessionStorage (`s`; null where the browser gives
 * none). Every page shares the shell origin's quota. A write the browser refuses lives in memory at once; when the
 * refusal is for want of room (isQuota; any other evicts nothing), eviction then removes the areas of other pages,
 * least recently used first (a read or a write uses an area: opening a page reads both of its), until the write is
 * stored. It never removes the area of a page that is open in a tab of the shell origin or kept in a deck: every such
 * card holds a shared Web Lock named by its key (holdArea), and eviction skips each name that `locks.query()` lists
 * as held or waited for. Web Locks, as the browser itself keeps them true across tabs: a tab that closes, crashes or
 * leaves lets go of its locks, where a list in the store would keep a gone tab's pages open for ever. The query is
 * asynchronous, so eviction runs just after the refused write; where the Locks API is absent (`locks` undefined) it
 * does not run, as nothing can say which pages are open. What stays unstored (storage off, the store full of data
 * that is no page's or of open pages, no Locks API) lives in memory for this document's life, as in a browser's
 * private mode: a new version of the page still has it, a top reload does not. So no write is refused, none is lost
 * unseen, and no page's area goes while it is open. One race is left: a tab that opens a page between the query and
 * the removal of its area; its frame has the area, and its next write stores it whole (updateArea `held`).
 */
export function browserStore(s: Storage | null, locks?: Pick<LockManager, "query">): HostStore {
  const mem = new Map<string, string>();
  /** Stores `k` (its copy in memory goes); what the browser threw (1 if it threw nothing), or undefined. */
  const put = (k: string, v: string): unknown => {
    try {
      s!.setItem(k, v);
      mem.delete(k);
    } catch (e) {
      return e || 1;
    }
  };
  const order = (): string[] => (s?.getItem(USED) ?? "").split(" ");
  /** `k` last in the order, and `gone` (evicted) out of it; a refused write keeps the old order (an unlisted area goes first). */
  const use = (k: string, gone: string[] = [], l = order()): void => {
    if (l.at(-1) !== k || gone[0]) put(USED, [...l.filter((x) => x !== k && !gone.includes(x)), k].join(" "));
  };
  /** Frees room for `k`, which waits in memory: a plain try first (another tab may have freed some), then one removal before each try. */
  const evict = async (k: string): Promise<void> => {
    const { held = [], pending = [] } = await locks!.query();
    const open = [...held, ...pending].map((x) => x.name);
    const l = order();
    const gone: string[] = [];
    for (const x of [
      "",
      ...Object.keys(s!)
        .filter((x) => x.startsWith("kartka:") && x !== k && !open.includes(x))
        .sort((a, b) => l.indexOf(a) - l.indexOf(b)),
    ]) {
      if (x) {
        s!.removeItem(x);
        gone.push(x);
      }
      // Done when it is stored, also by a later write meanwhile.
      if (!mem.has(k) || !put(k, mem.get(k)!)) break;
    }
    use(k, gone, l);
  };
  return {
    getItem(k) {
      const v = mem.get(k) ?? s?.getItem(k) ?? null;
      if (v !== null) use(k);
      return v;
    },
    setItem(k, v) {
      const e = put(k, v);
      if (e) mem.set(k, v);
      // A lock query that fails evicts nothing, as where there is no Locks API.
      if (locks && isQuota(e)) evict(k).catch(() => {});
      else use(k);
    },
  };
}

/**
 * Holds page `key`'s areas against eviction (browserStore) until the returned stop runs: a shared Web Lock named by
 * the key, taken in the shell's own document (a frame's opaque origin has no locks). Without the Locks API it holds
 * nothing, and no eviction runs either. A stop before the grant lets go at the grant.
 */
export function holdArea(locks: Pick<LockManager, "request"> | undefined, key: string): () => void {
  let stop!: () => void;
  const held = new Promise<void>((r) => (stop = r));
  locks?.request(key, { mode: "shared" }, () => held).catch(() => {});
  return stop;
}

/**
 * Before B24 the shell kept a page's local map, and in it rt's localStorage items, under `art:local:<id>`. B24 drops
 * that data: every start of the link shell removes such keys, as a tab of an older shell may write one again. The
 * first migration release (MG1) removes this sweep: by then no open tab still runs a shell from before B24.
 */
export function dropOldStores(store: Storage): void {
  for (const k of Object.keys(store)) if (k.startsWith("art:local:")) store.removeItem(k);
}

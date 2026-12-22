// `kartka.use("local")` (page-api.ts LocalStore) and the window.localStorage / sessionStorage replacements.
// The frame has an opaque origin, where the real Storage throws. The local map lives in the shell (per artifact, per
// device): rt loads it whole with `local.load`, keeps a copy for synchronous reads, and sends every change at once
// with `local.update`, the changes of one turn of page code in one message. Changes name keys, and localStorage items
// are fields of one key (LS_KEY), so two tabs of one artifact never erase each other's keys or items.
//
// Pages written for a normal browser read localStorage synchronously while the document parses, before the
// port or `local.load` can arrive. So rt also mirrors the map into `window.name`, which survives reloads and
// in-frame navigations of the same frame and is readable at once; the shell may seed it through the iframe's
// `name` attribute on the first load too. The page could read that name, but the map is its own data. The
// name carries the artifact id, so a frame reused for another artifact never sees this map.

import { applyLocalChanges, LOCAL_MAX_BYTES, LOCAL_NAME_PREFIX, type LocalChange, type LocalMap } from "@kartka/proto/bridge";
import type { ErrorCode, JsonValue } from "@kartka/proto/data";
import { isPlainObject, jsonByteLength } from "@kartka/proto/guards";
import { isArtifactId } from "@kartka/proto/ids";
import type { Page } from "@kartka/proto";
import type { Bridge } from "./bridge.ts";
import { KartkaError } from "./errors.ts";
import { deepFreeze } from "./values.ts";

/**
 * The key under which window.localStorage keeps its items, out of sight of `local.keys()`. The pre-kartka name on
 * purpose: local maps already stored in people's browsers hold the items under it.
 */
export const LS_KEY = "art:localStorage";

/**
 * The name prefix for this frame's artifact, from its http(s) address; null in chat mode (srcdoc), where one
 * frame can show several artifacts and local must stay in memory (ARCHITECTURE 9.7).
 */
function namePrefix(): string | null {
  try {
    const u = new URL(location.href);
    const id = u.pathname.split("/")[1];
    return (u.protocol === "https:" || u.protocol === "http:") && isArtifactId(id) ? `${LOCAL_NAME_PREFIX}${id}:` : null;
  } catch {
    return null;
  }
}

function fromName(prefix: string): LocalMap | null {
  try {
    const n = window.name;
    if (!n.startsWith(prefix)) return null;
    const m: unknown = JSON.parse(n.slice(prefix.length));
    return isPlainObject(m) ? (m as LocalMap) : null;
  } catch {
    return null;
  }
}

/** Same (key, field) means the later change wins; the identity keeps them apart from other keys' changes. */
function changeId(c: LocalChange): string {
  return JSON.stringify(c.field === undefined ? [c.key] : [c.key, c.field]);
}

export class Local {
  private readonly bridge: Bridge | null;
  private map: LocalMap = {};
  private loaded = false;
  /** Changes made before the load answered, replayed over the loaded map. */
  private early: LocalChange[] = [];
  /** Changes of the current turn of page code, sent together when it ends. */
  private batch: Map<string, LocalChange> | null = null;
  /** Settles once the shell has stored the last batch. */
  private last: Promise<void> = Promise.resolve();

  /** Where the map is mirrored in window.name; null: no mirror (no shell, or chat mode). */
  private readonly prefix: string | null;

  constructor(bridge: Bridge | null) {
    this.bridge = bridge;
    this.prefix = bridge === null ? null : namePrefix();
    const named = this.prefix === null ? null : fromName(this.prefix);
    if (named !== null) this.map = deepFreeze(applyLocalChanges(named, []));
  }

  /** Seeds the map once; changes made meanwhile win over the loaded values. */
  seed(loaded: LocalMap): void {
    if (this.loaded) return;
    this.loaded = true;
    this.map = deepFreeze(applyLocalChanges(loaded, this.early));
    this.early = [];
    this.mirror();
  }

  /** One window.localStorage item; `null` removes it. */
  putItem(key: string, value: string | null): ErrorCode | null {
    return this.apply(value === null ? { key: LS_KEY, field: key } : { key: LS_KEY, field: key, value });
  }

  items(): Record<string, string> {
    const v = this.get(LS_KEY);
    return isPlainObject(v) ? (v as Record<string, string>) : {};
  }

  get(key: string): JsonValue | undefined {
    return Object.hasOwn(this.map, key) ? this.map[key] : undefined;
  }

  keys(): string[] {
    return Object.keys(this.map);
  }

  /** Applies a change synchronously, or returns why it cannot be stored. `undefined` deletes. */
  put(key: string, value: JsonValue | undefined): ErrorCode | null {
    if (value === undefined) return this.apply({ key });
    if (jsonByteLength(value, LOCAL_MAX_BYTES) < 0) return "invalid";
    return this.apply({ key, value: structuredClone(value) });
  }

  private apply(change: LocalChange): ErrorCode | null {
    const next = applyLocalChanges(this.map, [change]);
    if (change.value !== undefined && jsonByteLength(next, LOCAL_MAX_BYTES) > LOCAL_MAX_BYTES) return "too_large";
    this.map = deepFreeze(next);
    if (!this.loaded) this.early.push(change);
    this.mirror();
    this.send(change);
    return null;
  }

  private send(change: LocalChange): void {
    const bridge = this.bridge;
    if (bridge === null) return;
    if (this.batch === null) {
      const batch = new Map<string, LocalChange>();
      this.batch = batch;
      this.last = new Promise<void>((resolve, reject) =>
        queueMicrotask(() => {
          this.batch = null;
          bridge.call("local.update", { changes: [...batch.values()] }).then(() => resolve(), reject);
        }),
      );
      // Callers that care await saved(); an unobserved refusal must not surface as an unhandled rejection.
      this.last.catch(() => {});
    }
    const id = changeId(change);
    // Delete first, so the entry moves to the end: order between a key and its fields stays as made.
    this.batch.delete(id);
    this.batch.set(id, change);
  }

  private mirror(): void {
    if (this.prefix === null) return;
    try {
      window.name = this.prefix + JSON.stringify(this.map);
    } catch {
      // best effort: the shell's copy is the real one
    }
  }

  /** Settles once the shell has stored every change made so far (at once when there is no shell). */
  saved(): Promise<void> {
    return this.last;
  }
}

export function createLocalStore(local: Local): Page.LocalStore {
  const change = (key: unknown, value: JsonValue | undefined): Promise<void> => {
    if (typeof key !== "string" || key === LS_KEY) return Promise.reject(new KartkaError("invalid", "bad key"));
    const err = local.put(key, value);
    return err === null ? local.saved() : Promise.reject(new KartkaError(err));
  };
  return Object.freeze({
    get(key: string): JsonValue | undefined {
      const v = key === LS_KEY ? undefined : local.get(key);
      // A copy: the page may change what it reads, the stored value must not change with it.
      return typeof v === "object" && v !== null ? structuredClone(v) : v;
    },
    set: (key: string, value: JsonValue) => (value === undefined ? Promise.reject(new KartkaError("invalid")) : change(key, value)),
    delete: (key: string) => change(key, undefined),
    keys: () => local.keys().filter((k) => k !== LS_KEY),
  });
}

// ---------------------------------------------------------------------------------------------------------
// Storage shims

type Backend = {
  get(k: string): string | null;
  set(k: string, v: string): void;
  remove(k: string): void;
  keys(): string[];
};

function memoryBackend(): Backend {
  const m = new Map<string, string>();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => void m.set(k, v),
    remove: (k) => void m.delete(k),
    keys: () => [...m.keys()],
  };
}

function localBackend(local: Local): Backend {
  const write = (k: string, v: string | null): void => {
    if (local.putItem(k, v) !== null) throw new DOMException("kartka: local storage is full (64 KiB)", "QuotaExceededError");
  };
  return {
    get: (k) => (Object.hasOwn(local.items(), k) ? local.items()[k]! : null),
    set: write,
    remove: (k) => Object.hasOwn(local.items(), k) && write(k, null),
    keys: () => Object.keys(local.items()),
  };
}

/** A Storage look-alike: the methods, `length`, and item access as properties (`localStorage.foo`). */
function storageShim(b: Backend): Storage {
  const api = {
    getItem: (k: unknown) => b.get(String(k)),
    setItem: (k: unknown, v: unknown) => b.set(String(k), String(v)),
    removeItem: (k: unknown) => b.remove(String(k)),
    clear: () => b.keys().forEach((k) => b.remove(k)),
    key: (i: number) => b.keys()[i] ?? null,
    get length() {
      return b.keys().length;
    },
  };
  const own = (p: string | symbol): boolean => typeof p === "symbol" || p in api;
  return new Proxy(api, {
    get: (t, p, r) => (own(p) ? Reflect.get(t, p, r) : (b.get(p as string) ?? undefined)),
    set: (t, p, v) => (own(p) ? false : (b.set(p as string, String(v)), true)),
    deleteProperty: (t, p) => (own(p) || b.remove(p as string), true),
    has: (t, p) => own(p) || b.get(p as string) !== null,
    ownKeys: () => b.keys(),
    getOwnPropertyDescriptor(t, p) {
      const v = own(p) ? null : b.get(p as string);
      return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
    },
  }) as unknown as Storage; // only the Storage surface pages use; the rest of the type is not reachable
}

/** Replaces window.localStorage (backed by `local`) and sessionStorage (memory only, like a session). */
export function installStorage(local: Local): void {
  const shims: [string, Storage][] = [
    ["localStorage", storageShim(localBackend(local))],
    ["sessionStorage", storageShim(memoryBackend())],
  ];
  for (const [name, value] of shims) {
    try {
      Object.defineProperty(window, name, { value, configurable: true, enumerable: true });
    } catch {
      // a browser that refuses: the page keeps the throwing original
    }
  }
}

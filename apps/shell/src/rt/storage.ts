// The page's Web Storage (decision 124, item B24; ARCHITECTURE 6, 9.7): window.localStorage and window.sessionStorage
// as in a browser. The frame's origin is opaque, where the real ones throw, so rt puts its own in place before any
// page script runs. Each area is a map of string items that the shell keeps for the page (client/storage.ts), and the
// copy here answers every read at once: the shell names each frame with both maps (proto storage.ts), and rt keeps
// the name current. The name names its page, and rt reads only its own page's: a frame that comes to another page's
// address (a reused frame, a page that navigates its frame) starts with that page's areas from the shell, never with
// these. A change applies here at once and goes to the shell with the other changes of its turn of page code in one
// `storage.set`. What the page has not seen comes as `storage.changed`; another tab's change to localStorage fires the
// standard `storage` event. Past STORAGE_MAX_BYTES an area throws the standard QuotaExceededError. Without a shell both
// live in memory only, and window.name, anyone's at top level, is not read.

import { STORAGE_MAX_BYTES, STORAGE_NAME_PREFIX, type StorageArea } from "@kartka/proto/storage";
import type { StorageChangedParams } from "@kartka/proto/bridge";
import { isPlainObject, jsonByteLength } from "@kartka/proto/json";
import type { Bridge } from "./bridge.ts";

type Backend = {
  get(k: string): string | null;
  set(k: string, v: string): void;
  remove(k: string): void;
  keys(): string[];
};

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

/**
 * Puts both areas on window, filled from the frame's name, and returns what applies a `storage.changed`. `bridge` null:
 * no shell, both in memory only. `base`: the frame's content base (boot.ts), `<origin>/<id>/<ct>/<rev>/`, whose id the
 * name must hold; null in a chat frame whose host dropped its `<base>`, which is the viewer's new frame, named by it.
 */
export function installStorage(bridge: Bridge | null, base: string | null): (p: StorageChangedParams) => void {
  const n = window.name;
  const head = `${STORAGE_NAME_PREFIX}${base?.split("/")[3] ?? n.slice(STORAGE_NAME_PREFIX.length, n.indexOf(":", STORAGE_NAME_PREFIX.length))}:`;
  let named: unknown;
  try {
    if (bridge !== null && n.startsWith(head)) named = JSON.parse(n.slice(head.length));
  } catch {
    // a name that is no mirror: both start empty
  }
  const maps = {} as Record<StorageArea, Map<string, string>>;
  const busy = {} as Record<StorageArea, Map<string, number>>;
  const shims = {} as Record<StorageArea, Storage>;
  const mirror = (): void => {
    try {
      if (bridge !== null)
        window.name =
          head + JSON.stringify({ local: Object.fromEntries(maps.local), session: Object.fromEntries(maps.session) });
    } catch {
      // best effort: the shell's copy is the real one
    }
  };
  for (const area of ["local", "session"] as const) {
    const v = isPlainObject(named) ? named[area] : null;
    const items = (maps[area] = new Map(
      isPlainObject(v) ? Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string") : [],
    ));
    let turn: Map<string, string | null> | null = null;
    // Keys whose `storage.set` the shell has not answered yet, by their latest one: a change from another tab to such
    // a key is older than ours, which then overwrites it in the shell (as Chromium's own storage cache does).
    const pending = (busy[area] = new Map<string, number>());
    let sent = 0;
    const write = (k: string, v: string | null): void => {
      if ((items.get(k) ?? null) === v) return;
      if (v === null) items.delete(k);
      else if (jsonByteLength(Object.fromEntries(new Map(items).set(k, v)), STORAGE_MAX_BYTES) > STORAGE_MAX_BYTES) {
        throw new DOMException(`kartka: ${area}Storage is full (64 KiB)`, "QuotaExceededError");
      } else items.set(k, v);
      mirror();
      if (bridge === null) return;
      if (turn === null) {
        const changes = (turn = new Map());
        queueMicrotask(() => {
          turn = null;
          const n = ++sent;
          for (const k of changes.keys()) pending.set(k, n);
          const done = (): void => changes.forEach((_, k) => pending.get(k) === n && pending.delete(k));
          bridge.call("storage.set", { area, changes: Object.fromEntries(changes) }).then(done, done);
        });
      }
      turn.set(k, v);
    };
    shims[area] = storageShim({
      get: (k) => items.get(k) ?? null,
      set: write,
      remove: (k) => write(k, null),
      keys: () => [...items.keys()],
    });
    try {
      Object.defineProperty(window, `${area}Storage`, { value: shims[area], configurable: true, enumerable: true });
    } catch {
      // a browser that refuses: the page keeps the throwing original
    }
  }
  return ({ area, changes }) => {
    const items = maps[area];
    for (const [k, v] of Object.entries(changes)) {
      const old = items.get(k) ?? null;
      if (old === v || busy[area].has(k) || (v !== null && typeof v !== "string")) continue;
      if (v === null) items.delete(k);
      else items.set(k, v);
      if (area !== "local") continue;
      // `storageArea` takes a real Storage only, so it is set after.
      const e = new StorageEvent("storage", { key: k, oldValue: old, newValue: v, url: location.href });
      Object.defineProperty(e, "storageArea", { value: shims.local });
      dispatchEvent(e);
    }
    mirror();
  };
}

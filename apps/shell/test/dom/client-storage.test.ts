// client/storage.ts, the shell's half of a page's Web Storage (B24): what the host holds, how it changes, the frame's
// name, the changes a frame has not seen, the browser's store when it is full or off, the lock that keeps an open
// page's area, and the sweep of what older shells kept.
import { STORAGE_NAME_PREFIX } from "@kartka/proto/storage";
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import {
  applyChanges,
  browserStore,
  diffItems,
  dropOldStores,
  frameName,
  holdArea,
  memoryStore,
  readArea,
  storageKey,
  updateArea,
} from "../../src/client/storage.ts";

const ID = "abc123def456" as ArtifactId;

/**
 * A browser's Storage with a quota on its keys and values (UTF-16 code units, as Chromium counts): its items are its
 * own enumerable properties, as a Storage's are, and its methods are on its prototype.
 */
class QuotaStorage {
  declare readonly quota: number;
  constructor(quota: number) {
    Object.defineProperty(this, "quota", { value: quota });
  }
  get length(): number {
    return Object.keys(this).length;
  }
  key(i: number): string | null {
    return Object.keys(this)[i] ?? null;
  }
  getItem(k: string): string | null {
    return Object.hasOwn(this, k) ? (this as unknown as Record<string, string>)[k]! : null;
  }
  setItem(k: string, v: string): void {
    let used = k.length + v.length;
    for (const [x, y] of Object.entries(this)) if (x !== k) used += x.length + String(y).length;
    if (used > this.quota) throw new DOMException("full", "QuotaExceededError");
    (this as unknown as Record<string, string>)[k] = v;
  }
  removeItem(k: string): void {
    delete (this as unknown as Record<string, string>)[k];
  }
  set(k: string, v: string): void {
    (this as unknown as Record<string, string>)[k] = v;
  }
}
const asStorage = (q: QuotaStorage): Storage => q as unknown as Storage;

/** A QuotaStorage that throws `error` for each write it refuses, where QuotaStorage throws the standard one. */
class RefusingStorage extends QuotaStorage {
  declare readonly error: unknown;
  constructor(quota: number, error: unknown) {
    super(quota);
    Object.defineProperty(this, "error", { value: error });
  }
  override setItem(k: string, v: string): void {
    try {
      super.setItem(k, v);
    } catch {
      throw this.error;
    }
  }
}

/** A LockManager's query: the names some tab holds (an open card) or waits for (a card whose lock is not granted yet). */
function locks(held: string[] = [], pending: string[] = []): Pick<LockManager, "query"> {
  return { query: async () => ({ held: held.map((name) => ({ name })), pending: pending.map((name) => ({ name })) }) };
}
/** Eviction runs after the lock query: a macrotask later it is done. */
const evicted = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const [a, b, c, d] = ["aaaaaaaaaaa1", "bbbbbbbbbbb2", "ccccccccccc3", "ddddddddddd4"].map((x) =>
  storageKey(x as ArtifactId),
) as [string, string, string, string];

describe("a page's areas on its host", () => {
  it("reads only string items of a map; no area, a store that throws, no map or bad JSON reads as none (null)", () => {
    const local = memoryStore();
    const session = memoryStore();
    const p = { id: ID, storage: local, session };
    expect(readArea(p, "local")).toBeNull();
    local.setItem(storageKey(ID), '{"a":"1","n":2,"o":{},"__proto__":"p"}');
    session.setItem(storageKey(ID), "[1]");
    expect(readArea(p, "local")).toEqual(JSON.parse('{"a":"1","__proto__":"p"}'));
    expect(readArea(p, "session")).toBeNull();
    local.setItem(storageKey(ID), "{bad");
    expect(readArea(p, "local")).toBeNull();
    const throwing = {
      getItem: (): string => {
        throw new Error("denied");
      },
      setItem: () => {},
    };
    expect(readArea({ ...p, storage: throwing }, "local")).toBeNull();
    local.setItem(storageKey(ID), "{}");
    expect(readArea(p, "local")).toEqual({});
  });

  it("a change to an area the host lost applies to what the frame holds, so the store gets the whole area back", () => {
    const p = { id: ID, storage: memoryStore(), session: memoryStore() };
    updateArea(p, "local", { c: "3" }, { a: "1", b: "2", c: "3" });
    expect(readArea(p, "local")).toEqual({ a: "1", b: "2", c: "3" });
    // A stored area is changed key by key: another tab's keys stay, and what the frame holds does not count.
    p.storage.setItem(storageKey(ID), '{"x":"9"}');
    updateArea(p, "local", { c: null }, { a: "1", b: "2" });
    expect(readArea(p, "local")).toEqual({ x: "9" });
    // Past the cap with what the frame holds: nothing is stored.
    p.storage.setItem(storageKey(ID), "{bad");
    expect(() => updateArea(p, "local", { n: "1" }, { big: "y".repeat(70_000) })).toThrow();
    expect(p.storage.getItem(storageKey(ID))).toBe("{bad");
  });

  it("applies and diffs changes with any string a key, __proto__ included", () => {
    const was = JSON.parse('{"a":"1","b":"2","__proto__":"p"}') as Record<string, string>;
    const now = applyChanges(was, JSON.parse('{"b":null,"c":"3","__proto__":"q","constructor":"k"}'));
    expect(Object.entries(now)).toEqual([
      ["a", "1"],
      ["__proto__", "q"],
      ["c", "3"],
      ["constructor", "k"],
    ]);
    expect(({} as Record<string, unknown>)["c"]).toBeUndefined();
    expect(diffItems(was, now)).toEqual(JSON.parse('{"b":null,"__proto__":"q","c":"3","constructor":"k"}'));
    expect(diffItems(now, now)).toBeNull();
    expect(diffItems({}, JSON.parse('{"toString":"t"}'))).toEqual({ toString: "t" });
  });

  it("names a frame with its page's id and both areas, in the form rt reads", () => {
    expect(frameName(ID, { a: "1" }, {})).toBe(`${STORAGE_NAME_PREFIX}${ID}:{"local":{"a":"1"},"session":{}}`);
  });

  it("a store of the browser that is full evicts other pages' areas, least recently used first, and stores", async () => {
    const q = new QuotaStorage(400);
    const store = browserStore(asStorage(q), locks());
    store.setItem(a, `{"x":"${"1".repeat(20)}"}`);
    store.setItem(b, `{"x":"${"2".repeat(20)}"}`);
    store.setItem(c, `{"x":"${"3".repeat(20)}"}`);
    q.set("other", "data that is no page's");
    // Opening b reads it: b is used after c now, and a is the least recently used.
    expect(store.getItem(b)).toContain("2");
    expect(q.getItem("kartka")!.split(" ")).toEqual(["", a, c, b]);
    store.setItem(d, `{"x":"${"4".repeat(160)}"}`);
    // Until eviction has run, the write lives in memory.
    expect(store.getItem(d)).toContain("4");
    await evicted();
    expect(Object.keys(q).sort()).toEqual([b, c, d, "kartka", "other"].sort());
    expect(q.getItem("kartka")!.split(" ")).toEqual(["", c, b, d]);
    // Bigger still: c goes next, then b; never the page that writes, never what is no page's.
    store.setItem(d, `{"x":"${"4".repeat(250)}"}`);
    await evicted();
    expect(Object.keys(q).sort()).toEqual([d, "kartka", "other"].sort());
    expect(q.getItem("other")).toBe("data that is no page's");
    expect(q.getItem("kartka")!.split(" ")).toEqual(["", d]);
    expect(store.getItem(d)).toBe(`{"x":"${"4".repeat(250)}"}`);
  });

  it("never evicts the area of a page open in any tab or kept in a deck (a held or waited-for lock), only a closed one", async () => {
    const q = new QuotaStorage(400);
    // a is open in another tab, b is a kept card whose lock is not granted yet, c is closed; all three are older than d.
    const store = browserStore(asStorage(q), locks([a], [b]));
    for (const k of [a, b, c]) store.setItem(k, `{"x":"${"1".repeat(40)}"}`);
    store.setItem(d, `{"x":"${"4".repeat(120)}"}`);
    await evicted();
    expect(Object.keys(q).sort()).toEqual([a, b, d, "kartka"].sort());
    // More than only the open ones leave room for: the write stays in memory, and every open area stays whole.
    store.setItem(d, `{"x":"${"4".repeat(250)}"}`);
    await evicted();
    expect([q.getItem(a), q.getItem(b)]).toEqual([`{"x":"${"1".repeat(40)}"}`, `{"x":"${"1".repeat(40)}"}`]);
    expect(q.getItem(d)).toBe(`{"x":"${"4".repeat(120)}"}`);
    expect(store.getItem(d)).toBe(`{"x":"${"4".repeat(250)}"}`);
    // Another document of this shell (a top reload) reads only what the browser kept.
    expect(browserStore(asStorage(q), locks()).getItem(d)).toBe(`{"x":"${"4".repeat(120)}"}`);
  });

  it("a refusal that is not for want of room evicts nothing: the write lives in memory", async () => {
    const q = new RefusingStorage(0, new DOMException("denied", "SecurityError"));
    q.set(a, "{}");
    q.set(b, "{}");
    const store = browserStore(asStorage(q), locks());
    store.setItem(d, '{"k":"v"}');
    await evicted();
    expect(Object.keys(q).sort()).toEqual([a, b].sort());
    expect(store.getItem(d)).toBe('{"k":"v"}');
  });

  it("the legacy quota errors count as a want of room", async () => {
    const legacy = (name: string, code: number): DOMException =>
      Object.defineProperty(new DOMException("full", name), "code", { value: code });
    for (const error of [legacy("QUOTA_EXCEEDED_ERR", 22), legacy("NS_ERROR_DOM_QUOTA_REACHED", 1014)]) {
      const q = new RefusingStorage(100, error);
      q.set(a, `{"x":"${"1".repeat(40)}"}`);
      const store = browserStore(asStorage(q), locks());
      store.setItem(d, `{"x":"${"4".repeat(40)}"}`);
      await evicted();
      expect([q.getItem(a), q.getItem(d)]).toEqual([null, `{"x":"${"4".repeat(40)}"}`]);
    }
  });

  it("without the Locks API eviction does not run: no tab could say what is open, so the write lives in memory", async () => {
    const q = new QuotaStorage(100);
    q.set(a, `{"x":"${"1".repeat(40)}"}`);
    const store = browserStore(asStorage(q));
    store.setItem(d, `{"x":"${"4".repeat(40)}"}`);
    await evicted();
    expect([q.getItem(a), q.getItem(d)]).toEqual([`{"x":"${"1".repeat(40)}"}`, null]);
    expect(store.getItem(d)).toBe(`{"x":"${"4".repeat(40)}"}`);
  });

  it("a lock query that fails evicts nothing, as without the Locks API: the write lives in memory", async () => {
    const q = new QuotaStorage(100);
    q.set(a, `{"x":"${"1".repeat(40)}"}`);
    const store = browserStore(asStorage(q), {
      query: () => Promise.reject(new DOMException("gone", "InvalidStateError")),
    });
    store.setItem(d, `{"x":"${"4".repeat(40)}"}`);
    await evicted();
    expect([q.getItem(a), q.getItem(d)]).toEqual([`{"x":"${"1".repeat(40)}"}`, null]);
    expect(store.getItem(d)).toBe(`{"x":"${"4".repeat(40)}"}`);
  });

  it("an area missing from the order (its write was refused) goes first", async () => {
    const q = new QuotaStorage(150);
    const store = browserStore(asStorage(q), locks());
    store.setItem(a, "{}");
    q.set(b, `{"x":"${"2".repeat(30)}"}`);
    store.setItem(c, `{"x":"${"3".repeat(60)}"}`);
    await evicted();
    expect(q.getItem(a)).toBe("{}");
    expect(q.getItem(b)).toBeNull();
    expect(q.getItem(c)).toContain("3");
  });

  it("what even eviction cannot store lives in memory for this document's life, and a later write that fits stores it", async () => {
    const q = new QuotaStorage(130);
    q.set("other", "x".repeat(60));
    const store = browserStore(asStorage(q), locks());
    const p = { id: ID, storage: store, session: memoryStore() };
    const big = { k: "y".repeat(80) };
    updateArea(p, "local", big);
    await evicted();
    expect(q.getItem(storageKey(ID))).toBeNull();
    expect(readArea(p, "local")).toEqual(big);
    // Another document of this shell (a top reload) reads only what the browser kept.
    expect(readArea({ ...p, storage: browserStore(asStorage(q), locks()) }, "local")).toBeNull();
    updateArea(p, "local", { k: "small" });
    expect(q.getItem(storageKey(ID))).toBe('{"k":"small"}');
    expect(readArea(p, "local")).toEqual({ k: "small" });
    // Storage off (no store at all): memory only.
    const off = { ...p, storage: browserStore(null, locks()) };
    updateArea(off, "local", { a: "1" });
    expect(readArea(off, "local")).toEqual({ a: "1" });
  });

  it("holds a shared lock named by the page's key until the stop, also when the stop comes before the grant", async () => {
    const asked: [string, LockOptions][] = [];
    const granted: Promise<unknown>[] = [];
    let grant: (() => void) | null = null;
    const manager = {
      request: (name: string, options: LockOptions, cb: () => Promise<unknown>) => {
        asked.push([name, options]);
        return new Promise((r) => (grant = () => r(granted.push(cb()))));
      },
    } as unknown as Pick<LockManager, "request">;
    const stop = holdArea(manager, a);
    expect(asked).toEqual([[a, { mode: "shared" }]]);
    grant!();
    await evicted();
    let freed = false;
    void granted[0]!.then(() => (freed = true));
    await evicted();
    expect(freed).toBe(false);
    stop();
    await evicted();
    expect(freed).toBe(true);
    // Stopped before the grant: the grant lets go at once.
    holdArea(manager, b)();
    grant!();
    await evicted();
    let early = false;
    void granted[1]!.then(() => (early = true));
    await evicted();
    expect(early).toBe(true);
    // No Locks API: nothing to hold, and the stop is harmless.
    expect(() => holdArea(undefined, c)()).not.toThrow();
  });

  it("drops the keys older shells kept, art:local:<id>, and nothing else", () => {
    const q = new QuotaStorage(1000);
    for (const k of ["art:local:abc123def456", "kartka:abc123def456", "art:localStorage", "art:local:zzz", "other"])
      q.set(k, "{}");
    dropOldStores(asStorage(q));
    expect(Object.keys(q)).toEqual(["kartka:abc123def456", "art:localStorage", "other"]);
  });
});

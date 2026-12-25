// `kartka.use("db")` (page-api.ts Db) over the bridge.
//
// rt holds no data of its own, so a frame the shell replaces or removes takes nothing with it. Every write goes to
// the shell at once; the shell joins a typing person's writes to one document (proto query.ts `coalesce`), shows
// them in its snapshots at once and answers when the server does. Each listener is one `db.subscribe` with the
// page's own target: the shell evaluates it over its cache, pending writes included, and posts only the result,
// which rt freezes and hands on.

import { validateQuery, validateWriteOps } from "@kartka/proto/guards";
import { isChildOf, isCollectionPath, isDocPath, isPathSegment } from "@kartka/proto/paths";
import { isPlainObject } from "@kartka/proto/json";
import type { BridgeDoc } from "@kartka/proto/bridge";
import type { JsonPrimitive, Query, WhereOp, WriteOp } from "@kartka/proto/data";
import { newDocId } from "@kartka/proto/ids";
import type * as Page from "@kartka/proto/page-api";
import type { Bridge } from "./bridge.ts";
import { KartkaError, isErrorCode, rejectWith } from "./errors.ts";
import { docSnapshot, querySnapshot } from "./snap.ts";

type Snap = Page.DocumentSnapshot | Page.QuerySnapshot;

type Sub = {
  /** The document, or the query's collection. */
  path: string;
  query: boolean;
  next: (s: Snap) => void;
  error: ((e: KartkaError) => void) | undefined;
};

export class Store {
  private readonly bridge: Bridge;
  private readonly subs = new Map<number, Sub>();
  private nextSid = 1;

  constructor(bridge: Bridge) {
    this.bridge = bridge;
    bridge.onSnapshot = (p) => {
      const sub = this.subs.get(p.sid);
      if (sub === undefined) return;
      if (p.error !== undefined) return this.fail(p.sid, new KartkaError(isErrorCode(p.error) ? p.error : "invalid"));
      if (!Array.isArray(p.docs) || !isPlainObject(p.metadata)) return;
      const docs = p.docs.filter(
        (d): d is BridgeDoc =>
          isPlainObject(d) && isPlainObject(d.data) && (sub.query ? isChildOf(d.path, sub.path) : d.path === sub.path),
      );
      const meta = { fromCache: p.metadata.fromCache === true, hasPendingWrites: p.metadata.hasPendingWrites === true };
      const snap = sub.query ? querySnapshot(docs, meta) : docSnapshot(sub.path, docs[0], meta);
      try {
        sub.next(snap);
      } catch (e) {
        console.error(e); // a page bug must not stop the bridge
      }
    };
  }

  write(op: WriteOp): Promise<void> {
    let clean: WriteOp;
    try {
      // Clone first: the page may change its object later, and the check must see what is sent.
      clean = structuredClone(op);
    } catch {
      return rejectWith("invalid");
    }
    const bad = validateWriteOps([clean]);
    if (bad !== null) return rejectWith(bad);
    return this.bridge.call("db.write", { ops: [clean] }).then(() => undefined);
  }

  async getDoc(path: string): Promise<Page.DocumentSnapshot> {
    const r = await this.bridge.call("db.get", { path });
    return docSnapshot(path, r.doc ?? undefined, r.metadata);
  }

  async getQuery(q: Query): Promise<Page.QuerySnapshot> {
    const r = await this.bridge.call("db.query", q);
    return querySnapshot(r.docs, r.metadata);
  }

  subscribe(
    path: string,
    q: Query | null,
    next: (s: Snap) => void,
    error?: (e: KartkaError) => void,
  ): Page.Unsubscribe {
    const sid = this.nextSid++;
    this.subs.set(sid, { path, query: q !== null, next, error });
    const target = q === null ? { kind: "doc" as const, path } : { kind: "query" as const, query: q };
    this.bridge.call("db.subscribe", { sid, target }).catch((e: KartkaError) => this.fail(sid, e));
    return () => {
      if (this.subs.delete(sid)) this.bridge.send("db.unsubscribe", { sid });
    };
  }

  private fail(sid: number, e: KartkaError): void {
    const sub = this.subs.get(sid);
    if (sub === undefined) return;
    this.subs.delete(sid); // error fires at most once, then the subscription is dead
    try {
      if (sub.error !== undefined) sub.error(e);
      else console.error(e);
    } catch (x) {
      console.error(x);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// References

function bad(what: string, v: unknown): TypeError {
  return new TypeError(`kartka: invalid ${what}: ${String(v)}`);
}

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function writeOp(
  op: "set" | "update" | "delete",
  path: string,
  data: unknown,
  opts: Page.WriteOptions | undefined,
): WriteOp {
  const o: Record<string, unknown> = { op, path };
  if (op !== "delete") o["data"] = data;
  if (opts?.ifVersion !== undefined) o["ifVersion"] = opts.ifVersion;
  return o as WriteOp; // shape checked by validateWriteOps in Store.write
}

class DocRef implements Page.DocumentReference {
  readonly id: string;
  readonly path: string;
  private readonly s: Store;

  constructor(s: Store, path: string) {
    if (!isDocPath(path)) throw bad("document path", path);
    this.s = s;
    this.path = path;
    this.id = lastSegment(path);
  }

  get(): Promise<Page.DocumentSnapshot> {
    return this.s.getDoc(this.path);
  }

  set(data: Page.JsonObject, options?: Page.WriteOptions): Promise<void> {
    return this.s.write(writeOp("set", this.path, data, options));
  }

  update(data: Page.PatchObject, options?: Page.WriteOptions): Promise<void> {
    return this.s.write(writeOp("update", this.path, data, options));
  }

  delete(options?: Page.WriteOptions): Promise<void> {
    return this.s.write(writeOp("delete", this.path, undefined, options));
  }

  onSnapshot(next: (snap: Page.DocumentSnapshot) => void, error?: (e: Page.KartkaError) => void): Page.Unsubscribe {
    return this.s.subscribe(this.path, null, next as (s: Snap) => void, error);
  }

  collection<U extends Page.JsonObject = Page.JsonObject>(path: string): Page.CollectionReference<U> {
    // U only narrows what the page reads back; the stored documents are JsonObjects either way.
    return new CollRef(this.s, `${this.path}/${path}`) as unknown as Page.CollectionReference<U>;
  }
}

class QueryImpl implements Page.Query {
  protected readonly s: Store;
  protected readonly q: Query;

  constructor(s: Store, q: Query) {
    this.s = s;
    this.q = q;
  }

  where(field: string, op: WhereOp, value: JsonPrimitive | JsonPrimitive[]): Page.Query {
    const v = Array.isArray(value) ? [...value] : value;
    return this.with({
      ...this.q,
      where: [...(this.q.where ?? []), { field, op, value: v } as NonNullable<Query["where"]>[number]],
    });
  }

  orderBy(field: string, dir: "asc" | "desc" = "asc"): Page.Query {
    // One order only: silently replacing an earlier one would hide a bug in the page.
    if (this.q.orderBy !== undefined) throw bad("query: orderBy is already set", field);
    return this.with({ ...this.q, orderBy: { field, dir } });
  }

  limit(n: number): Page.Query {
    return this.with({ ...this.q, limit: n });
  }

  get(): Promise<Page.QuerySnapshot> {
    return this.s.getQuery(this.q);
  }

  onSnapshot(next: (snap: Page.QuerySnapshot) => void, error?: (e: Page.KartkaError) => void): Page.Unsubscribe {
    return this.s.subscribe(this.q.collection, this.q, next as (s: Snap) => void, error);
  }

  private with(q: Query): Page.Query {
    if (validateQuery(q) !== null) throw bad("query", JSON.stringify(q));
    return new QueryImpl(this.s, q);
  }
}

class CollRef extends QueryImpl implements Page.CollectionReference {
  readonly id: string;
  readonly path: string;

  constructor(s: Store, path: string) {
    if (!isCollectionPath(path)) throw bad("collection path", path);
    super(s, { collection: path });
    this.path = path;
    this.id = lastSegment(path);
  }

  doc(id?: string): Page.DocumentReference {
    if (id !== undefined && !isPathSegment(id)) throw bad("document id", id);
    return new DocRef(this.s, `${this.path}/${id ?? newDocId()}`);
  }

  async add(data: Page.JsonObject): Promise<Page.DocumentReference> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

export function createDb(s: Store): Page.Db {
  // Generic methods return the JsonObject-typed references; T only narrows what the page reads.
  return Object.freeze({
    doc: (path: string) => new DocRef(s, path),
    collection: (path: string) => new CollRef(s, path),
  }) as Page.Db;
}

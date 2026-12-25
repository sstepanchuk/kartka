// The card's reads (ARCHITECTURE 5.4, 9.2 `db.*`): the collections a `welcome` left out, loaded with `sub` (its
// partial replies held until the last), the page's subscriptions and their snapshots, and the views that reads and
// snapshots share. `sub` stays within the DO's per-socket limit for any network delay (the sub pacer, proto ws.ts).

import type { BridgeNotifications, SnapshotMetadata, SubscribeTarget } from "@kartka/proto/bridge";
import type { CollectionPath, DocPath, DocSnapshot, Query } from "@kartka/proto/data";
import { parentOf } from "@kartka/proto/paths";
import { runQuery } from "@kartka/proto/query";
import { AnswerPacer, type ServerMessage } from "@kartka/proto/ws";
import { SOCKET_RATE } from "@kartka/proto/pacing";
import { appError, toBridgeDoc, type AppError, type DocCache, type ViewDoc } from "./cache.ts";
import type { Clock } from "./clock.ts";
import type { Wire } from "./conn.ts";

type Waiter = { resolve: () => void; reject: (e: AppError) => void };

type View = { docs: ViewDoc[]; metadata: SnapshotMetadata };

/** A card's reads, as its Shell (shell.ts) drives them. */
export type Subs = {
  /** Waits for the first `welcome`, then for the collection's `docs` if `welcome` left it out. */
  ensureLoaded(collection: CollectionPath): Promise<void>;
  docMetadata(path: DocPath): SnapshotMetadata;
  queryView(query: Query): View;
  /** `db.subscribe`: a new sid gets its snapshot as soon as its collection is in. */
  addSub(sid: number, target: SubscribeTarget): void;
  removeSub(sid: number): void;
  /** The port they came on is gone. */
  clearSubs(): void;
  /** A `docs` answer to `sub`: it frees pacing for collections still waiting. */
  onDocs(msg: Extract<ServerMessage, { t: "docs" }>): void;
  /**
   * Server-side snapshot semantics: every subscription gets a snapshot whenever its result or metadata changes. Only
   * the result crosses the bridge, and the comparison uses each document's key, not its body.
   */
  refreshSubs(): void;
  /** `welcome`: the collections asked for on the old socket, and omitted ones that subscriptions still need. */
  resumeSubs(): void;
  /** The socket went down: what it was asked is unanswered, and the DO counts afresh on the next one. */
  pauseSubs(): void;
  /** The card's end: every read that waits fails with it. */
  failSubs(error: AppError): void;
};

function targetCollection(t: SubscribeTarget): CollectionPath {
  return t.kind === "doc" ? parentOf(t.path) : t.query.collection;
}

/**
 * The reads over `cache`. `ready` is the card's first `welcome` (Shell.#ready), which reads wait for; `snapshot` posts
 * a `db.snapshot` on the page's current port.
 */
export function cardSubs(
  cache: DocCache,
  wire: Wire,
  clock: Clock,
  ready: () => Promise<void>,
  snapshot: (params: BridgeNotifications["db.snapshot"]) => void,
): Subs {
  /** The page's subscriptions on its current port, by sid. */
  const subs = new Map<number, { target: SubscribeTarget; key: string | null }>();
  const loading = new Map<CollectionPath, { rid: number | null; waiters: Waiter[] }>();
  /** `docs` frames of a `sub` reply that said `more`, by rid, until the last one. */
  const partial = new Map<number, DocSnapshot[]>();
  const pace = new AnswerPacer(SOCKET_RATE.sub);
  let timer: unknown;

  /** Sends `sub` for every collection still waiting for one, as the pacer allows. */
  const flush = (): void => {
    if (!wire.isLive()) return;
    clock.clearTimeout(timer);
    timer = undefined;
    const now = clock.mono();
    for (const [collection, entry] of loading) {
      if (entry.rid !== null) continue;
      const wait = pace.wait(now);
      // Infinity: every sub in the window is still unanswered; its answer calls this again.
      if (wait > 0) {
        if (wait !== Infinity) timer = clock.setTimeout(flush, wait);
        return;
      }
      const rid = wire.nextRid();
      if (!wire.sendFrame({ t: "sub", rid, collection })) return;
      entry.rid = rid;
      pace.sent(rid);
    }
  };

  /** Asks for a collection once per socket; `flush` sends it. */
  const request = (collection: CollectionPath): void => {
    if (!loading.has(collection)) loading.set(collection, { rid: null, waiters: [] });
    flush();
  };

  const docMetadata = (path: DocPath): SnapshotMetadata => ({
    fromCache: !wire.isLive() || !cache.isLoaded(parentOf(path)),
    hasPendingWrites: cache.hasPending((p) => p === path),
  });

  const queryView = (query: Query): View => {
    const c = query.collection;
    return {
      docs: runQuery(cache.children(c), query),
      metadata: {
        fromCache: !wire.isLive() || !cache.isLoaded(c),
        hasPendingWrites: cache.hasPending((p) => parentOf(p) === c),
      },
    };
  };

  const viewFor = (target: SubscribeTarget): View | null => {
    if (!cache.ready) return null;
    // While online, an unloaded collection waits for its `docs`; offline, the cache is all there is.
    if (wire.isLive() && !cache.isLoaded(targetCollection(target))) return null;
    if (target.kind === "query") return queryView(target.query);
    const doc = cache.view(target.path);
    return { docs: doc === null ? [] : [doc], metadata: docMetadata(target.path) };
  };

  const refresh = (): void => {
    for (const [sid, sub] of subs) {
      const view = viewFor(sub.target);
      if (view === null) continue;
      const m = view.metadata;
      const key = `${Number(m.fromCache)}${Number(m.hasPendingWrites)} ${view.docs.map((d) => `${d.path}@${d.key}`).join(" ")}`;
      if (key === sub.key) continue;
      sub.key = key;
      snapshot({ sid, docs: view.docs.map(toBridgeDoc), metadata: m });
    }
  };

  const docs = (msg: Extract<ServerMessage, { t: "docs" }>): void => {
    if (msg.error === undefined && msg.more === true) {
      const held = partial.get(msg.rid) ?? [];
      for (const d of msg.docs) held.push(d);
      partial.set(msg.rid, held);
      return;
    }
    const entry = loading.get(msg.collection);
    const earlier = partial.get(msg.rid) ?? [];
    partial.delete(msg.rid);
    if (msg.error !== undefined) {
      if (entry === undefined || entry.rid !== msg.rid) return;
      // A limit, not a refusal: the DO counted the request, and the pacer sends it again when the window allows.
      if (msg.error === "rate_limited") {
        entry.rid = null;
        return;
      }
      loading.delete(msg.collection);
      for (const w of entry.waiters) w.reject(appError(msg.error));
      for (const [sid, sub] of subs) {
        if (targetCollection(sub.target) !== msg.collection) continue;
        subs.delete(sid);
        snapshot({ sid, error: msg.error });
      }
      return;
    }
    cache.loadCollection(msg.collection, earlier.length > 0 ? [...earlier, ...msg.docs] : msg.docs, msg.seq);
    if (entry !== undefined) {
      loading.delete(msg.collection);
      for (const w of entry.waiters) w.resolve();
    }
    refresh();
  };

  return {
    async ensureLoaded(collection) {
      await ready();
      if (cache.isLoaded(collection)) return;
      await new Promise<void>((resolve, reject) => {
        const entry = loading.get(collection) ?? { rid: null, waiters: [] };
        entry.waiters.push({ resolve, reject });
        loading.set(collection, entry);
        request(collection);
      });
    },

    docMetadata,
    queryView,

    addSub(sid, target) {
      if (subs.has(sid)) throw appError("invalid");
      subs.set(sid, { target, key: null });
      const c = targetCollection(target);
      if (cache.ready && !cache.isLoaded(c)) request(c);
      refresh();
    },

    removeSub(sid) {
      subs.delete(sid);
    },

    clearSubs() {
      subs.clear();
    },

    onDocs(msg) {
      pace.answered(msg.rid, clock.mono());
      docs(msg);
      flush();
    },

    refreshSubs: refresh,

    resumeSubs() {
      for (const sub of subs.values()) {
        const c = targetCollection(sub.target);
        if (!cache.isLoaded(c) && !loading.has(c)) loading.set(c, { rid: null, waiters: [] });
      }
      flush();
    },

    pauseSubs() {
      for (const entry of loading.values()) entry.rid = null;
      partial.clear();
      pace.reset();
      clock.clearTimeout(timer);
      timer = undefined;
    },

    failSubs(error) {
      clock.clearTimeout(timer);
      for (const entry of loading.values()) for (const w of entry.waiters) w.reject(error);
      loading.clear();
    },
  };
}

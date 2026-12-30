// Public API for pages that agents write (ARCHITECTURE 6). This file becomes `kartka.d.ts`, served by the MCP
// `guide` tool, so it is self-contained: no imports, types only. The `declare global` wrapper
// (`var kartka: Kartka; var claude: ClaudeCompat`) is added when kartka.d.ts is emitted; it is not here, so that
// importing these types does not put `kartka` into the Worker's or the shell's global scope.
// Duplicated types (Level, ErrorCode, JSON) are checked against the wire types in index.ts.

/**
 * kartka: the runtime inside every published page. Nothing to include: `rt.js` is already in the page.
 *
 * ```js
 * const db = await kartka.use("db");            // null when this view has no data
 * const me = await kartka.me();                 // { level: "view" | "data" | "owner", person: "Alice" }
 * const stop = db.collection("tasks").orderBy("at").onSnapshot(snap => {
 *   render(snap.docs.map(d => ({ id: d.id, ...d.data() })));
 * });
 * await db.collection("tasks").add({ title: "Bread", done: false, at: Date.now() });
 * await db.doc("tasks/t1").update({ done: true });
 * await db.doc("tasks/t1").delete();
 *
 * const files = await kartka.use("files");      // null at level "view"
 * const { id } = await files.upload(blob);   // images are shrunk to 2048 px WebP first
 * await db.doc("tasks/t1").update({ photo: id });   // store only the id
 * img.src = files.url(id);
 *
 * localStorage.setItem("filter", "done");       // as in a browser: this page, this device, 64 KiB
 * ```
 *
 * Values from data are never markup: put them in the page with `textContent`, never `innerHTML`.
 * `window.claude.use` is the same function as `kartka.use`, so pages written for `claude.use("db")` work.
 */
export interface Kartka {
  /**
   * Resolve a capability, or `null` when this view cannot use it: `db` and `storage` are null when the page
   * is shown without data, `files` is null at level `view`. Calling it again is free. An unknown name
   * resolves `null`.
   */
  use<K extends keyof KartkaCapabilities>(name: K): Promise<KartkaCapabilities[K] | null>;

  /** Who is viewing, and at what level. */
  me(): Promise<Me>;

  /**
   * Share this card as kartka's own Share button does: for its owner kartka opens its share panel and moves the focus
   * into it, for another signed-in person it copies the card's address and says so. Call it only in a person's tap (a
   * click handler); later or too often it does nothing. `place`: a place in this card, as `location.hash` gives it
   * without "#" (default: where the person is now); the address that kartka shares opens there. The page never gets
   * the address. Resolves "opened", "copied", or "unavailable" (no share for this person, such as one who opened a link, no tap,
   * too soon, or a bad place).
   */
  share(options?: { place?: string }): Promise<ShareStatus>;

  /** Whether `share()` would open the panel or copy for this person now. False for a person who opened a link. */
  canShare(): Promise<boolean>;
}

/** What `kartka.share()` did. */
export type ShareStatus = "opened" | "copied" | "unavailable";

/** `window.claude`: compatibility with pages written for Claude artifacts. */
export interface ClaudeCompat {
  use: Kartka["use"];
}

export interface KartkaCapabilities {
  db: Db;
  files: FileStore;
  storage: KvStore;
}

/**
 * - `view`: reads data; every write rejects with `forbidden`.
 * - `data`: reads and changes all data, uploads files.
 * - `owner`: the artifact's author or an editor the author added.
 */
export type Level = "view" | "data" | "owner";

export interface Me {
  level: Level;
  /** The person's name from their link, or the owner's or editor's display name. */
  person: string;
}

// ---------------------------------------------------------------------------------------------------------
// Values

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/** Pass as a field value in `update` to remove that field: `{ photo: { __delete__: true } }`. */
export type DeleteSentinel = { readonly __delete__: true };

export type PatchValue = JsonPrimitive | JsonValue[] | PatchObject | DeleteSentinel;
/** An `update` body: nested objects merge, anything else (arrays included) replaces the field. */
export type PatchObject = { [key: string]: PatchValue };

// ---------------------------------------------------------------------------------------------------------
// Errors

/**
 * - `conflict`: `ifVersion` did not match; `error.current` is the document as stored now.
 * - `forbidden`: your level does not allow this.
 * - `too_large`: a document over 256 KiB, more than 50 changes at once, a file over 25 MB.
 * - `offline`: no connection.
 * - `not_found`: `update` on a document that does not exist.
 * - `invalid`: bad path, value or query, or a photo or video the server cannot use (HEIC, a broken file). Fix the
 *   code or the file; retrying cannot succeed.
 * - `rate_limited`: too many writes or uploads; slow down. Also when pages used up this artifact's daily ceiling of
 *   changed documents or uploaded files (1 GB or 10,000 files a day, the agent's uploaded files included; a guard
 *   against a runaway page): page writes and uploads fail until 00:00 UTC. Agent data writes over MCP do not count.
 * - `expired` / `revoked`: this link no longer works. Show a short note and stop.
 */
export type ErrorCode =
  | "conflict"
  | "forbidden"
  | "too_large"
  | "offline"
  | "not_found"
  | "invalid"
  | "rate_limited"
  | "expired"
  | "revoked";

/** Every rejected promise and every `onSnapshot` error callback gets one of these. Branch on `code`. */
export interface KartkaError extends Error {
  readonly code: ErrorCode;
  /** On `conflict`: the document as stored now (`exists: false` if it is gone). */
  readonly current?: DocumentSnapshot;
}

// ---------------------------------------------------------------------------------------------------------
// db

/**
 * The page's shared document store, live for everyone who has the page open.
 *
 * Paths: slash-separated segments of `A-Z a-z 0-9 _ -` (1 to 128 characters each), at most 8 segments. An
 * even number of segments is a document (`tasks/t1`), an odd number a collection (`tasks`,
 * `boards/b1/columns`). `doc()` and `collection()` throw a `TypeError` for a bad path.
 *
 * A document is a JSON object of at most 256 KiB and 32 levels deep. Keep one document per list item, not a
 * growing array in one document. Store uploaded files by id, never as base64.
 *
 * Writes are last-writer-wins per field. Pass `{ ifVersion: snap.version }` to write only if nobody changed
 * the document since you read it (`0` means "only if it does not exist"). Write on user actions, one write at
 * a time per document, never from render code or a snapshot callback.
 */
export interface Db {
  /** A document. The path needs an even number of segments. */
  doc<T extends JsonObject = JsonObject>(path: string): DocumentReference<T>;
  /** A collection. The path needs an odd number of segments. */
  collection<T extends JsonObject = JsonObject>(path: string): CollectionReference<T>;
}

export interface WriteOptions {
  /** Apply only if the document's version is this; `0` means it must not exist. Else rejects `conflict`. */
  ifVersion?: number;
}

export interface SnapshotMetadata {
  /** Not yet confirmed by the server (loading, offline, reconnecting). A confirmed snapshot follows. */
  fromCache: boolean;
  /** Includes your own writes the server has not acknowledged yet. */
  hasPendingWrites: boolean;
}

/** One document as read. Frozen: copy `data()` before changing it. */
export interface DocumentSnapshot<T extends JsonObject = JsonObject> {
  /** Last path segment. */
  readonly id: string;
  readonly path: string;
  /** A boolean property, not a method. */
  readonly exists: boolean;
  /** The document's version, for `ifVersion`; `0` when it does not exist. */
  readonly version: number;
  /** The body, or `undefined` when `exists` is false. */
  data(): T | undefined;
  readonly metadata: SnapshotMetadata;
}

export interface QuerySnapshot<T extends JsonObject = JsonObject> {
  /** Matching documents, in query order. */
  readonly docs: DocumentSnapshot<T>[];
  readonly size: number;
  readonly empty: boolean;
  readonly metadata: SnapshotMetadata;
}

/** Stops the subscription. Safe to call twice. */
export type Unsubscribe = () => void;

/** Building a reference never touches the network. */
export interface DocumentReference<T extends JsonObject = JsonObject> {
  readonly id: string;
  readonly path: string;

  /** Read once. A missing document is not an error: check `exists`. */
  get(): Promise<DocumentSnapshot<T>>;

  /** Replace the whole document, creating it if absent. */
  set(data: T, options?: WriteOptions): Promise<void>;

  /**
   * Merge fields into an existing document (rejects `not_found` if it does not exist). Nested objects merge;
   * arrays and other values replace. Remove a field with `{ field: { __delete__: true } }`.
   */
  update(data: PatchObject, options?: WriteOptions): Promise<void>;

  /** Delete the document. Idempotent. Documents in its subcollections stay. */
  delete(options?: WriteOptions): Promise<void>;

  /**
   * Call `next` now and on every change, including other people's. Subscribe once (not in render code) and
   * keep the returned function to stop. `error` is called at most once, after which the subscription is
   * dead.
   */
  onSnapshot(next: (snap: DocumentSnapshot<T>) => void, error?: (e: KartkaError) => void): Unsubscribe;

  /** A subcollection under this document. */
  collection<U extends JsonObject = JsonObject>(path: string): CollectionReference<U>;
}

export type WhereOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "array-contains";

/**
 * A filtered, ordered, limited view of one collection's direct documents. Each builder returns a new query.
 * Filters scan the collection, so keep collections to hundreds or a few thousand documents.
 */
export interface Query<T extends JsonObject = JsonObject> {
  /**
   * Filter on a field (`at`, or `meta.priority` for a nested one; keys use `A-Z a-z 0-9 _ -`). Up to 10
   * filters. `in` takes an array of up to 30 values. A document without the field never matches.
   */
  where(field: string, op: "in", value: JsonPrimitive[]): Query<T>;
  where(field: string, op: Exclude<WhereOp, "in">, value: JsonPrimitive): Query<T>;

  /** Order by one field; `dir` defaults to `"asc"`. Documents without the field come last. */
  orderBy(field: string, dir?: "asc" | "desc"): Query<T>;

  /** At most `n` documents, 1 to 1000. */
  limit(n: number): Query<T>;

  /** Read once. */
  get(): Promise<QuerySnapshot<T>>;

  /** Same contract as `DocumentReference.onSnapshot`. */
  onSnapshot(next: (snap: QuerySnapshot<T>) => void, error?: (e: KartkaError) => void): Unsubscribe;
}

export interface CollectionReference<T extends JsonObject = JsonObject> extends Query<T> {
  /** Last path segment. */
  readonly id: string;
  readonly path: string;

  /** A document in this collection. Without `id`, a fresh random id. */
  doc(id?: string): DocumentReference<T>;

  /** Create a document under a fresh random id. */
  add(data: T): Promise<DocumentReference<T>>;
}

// ---------------------------------------------------------------------------------------------------------
// files

export interface UploadedFile {
  /** Store this in your data. */
  id: string;
  /** Usable as `img.src` or a download link. */
  url: string;
}

/**
 * Files people upload: up to 25 MB each, 1 GB and 10,000 files per artifact per UTC day, any type. Images are
 * compressed to 2048 px WebP in the browser before upload. The server removes location and camera data from photos
 * and videos (the orientation stays); a HEIC or a file it cannot read fails with `invalid`. Files other than images,
 * video and audio download instead of opening.
 */
export interface FileStore {
  /** Upload a Blob or File. `name` defaults to the File's name. */
  upload(blob: Blob, options?: { name?: string }): Promise<UploadedFile>;

  /** URL of an uploaded file, from its id. Synchronous. */
  url(id: string): string;
}

// ---------------------------------------------------------------------------------------------------------
// storage

/**
 * Simple shared key-value store, live for everyone, kept in the `kv` collection (document `kv/<key>`, body
 * `{ value }`). Keys follow the path segment rule: `A-Z a-z 0-9 _ -`, 1 to 128 characters; other keys reject
 * `invalid`. Prefer `db` with one document per item when several people edit.
 */
export interface KvStore {
  /** `undefined` when the key is not set. */
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys that start with `prefix` (all keys without one), sorted. */
  list(prefix?: string): Promise<string[]>;
}

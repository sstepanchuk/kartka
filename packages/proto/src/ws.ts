// WebSocket protocol between the shell (or chat viewer) and the Artifact DO (ARCHITECTURE 5.4).
// `wss://<shell host>/ws/<artifactId>`, opened as `new WebSocket(url, [WS_SUBPROTOCOL, token])`; the
// token never goes in the URL. Every frame is one JSON text message, discriminated on `t`.

import {
  type CollectionPath,
  type DocPath,
  type DocSnapshot,
  type ErrorCode,
  type WriteOp,
  type WriteResult,
} from "./data.ts";
import { hasOnlyKeys, isNonNegativeInt, validateWriteOps } from "./guards.ts";
import type { Revision } from "./ids.ts";
import { isPlainObject } from "./json.ts";
import { isCollectionPath } from "./paths.ts";
import { RATE_WINDOW_MS, type RateLimit } from "./pacing.ts";

export const WS_SUBPROTOCOL = "kartka.v1";

/** `view` reads; `data` also writes any data and uploads files; `owner` is the author or an editor. */
export type Level = "view" | "data" | "owner";

// ---------------------------------------------------------------------------------------------------------
// Client -> server

/**
 * First message on every socket, exactly once: any other message before it, or a second one, closes the socket
 * (4400), and nothing is pushed to a socket before it. `since`: the last `seq` seen, when reconnecting.
 */
export type HelloMessage = { t: "hello"; since?: number };

/**
 * Apply `ops` in one transaction. `rid` is chosen by the client (non-negative safe integer, unique among its
 * unacknowledged requests on this socket) and echoed in `ack`.
 *
 * `wid`: exactly `WRITE_ID_RE`, at most `WRITE_ID_MAX` characters, and `n` a safe integer (parseWriteId).
 * `client` is fixed for the life of the client (the shell: its random per-tab id), and `n` strictly grows in the
 * order the client first sends its writes (the shell: `rid`, so `<tab id>.<rid>`). The client resends
 * unacknowledged writes in that same order with the same `wid`, and never resends a write it got an `ack` for.
 *
 * Every document a write changes records `n` as its client's mark. A write is a replay when a document it touches
 * already holds a mark of its client at or above its `n`: the DO applies nothing and answers `ack` with
 * `replayed: true`. A document keeps the marks of its last few writing clients (ARCHITECTURE 5.4), so a replay is
 * missed only if that many other clients wrote it in between. A delete of an absent document changes nothing and
 * leaves no mark.
 */
export type WriteMessage = { t: "write"; rid: number; ops: WriteOp[]; wid?: string };

/** `wid` grammar: `<client>.<n>`, client `[A-Za-z0-9_-]+`, n canonical decimal (one spelling per number). */
export const WRITE_ID_RE = /^([A-Za-z0-9_-]+)\.(0|[1-9][0-9]*)$/;
/** Longest accepted `wid`. */
export const WRITE_ID_MAX = 64;

/** The two parts of a `wid`. */
export type WriteMark = { client: string; n: number };

/**
 * A fresh `wid` client for one tab: 9 random bytes in base64url, 12 characters of the client alphabet, so with any
 * safe-integer `n` the `wid` stays well under WRITE_ID_MAX.
 */
export function newWriteClient(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Ask for a fresh content token (ARCHITECTURE 4.3, 5.4); the server answers with `ct`. Sent when the tab becomes
 * visible with less than an hour left. The DO answers at most one per `CT_REQ_INTERVAL_MS` per socket and ignores
 * the rest.
 */
export type CtRequestMessage = { t: "ct_req" };

export const CT_REQ_INTERVAL_MS = 60_000;

/**
 * Load one whole collection that `welcome` left out (`welcome.omitted`). Answered by `docs` with the same
 * `rid`. Changes to it then arrive in `changes` like any other.
 */
export type SubMessage = { t: "sub"; rid: number; collection: CollectionPath };

export type ClientMessage = HelloMessage | WriteMessage | CtRequestMessage | SubMessage;

// ---------------------------------------------------------------------------------------------------------
// Server -> client

/**
 * Reply to `hello`.
 * - Without `since`, or with `reset: true`: `docs` is a full snapshot of live documents (no tombstones) and
 *   replaces whatever the client holds. `reset` is set when `since` is older than the last tombstone purge
 *   or otherwise unusable.
 * - With a usable `since`: `docs` holds every document changed after it, tombstones included.
 * - `omitted`: collections left out of a full snapshot to stay under `SNAPSHOT_MAX_BYTES`. Each collection is
 *   either complete in `docs` or listed here; load it with `sub`.
 * - `ct` / `ctExp`: content token for `u.kartka`, signed for `rev`, and its expiry (epoch ms).
 * - `version`: current HTML version; `rev`: its revision, the path segment of the frame URL
 *   (`https://<content host>/<id>/<ct>/<rev>/index.html`); `seq`: current change counter.
 */
export type WelcomeMessage = {
  t: "welcome";
  level: Level;
  /** Link's person name, or the member's display name for owners and editors. */
  person: string;
  version: number;
  rev: Revision;
  ct: string;
  ctExp: number;
  seq: number;
  docs: DocSnapshot[];
  reset?: true;
  omitted?: CollectionPath[];
};

/**
 * Reply to a successful `write`: one result per op, in op order. `replayed`: the write was processed earlier (its
 * `wid` was seen) and the state reflects it; `results` are the documents' current versions, and the client must
 * not re-apply its ops to its cache: the newer state already reached it in `welcome` or `changes`.
 */
export type AckOkMessage = { t: "ack"; rid: number; results: WriteResult[]; replayed?: true; error?: never };

/**
 * Reply to a failed `write`; nothing was applied. On `conflict`, `path` names the op that failed and
 * `current` is that document as stored (a tombstone, or `null` if it never existed).
 */
export type AckErrorMessage = {
  t: "ack";
  rid: number;
  error: ErrorCode;
  path?: DocPath;
  current?: DocSnapshot | null;
  results?: never;
};

export type AckMessage = AckOkMessage | AckErrorMessage;

/** Documents changed by another client or an agent. Not sent to the socket whose write caused them. */
export type ChangesMessage = { t: "changes"; seq: number; docs: DocSnapshot[] };

/**
 * Reply to `sub`: every live document of the collection, or an error. A large collection comes as several
 * frames with the same `rid`, sent back to back with nothing in between; every frame but the last has
 * `more: true`, and the client loads the collection once the last one arrived.
 */
export type DocsMessage =
  | { t: "docs"; rid: number; collection: CollectionPath; seq: number; docs: DocSnapshot[]; more?: true; error?: never }
  | { t: "docs"; rid: number; collection: CollectionPath; error: ErrorCode };

/**
 * A new content token (reply to `ct_req`). `exp` is epoch ms. A content token opens only the rev it was signed for
 * (ARCHITECTURE 4.3), so `rev` travels with it; it is always the rev of the last `welcome` or `reload` on this
 * socket (a publish during the reply is announced first).
 */
export type CtMessage = { t: "ct"; ct: string; exp: number; rev: Revision };

/**
 * A new HTML version was published. The shell reloads the frame at the new `rev` with `ct`, a content token for
 * that rev (`ctExp` epoch ms): the old token cannot open it, and `ct_req` may still be throttled. Data stays.
 */
export type ReloadMessage = { t: "reload"; version: number; rev: Revision; ct: string; ctExp: number };

/**
 * Why the socket ends. A person's link and a follow hear `revoked` for every end (decision 119), and so does the
 * chat card of a person's link, whoever opened it; `expired` and `deleted` reach only owner tokens and the chat
 * cards of members by id.
 */
export type ByeReason = "revoked" | "expired" | "deleted";

/** The server is closing this socket for good. The client must not reconnect with the same token. */
export type ByeMessage = { t: "bye"; reason: ByeReason };

export type ServerMessage =
  WelcomeMessage | AckMessage | ChangesMessage | DocsMessage | CtMessage | ReloadMessage | ByeMessage;

// ---------------------------------------------------------------------------------------------------------
// Close codes (application range 4000-4999). A link, owner or follow token that the Worker rejects gets the
// Worker's own 101, `bye` and 4000 (decision 119); a view session or a token of no path shape never upgrades (HTTP
// 401; browsers report close code 1006). A token the DO rejects gets `bye` first. So none needs its own code.

export const WS_CLOSE = {
  /** Follows a `bye`. Do not reconnect. */
  bye: 4000,
  /** A message failed to parse or validate and had no `rid` to answer, came before `hello`, or was a second `hello`. */
  invalid: 4400,
  /** Over `SOCKET_RATE.write` in one window (below). Reconnect with backoff. */
  rateLimited: 4429,
  /**
   * A socket opened through another card (a follow, ARCHITECTURE 4.11) must have its access checked again: no
   * `bye` comes first. Reconnect with the normal backoff; the new open runs every check again.
   */
  recheck: 4001,
} as const;

export type WsCloseCode = (typeof WS_CLOSE)[keyof typeof WS_CLOSE];

/**
 * The close reason after `bye`. core routes/people/answers.ts refusedSocket answers a socket that A refused with the
 * same one (4.11 item 7).
 */
export const BYE_CLOSE_REASON = "bye";

// ---------------------------------------------------------------------------------------------------------
// Pacing (ARCHITECTURE 5.4): every client of the socket (the shell, and the chat viewer in 9.7) paces itself with
// AnswerPacer within the limits the Artifact DO enforces (pacing.ts SOCKET_RATE).

/**
 * Sends a kind of message within its `RateLimit` for any network delay. A message holds its share of the limit
 * from when it is sent until RATE_WINDOW_MS after its answer arrives.
 *
 * Why that suffices: let m be the last-sent message of those one DO window counts, and k any other. k was sent
 * before m. If k's answer had arrived RATE_WINDOW_MS or more before m was sent, then m arrived at least
 * RATE_WINDOW_MS after k did (the DO answers k only once k has arrived, and m arrives after it is sent), so the
 * two could not share a window. So every message of the window still held its share when m was sent, and the
 * window counts at most the limit. A new socket is counted afresh: `reset` when the socket goes.
 */
export class AnswerPacer {
  private readonly limit: RateLimit;
  /** Held messages by request id, in send order; `answeredAt` is null until the answer arrives. */
  private readonly held = new Map<number, { units: number; answeredAt: number | null }>();

  constructor(limit: RateLimit) {
    this.limit = limit;
  }

  /**
   * Milliseconds until a message of `units` may be sent at `now`: 0 now, Infinity until an answer arrives
   * (call again then). `now` is a monotonic clock.
   */
  wait(now: number, units = 0): number {
    let count = 0;
    let used = 0;
    let freeAt = Infinity;
    for (const [id, h] of this.held) {
      if (h.answeredAt !== null && now - h.answeredAt >= RATE_WINDOW_MS) {
        this.held.delete(id);
        continue;
      }
      count++;
      used += h.units;
      if (h.answeredAt !== null) freeAt = Math.min(freeAt, h.answeredAt + RATE_WINDOW_MS);
    }
    if (count + 1 <= this.limit.messages && used + units <= this.limit.units) return 0;
    return freeAt === Infinity ? freeAt : freeAt - now;
  }

  /** A message with request id `id` went out. */
  sent(id: number, units = 0): void {
    this.held.set(id, { units, answeredAt: null });
  }

  /** Its answer arrived (the first frame of it); later calls for the same id change nothing. */
  answered(id: number, now: number): void {
    const h = this.held.get(id);
    if (h !== undefined && h.answeredAt === null) h.answeredAt = now;
  }

  /** The socket went: the next one starts with nothing held. */
  reset(): void {
    this.held.clear();
  }
}

// ---------------------------------------------------------------------------------------------------------
// WebSocket client messages

/**
 * `ok: false` with `rid`: answer with `ack` (for `write`) or `docs` (for `sub`) carrying `error`.
 * `ok: false` without `rid`: close the socket with `WS_CLOSE.invalid`.
 */
export type ParsedClientMessage = { ok: true; msg: ClientMessage } | { ok: false; error: ErrorCode; rid?: number };

const HELLO_KEYS: ReadonlySet<string> = new Set(["t", "since"]);
const CT_REQ_KEYS: ReadonlySet<string> = new Set(["t"]);
const WRITE_KEYS: ReadonlySet<string> = new Set(["t", "rid", "ops", "wid"]);

/** A client write id (`write.wid`, proto ws.ts) as its two parts, or `null` when it is not one. */
export function parseWriteId(v: unknown): WriteMark | null {
  if (typeof v !== "string" || v.length > WRITE_ID_MAX) return null;
  const m = WRITE_ID_RE.exec(v);
  if (m === null) return null;
  const n = Number(m[2]);
  return Number.isSafeInteger(n) ? { client: m[1]!, n } : null;
}

export function isWriteId(v: unknown): v is string {
  return parseWriteId(v) !== null;
}
const SUB_KEYS: ReadonlySet<string> = new Set(["t", "rid", "collection"]);

/** Parses and validates one text frame from a client. Binary frames (non-strings) are invalid. */
export function parseClientMessage(raw: unknown): ParsedClientMessage {
  const invalid = { ok: false, error: "invalid" } as const;
  if (typeof raw !== "string") return invalid;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return invalid;
  }
  if (!isPlainObject(m)) return invalid;

  switch (m["t"]) {
    case "hello": {
      if (!hasOnlyKeys(m, HELLO_KEYS)) return invalid;
      const since = m["since"];
      if (since === undefined) return { ok: true, msg: { t: "hello" } };
      if (!isNonNegativeInt(since)) return invalid;
      return { ok: true, msg: { t: "hello", since } };
    }
    case "ct_req":
      return hasOnlyKeys(m, CT_REQ_KEYS) ? { ok: true, msg: { t: "ct_req" } } : invalid;
    case "write": {
      const rid = m["rid"];
      if (!isNonNegativeInt(rid)) return invalid;
      if (!hasOnlyKeys(m, WRITE_KEYS)) return { ok: false, error: "invalid", rid };
      const wid = m["wid"];
      if (wid !== undefined && !isWriteId(wid)) return { ok: false, error: "invalid", rid };
      const ops = m["ops"];
      const error = validateWriteOps(ops);
      if (error !== null) return { ok: false, error, rid };
      return {
        ok: true,
        msg:
          wid === undefined
            ? { t: "write", rid, ops: ops as WriteOp[] }
            : { t: "write", rid, ops: ops as WriteOp[], wid },
      };
    }
    case "sub": {
      const rid = m["rid"];
      if (!isNonNegativeInt(rid)) return invalid;
      const collection = m["collection"];
      if (!hasOnlyKeys(m, SUB_KEYS) || !isCollectionPath(collection)) return { ok: false, error: "invalid", rid };
      return { ok: true, msg: { t: "sub", rid, collection } };
    }
    default:
      return invalid;
  }
}

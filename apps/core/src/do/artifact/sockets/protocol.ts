// The card's sockets (ARCHITECTURE 5.4; proto ws.ts): the upgrade by the FORWARD rules (contracts/forward.ts), then
// hello first and one welcome, `sub`, `write` and `ct_req`, and every push (changes, reload, until, bye). A refusal's
// bye reason comes from U3's bye table (BYE_OF), and whether it is told from U1's quiet rule (domain/policy.ts
// disclose). Hibernatable: what a socket must keep lives in its attachment (state.ts), never in memory.

import { SNAPSHOT_MAX_BYTES, type CollectionPath, type WriteOp } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/json";
import type { ArtifactId, Revision } from "@kartka/proto/ids";
import {
  BYE_CLOSE_REASON,
  parseClientMessage,
  parseWriteId,
  WS_CLOSE,
  WS_SUBPROTOCOL,
  type ByeReason,
  type Level,
  type ServerMessage,
  type WelcomeMessage,
  type WriteMark,
} from "@kartka/proto/ws";
import { SUB_FRAME_MAX_BYTES, type ReadCursor, type Subject } from "../../../contracts/artifact-rpc.ts";
import type { AccessError } from "../../../contracts/fault.ts";
import { CLAIMS_HEADER, parseCountry, parseSocketClaims, UPGRADE_META_HEADER } from "../../../contracts/forward.ts";
import type { OpenVia } from "../../../contracts/opens.ts";
import { QUOTAS } from "../../../contracts/quotas.ts";
import { DENIED_TAG, grantFrom, grantParts, presented, socketTags } from "../../../domain/caller.ts";
import { followSocketTags } from "../../../domain/follow.ts";
import { levelAllows } from "../../../domain/levels.ts";
import { disclose, PERSON_ROUTE } from "../../../domain/policy.ts";
import { DAY_MS } from "../../../lib/time.ts";
import { mintContentToken, type Minted } from "../../../tokens/mac.ts";
import { access, byOf } from "../access.ts";
import type { Card } from "../card.ts";
import { logOpen } from "../opens.ts";
import { attachmentOf, directAttachment, followAttachment, socketCaller, type SocketAttachment } from "./state.ts";

/**
 * U3's bye table: the reason a refused socket of a member hears for each access error (a person's link or a follow
 * hears `revoked` for all of them: disclose). A card that does not exist is `deleted` whatever the error: a link row
 * that is gone with it means the card's data is gone.
 */
export const BYE_OF: { readonly [E in AccessError]: ByeReason } = {
  not_found: "revoked",
  revoked: "revoked",
  expired: "expired",
  trashed: "deleted",
};

function byeReasonOf(error: AccessError, exists: boolean): ByeReason {
  return exists ? BYE_OF[error] : "deleted";
}

/** The close reason of WS_CLOSE.recheck (4.11 item 8). */
const RECHECK_CLOSE_REASON = "recheck";

/** Per-socket counters for the current window (QUOTAS socket_*). In memory: a DO does not hibernate mid-burst. */
type Rate = { start: number; writes: number; ops: number; subs: number; ctAt: number };

// parseClientMessage does not say which message failed; a failure with a rid is a `write` or a `sub`.
function peekType(raw: string | ArrayBuffer): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    return isPlainObject(v) ? v["t"] : undefined;
  } catch {
    return undefined;
  }
}

function peekCollection(raw: string | ArrayBuffer): CollectionPath {
  if (typeof raw !== "string") return "";
  try {
    const v: unknown = JSON.parse(raw);
    const c = isPlainObject(v) ? v["collection"] : undefined;
    return typeof c === "string" && c.length <= 2048 ? c : "";
  } catch {
    return "";
  }
}

/** The card's accepted sockets: sending, closing, the pushes to all of them, and each one's rate window. */
export class Sockets {
  readonly #ctx: DurableObjectState;
  readonly #now: () => number;
  readonly #rate = new Map<string, Rate>();

  constructor(ctx: DurableObjectState, now: () => number) {
    this.#ctx = ctx;
    this.#now = now;
  }

  send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Already closing; the close handler cleans up.
    }
  }

  /** Closes for good. Clearing the attachment first keeps a closing socket out of later broadcasts. */
  close(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.serializeAttachment(null);
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /**
   * For good. A person's link socket or a follow socket hears one reason, `revoked`, whatever the cause (decision
   * 119): the trash, an expiry, a revoke. A chat card of a person's link is a link socket too. Member sockets (an
   * owner token, a member's chat card by id) hear the real one. A refused upgrade has no attachment, so its caller
   * passes the reason itself.
   */
  bye(ws: WebSocket, reason: ByeReason): void {
    const a = attachmentOf(ws);
    const quiet = a !== null && !disclose(socketCaller(a), PERSON_ROUTE);
    this.send(ws, { t: "bye", reason: quiet ? "revoked" : reason });
    this.close(ws, WS_CLOSE.bye, BYE_CLOSE_REASON);
  }

  byeAll(reason: ByeReason, tag?: string): void {
    for (const ws of this.#ctx.getWebSockets(tag)) if (attachmentOf(ws)) this.bye(ws, reason);
  }

  /** Closes the follow sockets with `tag` with WS_CLOSE.recheck and no `bye`: the shell opens them again. */
  recheck(tag: string): void {
    for (const ws of this.#ctx.getWebSockets(tag))
      if (attachmentOf(ws)) this.close(ws, WS_CLOSE.recheck, RECHECK_CLOSE_REASON);
  }

  broadcast(msg: ServerMessage, exceptSid?: string): void {
    const text = JSON.stringify(msg);
    const now = this.#now();
    for (const ws of this.#ctx.getWebSockets()) {
      const a = attachmentOf(ws);
      // A socket that has not said hello gets nothing (5.4); one mid-hello already counts, so it sees a reload.
      if (!a || a.sid === exceptSid || a.hello !== true) continue;
      // An idle socket of an expired link sends nothing, so expiry is also checked on every push.
      if (a.until !== null && a.until <= now) {
        this.bye(ws, "expired");
        continue;
      }
      // A follow socket past its recheck time (4.11 item 8): closed without `bye`, so the shell opens it again.
      if (a.recheckAt !== undefined && a.recheckAt <= now) {
        this.close(ws, WS_CLOSE.recheck, RECHECK_CLOSE_REASON);
        continue;
      }
      try {
        ws.send(text);
      } catch {
        // A dead socket must not fail the write that triggered the broadcast.
      }
    }
  }

  /**
   * One fixed window per socket for every counter (the socket_* rows of QUOTAS share it: RATE_WINDOW_MS), as proto
   * pacing.ts describes it to clients.
   */
  rateOf(sid: string, now: number): Rate {
    let r = this.#rate.get(sid);
    if (!r) {
      r = { start: now, writes: 0, ops: 0, subs: 0, ctAt: Number.NEGATIVE_INFINITY };
      this.#rate.set(sid, r);
    } else if (now - r.start >= QUOTAS.socket_writes.window) {
      r.start = now;
      r.writes = 0;
      r.ops = 0;
      r.subs = 0;
    }
    return r;
  }

  dropRate(sid: string): void {
    this.#rate.delete(sid);
  }
}

/** Only the WebSocket upgrade, built per contracts/forward.ts: the one `fetch` into the DO. */
export async function upgrade(card: Card, request: Request): Promise<Response> {
  if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Bad request", { status: 400 });
  }
  const claims = parseSocketClaims(request.headers.get(CLAIMS_HEADER));
  if (!claims) return new Response("Bad request", { status: 400 });
  const country = parseCountry(request.headers.get(UPGRADE_META_HEADER));

  const meta = card.meta.card();
  const a = access(card, claims, meta, PERSON_ROUTE);
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  if (!a.ok) {
    // Accept so the client learns that it ends (a refused upgrade only shows 1006), then close for good. A follow,
    // a person's link and a link's view session get one answer for every reason, also when this card does not
    // exist (4.11 item 7, decision 119); an owner token and a member's view session hear why.
    card.ctx.acceptWebSocket(server, [DENIED_TAG]);
    const c = presented(claims);
    card.sockets.bye(server, c !== null && disclose(c, PERSON_ROUTE) ? byeReasonOf(a.error, meta !== null) : "revoked");
  } else if (a.subject.kind === "follow") {
    // access() gives a follow subject only for follow claims; `until` is the root link's expiry from A.
    const until = claims.kind === "follow" ? claims.until : null;
    acceptFollow(card, server, a.subject, a.level, until, (meta as NonNullable<typeof meta>).id, country);
  } else {
    const s = a.subject;
    const parts = grantParts(s);
    const att = directAttachment(
      s,
      a.level,
      a.person,
      byOf(s),
      s.kind === "link" ? (card.rows.link(s.linkId)?.expiresAt ?? null) : null,
    );
    card.ctx.acceptWebSocket(server, socketTags(s));
    server.serializeAttachment(att);
    // Logged where access is granted, whatever the socket sends next: the opens log counts sockets (decision 21).
    // access() refuses a missing artifact, so meta is set here. A view session is a chat card (4.7): via `chat`
    // keeps an owner's look at a person's link in Claude apart from that person opening it.
    const via: OpenVia = claims.kind === "view" ? "chat" : "ws";
    logOpen(card.env, (meta as NonNullable<typeof meta>).id, via, parts.kind, parts.id, att.person, country);
  }
  return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": WS_SUBPROTOCOL } });
}

/**
 * A follow socket (4.11 item 8): its own attachment (the root's id, A, the kind of root, `until` from A's link,
 * `recheckAt`) and four tags: `f` (every follow), `f:<A>` and `f:<A>:<root>` (A's fan-out), and `m:<mid>` of this
 * card's member that carried the access, so this card's own removeMember cuts it. Never an `l:` tag: this card's
 * links are not its root. The open is logged with `from` = A.
 */
function acceptFollow(
  card: Card,
  server: WebSocket,
  s: Extract<Subject, { kind: "follow" }>,
  level: Level,
  until: number | null,
  id: ArtifactId,
  country: string | null,
): void {
  const att = followAttachment(s, level, until, card.now());
  card.ctx.acceptWebSocket(server, followSocketTags(s.from, grantFrom(s.root, s.rootId), s.mid));
  server.serializeAttachment(att);
  logOpen(card.env, id, "ws", s.root, s.rootId, s.person, country, s.from);
}

export async function message(card: Card, ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
  const sockets = card.sockets;
  const att = attachmentOf(ws);
  if (!att) {
    sockets.close(ws, WS_CLOSE.bye, BYE_CLOSE_REASON);
    return;
  }
  const now = card.now();
  if (att.until !== null && att.until <= now) {
    sockets.bye(ws, "expired");
    return;
  }
  if (att.recheckAt !== undefined && att.recheckAt <= now) {
    sockets.close(ws, WS_CLOSE.recheck, RECHECK_CLOSE_REASON);
    return;
  }
  const parsed = parseClientMessage(raw);
  // `hello` comes first (proto ws.ts): nothing is served before it.
  if (att.hello !== true && !(parsed.ok && parsed.msg.t === "hello")) {
    sockets.close(ws, WS_CLOSE.invalid, "invalid");
    return;
  }
  const isWrite = parsed.ok ? parsed.msg.t === "write" : parsed.rid !== undefined && peekType(raw) === "write";
  const rate = sockets.rateOf(att.sid, now);
  if (isWrite) {
    rate.writes++;
    rate.ops += parsed.ok && parsed.msg.t === "write" ? parsed.msg.ops.length : 0;
    if (rate.writes > QUOTAS.socket_writes.max || rate.ops > QUOTAS.socket_ops.max) {
      sockets.dropRate(att.sid);
      sockets.close(ws, WS_CLOSE.rateLimited, "rate limited");
      return;
    }
  }
  if (!parsed.ok) {
    if (parsed.rid === undefined) sockets.close(ws, WS_CLOSE.invalid, "invalid");
    else if (isWrite) sockets.send(ws, { t: "ack", rid: parsed.rid, error: parsed.error });
    else sockets.send(ws, { t: "docs", rid: parsed.rid, collection: peekCollection(raw), error: parsed.error });
    return;
  }
  const msg = parsed.msg;
  switch (msg.t) {
    case "hello":
      if (att.hello === true) {
        sockets.close(ws, WS_CLOSE.invalid, "invalid");
        return;
      }
      // Before the first await, so a second hello in flight sees it.
      att.hello = true;
      ws.serializeAttachment(att);
      await onHello(card, ws, att, msg.since);
      return;
    case "ct_req": {
      // The shell asks about once a day; extra requests are ignored rather than answered.
      if (now - rate.ctAt < QUOTAS.socket_ct.window) return;
      rate.ctAt = now;
      const first = card.meta.card();
      if (!first || first.trashedAt !== null) return sockets.bye(ws, "deleted");
      const minted = await mintContentToken(card.env.K_CONTENT, first.id, first.rev);
      const meta = card.meta.card();
      if (!meta || meta.trashedAt !== null) return sockets.bye(ws, "deleted");
      const ct = tokenFor(card, meta.rev, first.rev, minted);
      sockets.send(ws, { t: "ct", ct: ct.token, exp: ct.exp * 1000, rev: meta.rev });
      return;
    }
    case "sub": {
      if (++rate.subs > QUOTAS.socket_subs.max) {
        sockets.send(ws, { t: "docs", rid: msg.rid, collection: msg.collection, error: "rate_limited" });
        return;
      }
      // Frames of bounded size, all sent in this one synchronous turn so no `changes` lands in between.
      const store = card.db();
      let cursor: ReadCursor | undefined;
      for (;;) {
        const page = store.page(
          { collection: msg.collection },
          { maxBytes: SUB_FRAME_MAX_BYTES, whole: true, ...(cursor !== undefined ? { cursor } : {}) },
        );
        const more = page.next !== undefined;
        sockets.send(ws, {
          t: "docs",
          rid: msg.rid,
          collection: msg.collection,
          seq: page.seq,
          docs: page.docs,
          ...(more ? { more: true } : {}),
        });
        if (!more) return;
        cursor = page.next;
      }
    }
    case "write":
      // parseClientMessage accepted the wid, so it parses.
      onWrite(
        card,
        ws,
        att,
        msg.rid,
        msg.ops,
        msg.wid === undefined ? undefined : (parseWriteId(msg.wid) ?? undefined),
      );
      return;
  }
}

/** A socket closed or failed: its rate window goes, and the page rows only its attachment remembered are stored. */
export function closed(card: Card, ws: WebSocket): void {
  const att = attachmentOf(ws);
  if (!att) return;
  card.sockets.dropRate(att.sid);
  card.budget.socketClosed(ws, att, Math.floor(card.now() / DAY_MS));
}

/**
 * A content token for `rev`, the rev just read (4.3: a token opens only the rev it was signed for). `minted` was
 * made for `mintedRev` before an await; a publish that committed during it kept the token it minted for its new
 * rev, so a rev is never sent with another rev's token.
 */
function tokenFor(card: Card, rev: Revision, mintedRev: Revision, minted: Minted): Minted {
  if (rev === mintedRev) return minted;
  if (card.revToken !== null && card.revToken.rev === rev) return card.revToken.ct;
  // Only commitVersion moves the rev, and it sets revToken in the same synchronous run.
  throw new Error("rev changed without a commit");
}

async function onHello(card: Card, ws: WebSocket, att: SocketAttachment, since: number | undefined): Promise<void> {
  const first = card.meta.card();
  if (!first || first.trashedAt !== null) return card.sockets.bye(ws, "deleted");
  // Mint before reading: after this await, the reads and the send happen in one tick, so no `changes`
  // or `reload` can reach this socket ahead of an older welcome.
  const minted = await mintContentToken(card.env.K_CONTENT, first.id, first.rev);
  const meta = card.meta.card();
  if (!meta || meta.trashedAt !== null) return card.sockets.bye(ws, "deleted");
  const ct = tokenFor(card, meta.rev, first.rev, minted);
  const store = card.db();
  const base = {
    t: "welcome",
    level: att.level,
    person: att.person,
    version: meta.version,
    rev: meta.rev,
    ct: ct.token,
    ctExp: ct.exp * 1000,
  } as const;
  let welcome: WelcomeMessage | null = null;
  if (since !== undefined) {
    const ch = store.changesSince(since, SNAPSHOT_MAX_BYTES);
    if (!ch.reset) welcome = { ...base, seq: ch.seq, docs: ch.docs };
  }
  if (!welcome) {
    const snap = store.snapshot(SNAPSHOT_MAX_BYTES);
    welcome = { ...base, seq: snap.seq, docs: snap.docs };
    if (since !== undefined) welcome.reset = true;
    if (snap.omitted.length > 0) welcome.omitted = snap.omitted;
  }
  card.sockets.send(ws, welcome);
}

function onWrite(
  card: Card,
  ws: WebSocket,
  att: SocketAttachment,
  rid: number,
  ops: WriteOp[],
  mark: WriteMark | undefined,
): void {
  const sockets = card.sockets;
  if (!levelAllows(att.level, "data")) {
    sockets.send(ws, { t: "ack", rid, error: "forbidden" });
    return;
  }
  const budget = card.budget.load(Math.floor(card.now() / DAY_MS));
  if (budget.used + budget.files + ops.length > QUOTAS.page_rows.max) {
    sockets.send(ws, { t: "ack", rid, error: "rate_limited" });
    return;
  }
  const r = card.db().applyWrite(ops, att.by, mark === undefined ? {} : { writeId: mark });
  if (!r.ok) {
    sockets.send(ws, {
      t: "ack",
      rid,
      error: r.error,
      path: r.path,
      ...(r.error === "conflict" ? { current: r.current } : {}),
    });
    return;
  }
  if (r.replayed) {
    // Applied before its ack was lost; the newer state already reached this client in welcome or changes.
    sockets.send(ws, { t: "ack", rid, results: r.results, replayed: true });
    return;
  }
  sockets.send(ws, { t: "ack", rid, results: r.results });
  if (r.changed.length > 0) {
    card.budget.countRows(ws, att, budget, r.changed.length);
    sockets.broadcast({ t: "changes", seq: r.seq, docs: r.changed }, att.sid);
  }
}

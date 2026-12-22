// One Durable Object per artifact (ARCHITECTURE 3.1, 5.2, 5.4). Name = artifact id.
// Contract: ArtifactRPC in ../contracts.ts; behaviour in docs/MODULES.md section 2.
//
// Concurrency: a DO lets other events in at every `await`. Every check-then-write below runs synchronously
// (SQL is synchronous) with no await between the check and the write; awaits come before it (minting a content
// token, after which commitVersion checks again) or after it, for Space sync and R2.

import type { CollectionPath, DocPath, ErrorCode, LiveDoc, Query, WriteOp } from "@kartka/proto/data";
import { FILE_MAX_BYTES, ROWS_PER_DAY_MAX, SNAPSHOT_MAX_BYTES, UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX } from "@kartka/proto/data";
import {
  isCollectionPath,
  isDocPath,
  isPlainObject,
  parseClientMessage,
  parseWriteId,
  validateQuery,
  validateWriteOps,
} from "@kartka/proto/guards";
import {
  isArtifactId,
  isFileId,
  isLinkId,
  isMemberId,
  isRevision,
  newLinkId,
  newMemberId,
  revisionVersion,
  type ArtifactId,
  type FileId,
  type LinkId,
  type MemberId,
  type Revision,
} from "@kartka/proto/ids";
import {
  CT_REQ_INTERVAL_MS,
  RATE_WINDOW_MS,
  SOCKET_RATE,
  WS_CLOSE,
  WS_SUBPROTOCOL,
  levelAllows,
  type ByeReason,
  type Level,
  type ServerMessage,
  type WelcomeMessage,
  type WriteMark,
} from "@kartka/proto/ws";
import { DurableObject } from "cloudflare:workers";
import {
  ASSET_ENTRY,
  ASSET_MAX_BYTES,
  ASSET_PATH_MAX,
  ASSET_PATH_RE,
  CLAIMS_HEADER,
  MANIFEST_MAX_FILES,
  MEMBERS_MAX,
  PERSON_MAX,
  PURGE_RETRY_MS,
  READ_PAGE_MAX_BYTES,
  READ_PAGE_MIN_BYTES,
  SUB_FRAME_MAX_BYTES,
  TITLE_MAX,
  TRASH_TTL_MS,
  UPGRADE_META_HEADER,
  VERSION_MAX_BYTES,
  artifactPrefixes,
  assetContentType,
  parseMcpWriteId,
  readCursorError,
  spaceStub,
  type Access,
  type AccessError,
  type ArtifactMeta,
  type ArtifactRPC,
  type Caller,
  type CommitInput,
  type CreateInput,
  type DataJson,
  type DataJsonOptions,
  type Denied,
  type Err,
  type FileRow,
  type Invalid,
  type LinkLevel,
  type LinkRow,
  type Manifest,
  type MemberCaller,
  type MemberRole,
  type MemberRow,
  type Ok,
  type OpenVia,
  type ReadCursor,
  type SpaceEntry,
  type Store,
  type StorePage,
  type StoreWriteMark,
  type StoreWriteResult,
  type Subject,
  type UploadedCount,
} from "../contracts.ts";
import { mintContentToken, type LinkClaims, type Minted, type OwnerClaims, type SocketClaims } from "../tokens.ts";
import { ARTIFACT_META, ARTIFACT_MIGRATIONS, isGone, markGone, migrate, type ArtifactMetaKey } from "./schema.ts";
import { DocStore } from "./store.ts";

// =========================================================================================================
// Small helpers

export type StoreFactory = (
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  clock: () => number,
) => Store;

/** What every accepted socket carries across hibernation (ARCHITECTURE 5.4). */
export type SocketAttachment = {
  kind: "link" | "member";
  /** linkId or mid. */
  id: string;
  level: Level;
  person: string;
  /** Stored in `docs.by`: the link's person or the member's email. */
  by: string;
  /** The link's `expires_at` (epoch ms), checked on every message; null = never. */
  until: number | null;
  /** Random per socket: identity that survives hibernation, for "everyone but the sender". */
  sid: string;
  /** `hello` arrived: only then is the socket served and pushed to; a second one closes it (one welcome per socket). */
  hello?: boolean;
  /** Page-write rows of this socket not yet in the `page_rows` meta row, and their UTC day (survives hibernation). */
  pend?: number;
  pd?: number;
};

/** Per-socket counters for the current RATE_WINDOW_MS window. In memory: a DO does not hibernate mid-burst. */
type Rate = { start: number; writes: number; ops: number; subs: number; ctAt: number };

/**
 * What pages used of one UTC day's ceilings (ROWS_PER_DAY_MAX, UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX).
 * `used`: document rows of page writes, `flushed` of them in the `page_rows` meta row. `files` / `bytes`: today's
 * uploads, read from the `files` rows themselves, which recordFile writes anyway, so they never need a flush.
 */
type Budget = { day: number; used: number; flushed: number; files: number; bytes: number };

/** Today's agent uploads (`meta.agent_uploads`): files and bytes that came in commits, which have no `files` row. */
type AgentUploads = { d: number; n: number; b: number };

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Page-write rows between two writes of the `page_rows` meta row: the counter costs one row per this many, and an
 * eviction without close events forgets at most this many. Tied to the ceiling: 0.1% of it either way.
 */
export const BUDGET_FLUSH_ROWS = Math.ceil(ROWS_PER_DAY_MAX / 1000);

const BYE_CLOSE_REASON = "bye";
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const EMAIL_MAX = 254;
const FILE_NAME_MAX = 255;
const FILE_TYPE_MAX = 255;
const MANIFEST_KEYS = ["path", "sha256", "size", "type"];
/** R2 list and delete both take at most 1000 keys. */
const R2_BATCH = 1000;

function err<E extends string>(error: E): Err<E> {
  return { ok: false, error };
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= max && !CONTROL_RE.test(v);
}

/** Emails reach the DO lowercase and trimmed (MODULES 0); anything else is a caller bug. */
function isEmail(v: unknown): v is string {
  return typeof v === "string" && v.length <= EMAIL_MAX && v === v.trim().toLowerCase() && EMAIL_RE.test(v);
}

function localPart(email: string): string {
  return email.slice(0, email.indexOf("@"));
}

export function isManifest(v: unknown): v is Manifest {
  if (!Array.isArray(v) || v.length === 0 || v.length > MANIFEST_MAX_FILES) return false;
  let prev = "";
  let entry = 0;
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i];
    if (!isPlainObject(e)) return false;
    const keys = Object.keys(e).sort();
    if (keys.length !== MANIFEST_KEYS.length || keys.some((k, j) => k !== MANIFEST_KEYS[j])) return false;
    const { path, size, type, sha256 } = e;
    if (typeof path !== "string" || path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(path)) return false;
    // Sorted and unique by plain string order, the order every side sorts in.
    if (i > 0 && !(prev < path)) return false;
    prev = path;
    if (path === ASSET_ENTRY) entry++;
    if (!isNonNegativeInt(size) || size > ASSET_MAX_BYTES) return false;
    total += size;
    if (total > VERSION_MAX_BYTES) return false;
    if (type !== assetContentType(path)) return false;
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return false;
  }
  return entry === 1;
}

/** Strict parse of the forwarded claims header (FORWARD rules): exact keys, id guards, integer exp. */
/** `uploaded` of CreateInput or CommitInput: absent, or whole non-negative counts. */
function isUploadedCount(v: unknown): v is UploadedCount | undefined {
  if (v === undefined) return true;
  if (!isPlainObject(v)) return false;
  return isNonNegativeInt(v["files"]) && v["files"] <= MANIFEST_MAX_FILES && isNonNegativeInt(v["bytes"]) && v["bytes"] <= VERSION_MAX_BYTES;
}

export function parseSocketClaims(text: string | null): SocketClaims | null {
  if (text === null || text.length > 512) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(v)) return null;
  const keys = Object.keys(v).sort().join(",");
  const exp = v["exp"];
  const expOk = typeof exp === "number" && Number.isSafeInteger(exp) && exp > 0;
  switch (v["kind"]) {
    case "link":
      return keys === "kind,linkId" && isLinkId(v["linkId"]) ? { kind: "link", linkId: v["linkId"] } : null;
    case "owner":
      return keys === "exp,kind,mid" && isMemberId(v["mid"]) && expOk ? { kind: "owner", mid: v["mid"], exp } : null;
    case "view":
      // A chat viewer's session (4.7): the subject it was minted for, checked below like that link or member.
      if (!expOk) return null;
      if (v["subject"] === "link") {
        return keys === "exp,kind,linkId,subject" && isLinkId(v["linkId"])
          ? { kind: "view", subject: "link", linkId: v["linkId"], exp }
          : null;
      }
      if (v["subject"] === "member") {
        return keys === "exp,kind,mid,subject" && isMemberId(v["mid"]) ? { kind: "view", subject: "member", mid: v["mid"], exp } : null;
      }
      return null;
    default:
      return null;
  }
}

function parseCountry(text: string | null): string | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (!isPlainObject(v)) return null;
    const c = v["country"];
    return typeof c === "string" && /^[A-Z0-9]{2}$/.test(c) ? c : null;
  } catch {
    return null;
  }
}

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

function byeReasonOf(error: AccessError, exists: boolean): ByeReason {
  if (error === "expired") return "expired";
  if (error === "revoked") return "revoked";
  // A trashed or purged artifact; a link row that is gone also means the artifact data is gone.
  return error === "trashed" || !exists ? "deleted" : "revoked";
}

type MetaRow = { k: string; v: string };
type LinkSql = {
  id: string;
  person: string;
  level: string;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
};
type MemberSql = { email: string; mid: string; role: string; added_at: number };
type FileSql = { id: string; name: string; type: string; size: number; by: string; at: number };

function toLink(r: LinkSql): LinkRow {
  return {
    id: r.id as LinkId,
    person: r.person,
    level: r.level as LinkLevel,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
  };
}

function toMember(r: MemberSql): MemberRow {
  return { email: r.email, mid: r.mid as MemberId, role: r.role as MemberRole, addedAt: r.added_at };
}

function toFile(r: FileSql): FileRow {
  return { id: r.id as FileId, name: r.name, type: r.type, size: r.size, by: r.by, at: r.at };
}

/**
 * An MCP write mark under its caller's prefix ("Store" in contracts.ts): never equal to a tab's or another
 * caller's. Exact: agents send writes in any order, so only the same id is a retry.
 */
function agentMark(subject: Subject, mark: WriteMark): StoreWriteMark {
  const who = subject.kind === "member" ? `m${subject.mid}` : `l${subject.linkId}`;
  return { client: `@${who}:${mark.client}`, n: mark.n, exact: true };
}

// =========================================================================================================

export class ArtifactDO extends DurableObject<Env> implements ArtifactRPC {
  /** Test seams: every instance in the isolate reads these. Production keeps the defaults. */
  static clock: () => number = () => Date.now();
  static storeFactory: StoreFactory = (storage, clock) => new DocStore(storage, clock);

  // null until opened, and again after the alarm's deleteAll() wiped the tables.
  private store: Store | null = null;
  private readonly rate = new Map<string, Rate>();
  // Set while the alarm deletes; a restore in that window would revive a half-deleted artifact.
  private purging = false;
  // The trash alarm purged this DO: no tables but `meta`, and nothing may re-create them.
  private gone = false;
  // Today's page budget, loaded lazily (see loadBudget).
  private budget: Budget | null = null;
  // The content token commitVersion minted for the rev it made current (see tokenFor).
  private revToken: { rev: Revision; ct: Minted } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => {
      this.gone = isGone(ctx.storage);
      if (!this.gone) this.open();
    });
  }

  private now(): number {
    return ArtifactDO.clock();
  }

  private open(): Store {
    migrate(this.ctx.storage, ARTIFACT_MIGRATIONS);
    this.store = ArtifactDO.storeFactory(this.ctx.storage, () => ArtifactDO.clock());
    return this.store;
  }

  private db(): Store {
    if (this.gone) throw new Error("artifact purged");
    return this.store ?? this.open();
  }

  // A purged DO keeps only `meta` (readMeta then finds no artifact, so every caller stops at not_found).
  private get sql(): SqlStorage {
    if (!this.gone) this.db();
    return this.ctx.storage.sql;
  }

  // ---------------------------------------------------------------------------------------------------
  // Meta

  private readMeta(): ArtifactMeta | null {
    const rows = this.sql.exec<MetaRow>("SELECT k, v FROM meta").toArray();
    const m = new Map(rows.map((r) => [r.k, r.v]));
    const id = m.get(ARTIFACT_META.id);
    if (id === undefined) return null;
    const trashed = m.get(ARTIFACT_META.trashedAt);
    return {
      id: id as ArtifactId,
      title: m.get(ARTIFACT_META.title) ?? "",
      author: m.get(ARTIFACT_META.author) ?? "",
      version: Number(m.get(ARTIFACT_META.version)),
      rev: (m.get(ARTIFACT_META.rev) ?? "") as Revision,
      manifest: JSON.parse(m.get(ARTIFACT_META.manifest) ?? "[]") as Manifest,
      createdAt: Number(m.get(ARTIFACT_META.createdAt)),
      updatedAt: Number(m.get(ARTIFACT_META.updatedAt)),
      trashedAt: trashed === undefined ? null : Number(trashed),
    };
  }

  private setMeta(values: Partial<Record<(typeof ARTIFACT_META)[keyof typeof ARTIFACT_META], string>>): void {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) continue;
      this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
    }
  }

  private members(): MemberRow[] {
    return this.sql.exec<MemberSql>("SELECT email, mid, role, added_at FROM members ORDER BY added_at, email").toArray().map(toMember);
  }

  private memberByEmail(email: string): MemberRow | null {
    if (this.gone) return null;
    const r = this.sql.exec<MemberSql>("SELECT email, mid, role, added_at FROM members WHERE email = ?", email).toArray()[0];
    return r ? toMember(r) : null;
  }

  // Members are a handful of rows, so a scan beats a secondary index (one change = one row written).
  private memberByMid(mid: string): MemberRow | null {
    if (this.gone) return null;
    const r = this.sql.exec<MemberSql>("SELECT email, mid, role, added_at FROM members WHERE mid = ?", mid).toArray()[0];
    return r ? toMember(r) : null;
  }

  private link(id: string): LinkRow | null {
    const r = this.sql
      .exec<LinkSql>("SELECT id, person, level, expires_at, revoked_at, created_at FROM links WHERE id = ?", id)
      .toArray()[0];
    return r ? toLink(r) : null;
  }

  private spaceEntry(meta: ArtifactMeta, role: MemberRole): SpaceEntry {
    return { id: meta.id, title: meta.title, role, updatedAt: meta.updatedAt, trashedAt: meta.trashedAt };
  }

  /**
   * Upserts each member's Space row, awaited. Failures are logged, not thrown: the artifact change is already
   * committed, and a throw would make the caller undo it (mcp deletes the uploaded rev on any error). The
   * next publish, trash or restore rewrites the rows.
   */
  private async syncSpaces(meta: ArtifactMeta, members: MemberRow[]): Promise<void> {
    const results = await Promise.allSettled(
      members.map((m) => spaceStub(this.env.SPACE, m.email).upsert(this.spaceEntry(meta, m.role))),
    );
    for (const r of results) if (r.status === "rejected") console.error("space sync failed", meta.id, String(r.reason));
  }

  // ---------------------------------------------------------------------------------------------------
  // Access

  private memberSubject(m: MemberRow): Subject {
    return { kind: "member", mid: m.mid, email: m.email, role: m.role, person: localPart(m.email), level: "owner" };
  }

  private linkSubject(id: string, now: number): Subject | AccessError {
    const l = this.link(id);
    if (!l) return "not_found";
    if (l.revokedAt !== null) return "revoked";
    if (l.expiresAt !== null && l.expiresAt <= now) return "expired";
    return { kind: "link", linkId: l.id, person: l.person, level: l.level };
  }

  /**
   * Who `caller` is. `allowTrashed`: members still pass when the artifact is in the trash (getMeta, trash,
   * restore); everyone else gets `trashed`.
   */
  private access(caller: Caller, meta: ArtifactMeta | null, allowTrashed = false): Access {
    if (!meta) return err("not_found");
    if (!isPlainObject(caller)) return err("not_found");
    const now = this.now();
    let subject: Subject | AccessError;
    switch (caller.kind) {
      case "link":
        subject = this.linkSubject(caller.linkId, now);
        break;
      case "owner": {
        // A token's exp is unix seconds.
        if (!isNonNegativeInt(caller.exp) || caller.exp * 1000 <= now) return err("expired");
        const m = typeof caller.mid === "string" ? this.memberByMid(caller.mid) : null;
        subject = m ? this.memberSubject(m) : "revoked";
        break;
      }
      case "view": {
        // The session's own exp first; then exactly the link's or the member's rows, so revocation, removal, link
        // expiry and the trash end a chat card like a tab (4.7). RPC input is unparsed, so every field is checked.
        if (!isNonNegativeInt(caller.exp) || caller.exp * 1000 <= now) return err("expired");
        if (caller.subject === "link") {
          subject = typeof caller.linkId === "string" ? this.linkSubject(caller.linkId, now) : "not_found";
        } else if (caller.subject === "member") {
          const m = typeof caller.mid === "string" ? this.memberByMid(caller.mid) : null;
          subject = m ? this.memberSubject(m) : "revoked";
        } else {
          return err("not_found");
        }
        break;
      }
      case "member": {
        // A non-member learns nothing, not even that the artifact exists.
        const m = typeof caller.email === "string" ? this.memberByEmail(caller.email.trim().toLowerCase()) : null;
        subject = m ? this.memberSubject(m) : "not_found";
        break;
      }
      default:
        return err("not_found");
    }
    if (typeof subject === "string") return err(subject);
    if (meta.trashedAt !== null && !(allowTrashed && subject.kind === "member")) return err("trashed");
    return { ok: true, level: subject.level, person: subject.person, subject };
  }

  /** The caller's access if it reaches `need`, else the error to return. */
  private require(caller: Caller, need: Level, meta: ArtifactMeta | null = this.readMeta()): (Access & { ok: true }) | Denied {
    const a = this.access(caller, meta);
    if (!a.ok) return a;
    return levelAllows(a.level, need) ? a : err("forbidden");
  }

  /** `docs.by` and `files.by`: the link's person, or the member's email. */
  private byOf(subject: Subject): string {
    return subject.kind === "link" ? subject.person : subject.email;
  }

  // ---------------------------------------------------------------------------------------------------
  // Sockets

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Already closing; the close handler cleans up.
    }
  }

  private attachment(ws: WebSocket): SocketAttachment | null {
    try {
      return ws.deserializeAttachment() as SocketAttachment | null;
    } catch {
      return null;
    }
  }

  /** Closes for good. Clearing the attachment first keeps a closing socket out of later broadcasts. */
  private close(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.serializeAttachment(null);
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  private bye(ws: WebSocket, reason: ByeReason): void {
    this.send(ws, { t: "bye", reason });
    this.close(ws, WS_CLOSE.bye, BYE_CLOSE_REASON);
  }

  private byeAll(reason: ByeReason, tag?: string): void {
    for (const ws of this.ctx.getWebSockets(tag)) if (this.attachment(ws)) this.bye(ws, reason);
  }

  private broadcast(msg: ServerMessage, exceptSid?: string): void {
    const text = JSON.stringify(msg);
    const now = this.now();
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      // A socket that has not said hello gets nothing (5.4); one mid-hello already counts, so it sees a reload.
      if (!a || a.sid === exceptSid || a.hello !== true) continue;
      // An idle socket of an expired link sends nothing, so expiry is also checked on every push.
      if (a.until !== null && a.until <= now) {
        this.bye(ws, "expired");
        continue;
      }
      try {
        ws.send(text);
      } catch {
        // A dead socket must not fail the write that triggered the broadcast.
      }
    }
  }

  private logOpen(
    id: ArtifactId,
    via: OpenVia,
    subject: "link" | "member",
    subjectId: string,
    person: string,
    country: string | null,
  ): void {
    // OPENS_LAYOUT: index artifactId; blobs via, subject, id, person, country. Never tokens, emails or URLs.
    try {
      this.env.OPENS.writeDataPoint({ indexes: [id], blobs: [via, subject, subjectId, person, country ?? ""], doubles: [1] });
    } catch {
      // The opens log is best effort.
    }
  }

  /** Only the WebSocket upgrade, built per FORWARD in contracts.ts. */
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Bad request", { status: 400 });
    }
    const claims = parseSocketClaims(request.headers.get(CLAIMS_HEADER));
    if (!claims) return new Response("Bad request", { status: 400 });
    const country = parseCountry(request.headers.get(UPGRADE_META_HEADER));

    const meta = this.readMeta();
    const access = this.access(claims, meta);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    if (!access.ok) {
      // Accept so the client learns why (a refused upgrade only shows 1006), then close for good.
      this.ctx.acceptWebSocket(server, ["denied"]);
      this.bye(server, byeReasonOf(access.error, meta !== null));
    } else {
      const s = access.subject;
      const att: SocketAttachment = {
        kind: s.kind,
        id: s.kind === "link" ? s.linkId : s.mid,
        level: access.level,
        person: access.person,
        by: this.byOf(s),
        until: s.kind === "link" ? (this.link(s.linkId)?.expiresAt ?? null) : null,
        sid: crypto.randomUUID(),
      };
      this.ctx.acceptWebSocket(server, [s.kind === "link" ? `l:${s.linkId}` : `m:${s.mid}`]);
      server.serializeAttachment(att);
      // Logged where access is granted, whatever the socket sends next: the opens log counts sockets (decision 21).
      // access() refuses a missing artifact, so meta is set here. A view session is a chat card (4.7): via `chat`
      // keeps an owner's look at a person's link in Claude apart from that person opening it.
      const via: OpenVia = claims.kind === "view" ? "chat" : "ws";
      this.logOpen((meta as ArtifactMeta).id, via, att.kind, att.id, att.person, country);
    }
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": WS_SUBPROTOCOL } });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = this.attachment(ws);
    if (!att) {
      this.close(ws, WS_CLOSE.bye, BYE_CLOSE_REASON);
      return;
    }
    const now = this.now();
    if (att.until !== null && att.until <= now) {
      this.bye(ws, "expired");
      return;
    }
    const parsed = parseClientMessage(raw);
    // `hello` comes first (proto ws.ts): nothing is served before it.
    if (att.hello !== true && !(parsed.ok && parsed.msg.t === "hello")) {
      this.close(ws, WS_CLOSE.invalid, "invalid");
      return;
    }
    const isWrite = parsed.ok ? parsed.msg.t === "write" : parsed.rid !== undefined && peekType(raw) === "write";
    const rate = this.rateOf(att.sid, now);
    if (isWrite) {
      rate.writes++;
      rate.ops += parsed.ok && parsed.msg.t === "write" ? parsed.msg.ops.length : 0;
      if (rate.writes > SOCKET_RATE.write.messages || rate.ops > SOCKET_RATE.write.units) {
        this.rate.delete(att.sid);
        this.close(ws, WS_CLOSE.rateLimited, "rate limited");
        return;
      }
    }
    if (!parsed.ok) {
      if (parsed.rid === undefined) this.close(ws, WS_CLOSE.invalid, "invalid");
      else if (isWrite) this.send(ws, { t: "ack", rid: parsed.rid, error: parsed.error });
      else this.send(ws, { t: "docs", rid: parsed.rid, collection: peekCollection(raw), error: parsed.error });
      return;
    }
    const msg = parsed.msg;
    switch (msg.t) {
      case "hello":
        if (att.hello === true) {
          this.close(ws, WS_CLOSE.invalid, "invalid");
          return;
        }
        // Before the first await, so a second hello in flight sees it.
        att.hello = true;
        ws.serializeAttachment(att);
        await this.onHello(ws, att, msg.since);
        return;
      case "ct_req": {
        // The shell asks about once a day; extra requests are ignored rather than answered.
        if (now - rate.ctAt < CT_REQ_INTERVAL_MS) return;
        rate.ctAt = now;
        const first = this.readMeta();
        if (!first || first.trashedAt !== null) return this.bye(ws, "deleted");
        const minted = await mintContentToken(this.env.K_CONTENT, first.id, first.rev);
        const meta = this.readMeta();
        if (!meta || meta.trashedAt !== null) return this.bye(ws, "deleted");
        const ct = this.tokenFor(meta.rev, first.rev, minted);
        this.send(ws, { t: "ct", ct: ct.token, exp: ct.exp * 1000, rev: meta.rev });
        return;
      }
      case "sub": {
        if (++rate.subs > SOCKET_RATE.sub.messages) {
          this.send(ws, { t: "docs", rid: msg.rid, collection: msg.collection, error: "rate_limited" });
          return;
        }
        // Frames of bounded size, all sent in this one synchronous turn so no `changes` lands in between.
        const store = this.db();
        let cursor: ReadCursor | undefined;
        for (;;) {
          const page = store.page({ collection: msg.collection }, { maxBytes: SUB_FRAME_MAX_BYTES, whole: true, ...(cursor !== undefined ? { cursor } : {}) });
          const more = page.next !== undefined;
          this.send(ws, { t: "docs", rid: msg.rid, collection: msg.collection, seq: page.seq, docs: page.docs, ...(more ? { more: true } : {}) });
          if (!more) return;
          cursor = page.next;
        }
      }
      case "write":
        // parseClientMessage accepted the wid, so it parses.
        this.onWrite(ws, att, msg.rid, msg.ops, msg.wid === undefined ? undefined : (parseWriteId(msg.wid) ?? undefined));
        return;
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.socketGone(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.socketGone(ws);
  }

  private socketGone(ws: WebSocket): void {
    const att = this.attachment(ws);
    if (!att) return;
    this.rate.delete(att.sid);
    // Rows only this socket's attachment remembered would be lost with it: persist them now.
    const day = Math.floor(this.now() / DAY_MS);
    if ((att.pend ?? 0) > 0 && att.pd === day && !this.gone) {
      const wasLoaded = this.budget !== null && this.budget.day === day;
      const b = this.loadBudget(day, ws);
      if (!wasLoaded) b.used += att.pend ?? 0;
      att.pend = 0;
      try {
        ws.serializeAttachment(att);
      } catch {
        // Already closed; nothing reads it again.
      }
      this.flushBudget(b);
    }
  }

  /** Fixed RATE_WINDOW_MS window per socket for every counter, as proto ws.ts describes it to clients. */
  private rateOf(sid: string, now: number): Rate {
    let r = this.rate.get(sid);
    if (!r) {
      r = { start: now, writes: 0, ops: 0, subs: 0, ctAt: Number.NEGATIVE_INFINITY };
      this.rate.set(sid, r);
    } else if (now - r.start >= RATE_WINDOW_MS) {
      r.start = now;
      r.writes = 0;
      r.ops = 0;
      r.subs = 0;
    }
    return r;
  }

  // ---------------------------------------------------------------------------------------------------
  // Page budget (ROWS_PER_DAY_MAX, UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX). Persisting a counter on every
  // write would double the rows a change costs, so the document-row count lives in memory, in a meta row written
  // every BUDGET_FLUSH_ROWS rows, and in each socket's attachment (`pend`) for the rows since then: hibernation keeps
  // attachments, and a closing socket persists its share. Only an eviction without close events can lose up to a
  // flush interval. Uploads come over RPC, with no socket to carry a share, but each one is a `files` row with its
  // size and time: today's file count and bytes are read back from those rows when the budget loads.

  private loadBudget(day: number, exclude?: WebSocket): Budget {
    if (this.budget !== null && this.budget.day === day) return this.budget;
    let stored = 0;
    const row = this.sql.exec<MetaRow>("SELECT k, v FROM meta WHERE k = ?", ARTIFACT_META.pageRows).toArray()[0];
    if (row !== undefined) {
      try {
        const v: unknown = JSON.parse(row.v);
        if (isPlainObject(v) && v["d"] === day && isNonNegativeInt(v["n"])) stored = v["n"];
      } catch {
        // A bad row counts as zero; the next flush rewrites it.
      }
    }
    let pend = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const a = this.attachment(ws);
      if (a && a.pd === day) pend += a.pend ?? 0;
    }
    // `files` has no index on `at`: a scan, once per load, reading rows and writing none.
    const up = this.sql
      .exec<{ n: number; b: number }>("SELECT count(*) AS n, coalesce(sum(size), 0) AS b FROM files WHERE at >= ?1 AND at < ?2", day * DAY_MS, (day + 1) * DAY_MS)
      .one();
    const agent = this.agentUploads(day);
    this.budget = { day, used: stored + pend, flushed: stored, files: up.n + agent.n, bytes: up.b + agent.b };
    return this.budget;
  }

  /** `meta.agent_uploads` for `day`; another day's row counts as zero. */
  private agentUploads(day: number): AgentUploads {
    const row = this.sql.exec<MetaRow>("SELECT k, v FROM meta WHERE k = ?", ARTIFACT_META.agentUploads).toArray()[0];
    if (row !== undefined) {
      try {
        const v: unknown = JSON.parse(row.v);
        if (isPlainObject(v) && v["d"] === day && isNonNegativeInt(v["n"]) && isNonNegativeInt(v["b"])) return { d: day, n: v["n"], b: v["b"] };
      } catch {
        // A bad row counts as zero; the next commit with uploads rewrites it.
      }
    }
    return { d: day, n: 0, b: 0 };
  }

  /**
   * The day's upload ceiling for agent-uploaded files of a commit (10.2 item 8), together with people's uploads.
   * Synchronous: the caller checks and then writes in the same run. Returns the meta value to write (none when
   * nothing is counted) and the in-memory update to apply after the write; `rate_limited` past the ceiling.
   */
  private countUploaded(
    uploaded: UploadedCount | undefined,
    now: number,
  ): { set: Partial<Record<ArtifactMetaKey, string>>; apply: () => void } | Err<"rate_limited"> {
    if (uploaded === undefined || (uploaded.files === 0 && uploaded.bytes === 0)) return { set: {}, apply: () => {} };
    const day = Math.floor(now / DAY_MS);
    const b = this.loadBudget(day);
    if (b.files + uploaded.files > UPLOAD_FILES_PER_DAY_MAX || b.bytes + uploaded.bytes > UPLOAD_BYTES_PER_DAY_MAX) return err("rate_limited");
    // Only the agent part goes into the row: loadBudget adds people's `files` rows to it.
    const agent = this.agentUploads(day);
    const next: AgentUploads = { d: day, n: agent.n + uploaded.files, b: agent.b + uploaded.bytes };
    return {
      set: { [ARTIFACT_META.agentUploads]: JSON.stringify(next) },
      apply: () => {
        b.files += uploaded.files;
        b.bytes += uploaded.bytes;
      },
    };
  }

  private flushBudget(b: Budget): void {
    this.setMeta({ [ARTIFACT_META.pageRows]: JSON.stringify({ d: b.day, n: b.used }) });
    b.flushed = b.used;
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (!a || (a.pend ?? 0) === 0) continue;
      a.pend = 0;
      ws.serializeAttachment(a);
    }
  }

  private countRows(ws: WebSocket, att: SocketAttachment, b: Budget, rows: number): void {
    b.used += rows;
    att.pend = (att.pd === b.day ? (att.pend ?? 0) : 0) + rows;
    att.pd = b.day;
    ws.serializeAttachment(att);
    if (b.used - b.flushed >= BUDGET_FLUSH_ROWS) this.flushBudget(b);
  }

  /**
   * A content token for `rev`, the rev just read (4.3: a token opens only the rev it was signed for). `minted` was
   * made for `mintedRev` before an await; a publish that committed during it kept the token it minted for its new
   * rev, so a rev is never sent with another rev's token.
   */
  private tokenFor(rev: Revision, mintedRev: Revision, minted: Minted): Minted {
    if (rev === mintedRev) return minted;
    if (this.revToken !== null && this.revToken.rev === rev) return this.revToken.ct;
    // Only commitVersion moves the rev, and it sets revToken in the same synchronous run.
    throw new Error("rev changed without a commit");
  }

  private async onHello(ws: WebSocket, att: SocketAttachment, since: number | undefined): Promise<void> {
    const first = this.readMeta();
    if (!first || first.trashedAt !== null) return this.bye(ws, "deleted");
    // Mint before reading: after this await, the reads and the send happen in one tick, so no `changes`
    // or `reload` can reach this socket ahead of an older welcome.
    const minted = await mintContentToken(this.env.K_CONTENT, first.id, first.rev);
    const meta = this.readMeta();
    if (!meta || meta.trashedAt !== null) return this.bye(ws, "deleted");
    const ct = this.tokenFor(meta.rev, first.rev, minted);
    const store = this.db();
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
      const snap = store.snapshot(att.level, SNAPSHOT_MAX_BYTES);
      welcome = { ...base, seq: snap.seq, docs: snap.docs };
      if (since !== undefined) welcome.reset = true;
      if (snap.omitted.length > 0) welcome.omitted = snap.omitted;
    }
    this.send(ws, welcome);
  }

  private onWrite(ws: WebSocket, att: SocketAttachment, rid: number, ops: WriteOp[], mark: WriteMark | undefined): void {
    if (!levelAllows(att.level, "data")) {
      this.send(ws, { t: "ack", rid, error: "forbidden" });
      return;
    }
    const budget = this.loadBudget(Math.floor(this.now() / DAY_MS));
    if (budget.used + budget.files + ops.length > ROWS_PER_DAY_MAX) {
      this.send(ws, { t: "ack", rid, error: "rate_limited" });
      return;
    }
    const r = this.db().applyWrite(ops, att.by, mark === undefined ? {} : { writeId: mark });
    if (!r.ok) {
      this.send(ws, {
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
      this.send(ws, { t: "ack", rid, results: r.results, replayed: true });
      return;
    }
    this.send(ws, { t: "ack", rid, results: r.results });
    if (r.changed.length > 0) {
      this.countRows(ws, att, budget, r.changed.length);
      this.broadcast({ t: "changes", seq: r.seq, docs: r.changed }, att.sid);
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // Lifecycle

  async create(
    input: CreateInput,
  ): Promise<Ok<{ meta: ArtifactMeta; member: MemberRow }> | Err<"exists"> | Invalid | Err<"rate_limited">> {
    if (!isPlainObject(input)) return err("invalid");
    const { id, title, author, rev, manifest, uploaded } = input;
    if (!isArtifactId(id) || !isText(title, TITLE_MAX) || !isEmail(author)) return err("invalid");
    if (!isRevision(rev) || revisionVersion(rev) !== 1 || !isManifest(manifest)) return err("invalid");
    if (!isUploadedCount(uploaded)) return err("invalid");
    // The DO name is the artifact id; a mismatch would file the artifact under the wrong R2 prefixes.
    const name = this.ctx.id.name;
    if (name !== undefined && name !== id) return err("invalid");
    if (this.gone || this.readMeta()) return err("exists");

    const now = this.now();
    const count = this.countUploaded(uploaded, now);
    if ("ok" in count) return count;
    const member: MemberRow = { email: author, mid: newMemberId(), role: "author", addedAt: now };
    this.ctx.storage.transactionSync(() => {
      this.setMeta({
        ...count.set,
        [ARTIFACT_META.id]: id,
        [ARTIFACT_META.title]: title,
        [ARTIFACT_META.author]: author,
        [ARTIFACT_META.version]: "1",
        [ARTIFACT_META.rev]: rev,
        [ARTIFACT_META.manifest]: JSON.stringify(manifest),
        [ARTIFACT_META.createdAt]: String(now),
        [ARTIFACT_META.updatedAt]: String(now),
      });
      this.sql.exec(
        "INSERT INTO members (email, mid, role, added_at) VALUES (?, ?, ?, ?)",
        member.email,
        member.mid,
        member.role,
        member.addedAt,
      );
    });
    count.apply();
    const meta = this.readMeta() as ArtifactMeta;
    await this.syncSpaces(meta, [member]);
    return { ok: true, meta, member };
  }

  async commitVersion(
    caller: Caller,
    input: CommitInput,
  ): Promise<
    | Ok<{ meta: ArtifactMeta; previousRev: Revision }>
    | { ok: false; error: "conflict"; version: number; rev: Revision }
    | Denied
    | Invalid
    | Err<"rate_limited">
  > {
    // `reload` carries a token for the new rev, and minting awaits: check, mint, then check again and commit, hand
    // the token over and broadcast in one synchronous run, so reloads leave in commit order.
    const pre = this.checkCommit(caller, input);
    if (!pre.ok) return pre;
    const ct = await mintContentToken(this.env.K_CONTENT, pre.before.id, pre.rev);
    const c = this.checkCommit(caller, input);
    if (!c.ok) return c;
    const { before, baseVersion, rev, manifest, title } = c;

    const now = this.now();
    // After the await, in the same synchronous run as the write, so two commits never both fit the last room.
    const count = this.countUploaded(input.uploaded, now);
    if ("ok" in count) return count;
    this.ctx.storage.transactionSync(() => {
      this.setMeta({
        ...count.set,
        [ARTIFACT_META.version]: String(baseVersion + 1),
        [ARTIFACT_META.rev]: rev,
        [ARTIFACT_META.manifest]: JSON.stringify(manifest),
        [ARTIFACT_META.updatedAt]: String(now),
        ...(title !== undefined && title !== before.title ? { [ARTIFACT_META.title]: title } : {}),
      });
    });
    count.apply();
    const meta = this.readMeta() as ArtifactMeta;
    this.revToken = { rev, ct };
    this.broadcast({ t: "reload", version: meta.version, rev: meta.rev, ct: ct.token, ctExp: ct.exp * 1000 });
    await this.syncSpaces(meta, this.members());
    return { ok: true, meta, previousRev: before.rev };
  }

  /** commitVersion's checks, run before and after its one await. */
  private checkCommit(
    caller: Caller,
    input: CommitInput,
  ):
    | Ok<{ before: ArtifactMeta; baseVersion: number; rev: Revision; manifest: Manifest; title: string | undefined }>
    | { ok: false; error: "conflict"; version: number; rev: Revision }
    | Denied
    | Invalid {
    const before = this.readMeta();
    const a = this.require(caller, "owner", before);
    if (!a.ok) return a;
    if (!before) return err("not_found");
    if (!isPlainObject(input)) return err("invalid");
    const { baseVersion, rev, manifest, title } = input;
    if (!isNonNegativeInt(baseVersion) || baseVersion < 1) return err("invalid");
    if (!isRevision(rev) || revisionVersion(rev) !== baseVersion + 1 || !isManifest(manifest)) return err("invalid");
    if (title !== undefined && !isText(title, TITLE_MAX)) return err("invalid");
    if (!isUploadedCount(input.uploaded)) return err("invalid");
    if (baseVersion !== before.version) return { ok: false, error: "conflict", version: before.version, rev: before.rev };
    return { ok: true, before, baseVersion, rev, manifest, title };
  }

  async getMeta(caller: Caller): Promise<Ok<{ meta: ArtifactMeta; access: Access & { ok: true } }> | Denied> {
    const meta = this.readMeta();
    const a = this.access(caller, meta, true);
    if (!a.ok || !meta) return a.ok ? err("not_found") : a;
    return { ok: true, meta, access: a };
  }

  async resolveAccess(caller: Caller): Promise<Access> {
    return this.access(caller, this.readMeta());
  }

  /** Author only, and only through Access (a MemberCaller) or an owner token of the author. */
  private author(caller: Caller, meta: ArtifactMeta | null): (Access & { ok: true }) | Denied {
    const a = this.access(caller, meta, true);
    if (!a.ok) return a;
    return a.subject.kind === "member" && a.subject.role === "author" ? a : err("forbidden");
  }

  async trash(caller: MemberCaller): Promise<Ok<{ trashedAt: number }> | Denied> {
    const before = this.readMeta();
    const a = this.author(caller, before);
    if (!a.ok) return a;
    if (!before) return err("not_found");
    // Idempotent: keep the first trashedAt (the alarm is set for it); the Space calls run again so a retry
    // repairs rows a failed first attempt missed.
    const at = before.trashedAt ?? this.now();
    if (before.trashedAt === null) {
      this.setMeta({ [ARTIFACT_META.trashedAt]: String(at) });
      this.byeAll("deleted");
      await this.ctx.storage.setAlarm(at + TRASH_TTL_MS);
    }
    const members = this.members();
    await Promise.all(members.map((m) => spaceStub(this.env.SPACE, m.email).markTrashed(before.id, at)));
    return { ok: true, trashedAt: at };
  }

  async restore(caller: MemberCaller): Promise<Ok | Denied> {
    const before = this.readMeta();
    const a = this.author(caller, before);
    if (!a.ok) return a;
    if (!before) return err("not_found");
    if (before.trashedAt !== null) {
      // Once due, the alarm may have deleted R2 objects already (and failed before finishing): it must finish.
      const started = this.sql.exec("SELECT 1 FROM meta WHERE k = ?", ARTIFACT_META.purging).toArray().length > 0;
      if (this.purging || started || this.now() >= before.trashedAt + TRASH_TTL_MS) return err("trashed");
      this.sql.exec("DELETE FROM meta WHERE k = ?", ARTIFACT_META.trashedAt);
      await this.ctx.storage.deleteAlarm();
    }
    // Also on the idempotent path, so a retry repairs Space rows.
    const members = this.members();
    await Promise.all(members.map((m) => spaceStub(this.env.SPACE, m.email).restore(before.id)));
    return { ok: true };
  }

  /**
   * The trash timer (decision 14): the only alarm this DO ever sets. Safe to run twice. A purge that fails is
   * not thrown back to the runtime, whose retries give out after a few tries: the alarm it re-armed before the
   * first delete runs it again, until it finishes.
   */
  override async alarm(): Promise<void> {
    const meta = this.readMeta();
    if (!meta || meta.trashedAt === null || this.purging) return;
    const due = meta.trashedAt + TRASH_TTL_MS;
    if (this.now() < due) {
      // Fired early (clock skew): keep the single timer armed.
      await this.ctx.storage.setAlarm(due);
      return;
    }
    // Members first: after deleteAll() nobody knows whose Space to clean.
    const members = this.members();
    this.purging = true;
    try {
      // Written once per purge: the R2 deletes below cannot be undone, so neither can the trash.
      const since = String(this.now());
      this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO NOTHING", ARTIFACT_META.purging, since);
      // Armed before the first delete, so a run that throws or is cut off (wall-time limit) comes back on its
      // own. deleteAll() also deletes it. A failure up to here deleted nothing and is left to the runtime.
      await this.ctx.storage.setAlarm(this.now() + PURGE_RETRY_MS);
      try {
        for (const prefix of artifactPrefixes(meta.id)) await this.deletePrefix(prefix);
        await Promise.all(members.map((m) => spaceStub(this.env.SPACE, m.email).remove(meta.id)));
        await this.ctx.storage.deleteAll();
        // A marker instead of an empty database, so later wake-ups by old links never re-run the migration.
        markGone(this.ctx.storage, this.now());
        this.gone = true;
        this.store = null;
        this.budget = null;
        this.revToken = null;
      } catch (e) {
        console.error("purge failed; the armed alarm retries it", meta.id, String(e));
      }
    } finally {
      this.purging = false;
    }
  }

  private async deletePrefix(prefix: string): Promise<void> {
    // Always list from the start: deleted keys drop out, so a cursor would skip nothing but adds state.
    for (;;) {
      const page = await this.env.BUCKET.list({ prefix, limit: R2_BATCH });
      const keys = page.objects.map((o) => o.key);
      if (keys.length > 0) await this.env.BUCKET.delete(keys);
      if (!page.truncated || keys.length === 0) return;
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // Links

  async createLink(
    caller: Caller,
    input: { person: string; level: LinkLevel; expiresAt: number | null },
  ): Promise<Ok<{ link: LinkRow }> | Denied | Invalid> {
    const a = this.require(caller, "owner");
    if (!a.ok) return a;
    if (!isPlainObject(input)) return err("invalid");
    const { person, level, expiresAt } = input;
    const now = this.now();
    if (!isText(person, PERSON_MAX) || (level !== "view" && level !== "data")) return err("invalid");
    if (expiresAt !== null && !(isNonNegativeInt(expiresAt) && expiresAt > now)) return err("invalid");
    const link: LinkRow = { id: newLinkId(), person: person.trim(), level, expiresAt, revokedAt: null, createdAt: now };
    this.sql.exec(
      "INSERT INTO links (id, person, level, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
      link.id,
      link.person,
      link.level,
      link.expiresAt,
      link.createdAt,
    );
    return { ok: true, link };
  }

  async listLinks(caller: Caller): Promise<Ok<{ links: LinkRow[]; members: MemberRow[] }> | Denied> {
    const a = this.require(caller, "owner");
    if (!a.ok) return a;
    const links = this.sql
      .exec<LinkSql>("SELECT id, person, level, expires_at, revoked_at, created_at FROM links ORDER BY created_at, id")
      .toArray()
      .map(toLink);
    return { ok: true, links, members: this.members() };
  }

  async revokeLink(caller: Caller, linkId: LinkId): Promise<Ok<{ link: LinkRow }> | Denied> {
    const a = this.require(caller, "owner");
    if (!a.ok) return a;
    const before = isLinkId(linkId) ? this.link(linkId) : null;
    if (!before) return err("not_found");
    if (before.revokedAt === null) {
      this.sql.exec("UPDATE links SET revoked_at = ? WHERE id = ?", this.now(), linkId);
    }
    this.byeAll("revoked", `l:${linkId}`);
    return { ok: true, link: this.link(linkId) as LinkRow };
  }

  // ---------------------------------------------------------------------------------------------------
  // Members (4.6): the author adds and removes editors by email; an editor may leave.

  async getMemberByEmail(email: string): Promise<MemberRow | null> {
    return typeof email === "string" ? this.memberByEmail(email.trim().toLowerCase()) : null;
  }

  async addMember(
    caller: MemberCaller,
    email: string,
  ): Promise<Ok<{ member: MemberRow; added: boolean; members: MemberRow[] }> | Denied | Invalid | Err<"too_large">> {
    const meta = this.readMeta();
    const a = this.require(caller, "owner", meta);
    if (!a.ok) return a;
    if (!meta) return err("not_found");
    if (a.subject.kind !== "member" || a.subject.role !== "author") return err("forbidden");
    if (!isEmail(email)) return err("invalid");
    let member = this.memberByEmail(email);
    const added = member === null;
    if (member === null) {
      if (this.members().length >= MEMBERS_MAX) return err("too_large");
      member = { email, mid: newMemberId(), role: "editor", addedAt: this.now() };
      this.sql.exec(
        "INSERT INTO members (email, mid, role, added_at) VALUES (?, ?, ?, ?)",
        member.email,
        member.mid,
        member.role,
        member.addedAt,
      );
    }
    const members = this.members();
    // Also for an existing member, so calling again repairs a Space row a failed first call missed.
    await spaceStub(this.env.SPACE, email).upsert(this.spaceEntry(meta, member.role));
    return { ok: true, member, added, members };
  }

  async removeMember(
    caller: MemberCaller,
    email: string,
  ): Promise<Ok<{ removed: boolean; left: boolean; members?: MemberRow[] }> | Denied | Invalid> {
    if (!isEmail(email)) return err("invalid");
    const meta = this.readMeta();
    const a = this.access(caller, meta, true);
    if (!a.ok || !meta) {
      // Someone removing their own email who is no longer a member: a leave whose Space call failed left a
      // stale row, so remove it again. The answer is the same as for any non-member.
      const self = isPlainObject(caller) && typeof caller.email === "string" && caller.email.trim().toLowerCase() === email;
      if (meta && self) await spaceStub(this.env.SPACE, email).remove(meta.id);
      return a.ok ? err("not_found") : a;
    }
    if (a.subject.kind !== "member") return err("forbidden");
    const self = a.subject.email === email;
    // The author removes others; an editor removes only themselves; nobody removes the author.
    if (self === (a.subject.role === "author")) return err("forbidden");
    const target = this.memberByEmail(email);
    if (target?.role === "author") return err("forbidden");
    if (target !== null) {
      // Row and sockets in one synchronous run: no request of this member is served after the delete.
      this.sql.exec("DELETE FROM members WHERE email = ?", email);
      this.byeAll("revoked", `m:${target.mid}`);
    }
    const members = self ? undefined : this.members();
    // Also when it was no member, so calling again repairs a Space row a failed first call left.
    await spaceStub(this.env.SPACE, email).remove(meta.id);
    return { ok: true, removed: target !== null, left: self, ...(members !== undefined ? { members } : {}) };
  }

  // ---------------------------------------------------------------------------------------------------
  // Data (MCP and data.json)

  async dataGet(caller: Caller, path: DocPath): Promise<Ok<{ doc: LiveDoc | null; seq: number }> | Denied | Invalid> {
    const a = this.require(caller, "view");
    if (!a.ok) return a;
    if (!isDocPath(path)) return err("invalid");
    const store = this.db();
    const d = store.get(path);
    return { ok: true, doc: d && !d.deleted ? d : null, seq: store.currentSeq() };
  }

  async dataQuery(
    caller: Caller,
    query: Query,
    opts?: { since?: number; cursor?: ReadCursor; maxBytes?: number },
  ): Promise<Ok<StorePage> | Denied | Invalid> {
    const a = this.require(caller, "view");
    if (!a.ok) return a;
    if (validateQuery(query) !== null) return err("invalid");
    const since = opts?.since;
    const cursor = opts?.cursor;
    const max = opts?.maxBytes;
    if (since !== undefined && (!isNonNegativeInt(since) || query.orderBy !== undefined)) return err("invalid");
    if (cursor !== undefined && readCursorError(cursor, query) !== null) return err("invalid");
    if (max !== undefined && !isNonNegativeInt(max)) return err("invalid");
    const r = this.db().page(query, {
      maxBytes: Math.min(Math.max(max ?? READ_PAGE_MAX_BYTES, READ_PAGE_MIN_BYTES), READ_PAGE_MAX_BYTES),
      ...(since !== undefined ? { since } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    return { ok: true, ...r };
  }

  async dataWrite(
    caller: Caller,
    ops: WriteOp[],
    opts?: { writeId?: string },
  ): Promise<StoreWriteResult | Denied | Invalid | Err<"too_large">> {
    const a = this.require(caller, "data");
    if (!a.ok) return a;
    const bad: ErrorCode | null = validateWriteOps(ops);
    if (bad === "too_large") return err("too_large");
    if (bad !== null) return err("invalid");
    const id = opts?.writeId;
    const mark = id === undefined ? undefined : parseMcpWriteId(id);
    if (mark === null) return err("invalid");
    const r = this.db().applyWrite(ops, this.byOf(a.subject), {
      requireIfVersion: true,
      ...(mark !== undefined ? { writeId: agentMark(a.subject, mark) } : {}),
    });
    if (r.ok && !r.replayed && r.changed.length > 0) this.broadcast({ t: "changes", seq: r.seq, docs: r.changed });
    return r;
  }

  async dataJson(caller: LinkClaims | OwnerClaims, opts?: DataJsonOptions): Promise<Ok<{ body: DataJson }> | Denied | Invalid> {
    const kind: unknown = isPlainObject(caller) ? caller["kind"] : undefined;
    // A view session never opens data.json (4.7): the Worker refuses it first (verifyPathToken), and so does the DO.
    if (kind === "view") return err("not_found");
    if (kind !== "link" && kind !== "owner") return err("invalid");
    const meta = this.readMeta();
    const a = this.require(caller, "view", meta);
    if (!a.ok) return a;
    if (!meta) return err("not_found");
    const collection = opts?.collection;
    const since = opts?.since;
    const after = opts?.after;
    if (collection !== undefined && !isCollectionPath(collection)) return err("invalid");
    if (since !== undefined && !isNonNegativeInt(since)) return err("invalid");
    const query = collection !== undefined ? { collection } : null;
    // `after` is the keyset cursor on the wire: a path in a full read, (seq, path) in a feed.
    let cursor: ReadCursor | undefined;
    if (after !== undefined) {
      cursor = since === undefined ? { by: "path", path: after } : { by: "seq", seq: since, path: after };
      if (readCursorError(cursor, query) !== null) return err("invalid");
    }

    // Paged like data_query: an RPC result over 32 MiB would fail every time for a big artifact.
    const r = this.db().page(query, {
      maxBytes: READ_PAGE_MAX_BYTES,
      whole: true,
      ...(cursor !== undefined ? { cursor } : since !== undefined ? { since } : {}),
    });
    // A feed cut names the write it fell in; the next body starts inside it.
    const seq = r.next?.by === "seq" ? r.next.seq : r.seq;
    const body: DataJson = { id: meta.id, title: meta.title, version: meta.version, level: a.level, seq, docs: r.docs };
    if (r.reset) body.reset = true;
    if (r.next !== undefined) {
      body.more = true;
      body.after = r.next.path;
    }
    const s = a.subject;
    this.logOpen(meta.id, "data.json", s.kind, s.kind === "link" ? s.linkId : s.mid, s.person, opts?.country ?? null);
    return { ok: true, body };
  }

  // ---------------------------------------------------------------------------------------------------
  // Files (9.5)

  async recordFile(
    caller: Caller,
    file: { id: FileId; name: string; type: string; size: number },
  ): Promise<Ok<{ file: FileRow; rev: Revision }> | Denied | Invalid | Err<"rate_limited">> {
    const meta = this.readMeta();
    const a = this.require(caller, "data", meta);
    if (!a.ok) return a;
    if (!meta) return err("not_found");
    if (!isPlainObject(file)) return err("invalid");
    const { id, name, type, size } = file;
    if (!isFileId(id) || !isText(name, FILE_NAME_MAX) || !isText(type, FILE_TYPE_MAX)) return err("invalid");
    if (!isNonNegativeInt(size) || size > FILE_MAX_BYTES) return err("invalid");
    const row: FileRow = { id, name, type, size, by: this.byOf(a.subject), at: this.now() };
    // Checked before the row and the R2 put, so a refused upload costs neither.
    if (!this.uploadFits(row.at, size)) return err("rate_limited");
    const b = this.loadBudget(Math.floor(row.at / DAY_MS));
    const inserted = this.sql.exec(
      "INSERT INTO files (id, name, type, size, by, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
      row.id,
      row.name,
      row.type,
      row.size,
      row.by,
      row.at,
    );
    // rowsWritten settles only once the cursor is consumed.
    inserted.toArray();
    // An id clash means a caller bug; never overwrite another person's file row.
    if (inserted.rowsWritten === 0) return err("invalid");
    b.files += 1;
    b.bytes += size;
    return { ok: true, file: row, rev: meta.rev };
  }

  async canUpload(caller: Caller, size: number): Promise<Ok | Denied | Invalid | Err<"rate_limited">> {
    const meta = this.readMeta();
    const a = this.require(caller, "data", meta);
    if (!a.ok) return a;
    if (!meta) return err("not_found");
    if (!isNonNegativeInt(size) || size > FILE_MAX_BYTES) return err("invalid");
    return this.uploadFits(this.now(), size) ? { ok: true } : err("rate_limited");
  }

  /** One more file of `size` bytes fits today's upload ceiling and page rows (recordFile, canUpload). */
  private uploadFits(at: number, size: number): boolean {
    const b = this.loadBudget(Math.floor(at / DAY_MS));
    return !(b.files + 1 > UPLOAD_FILES_PER_DAY_MAX || b.bytes + size > UPLOAD_BYTES_PER_DAY_MAX || b.used + b.files + 1 > ROWS_PER_DAY_MAX);
  }

  async forgetFile(caller: Caller, fileId: FileId): Promise<Ok | Denied> {
    const a = this.require(caller, "data");
    if (!a.ok) return a;
    if (!isFileId(fileId)) return err("not_found");
    // Only the row the same person just recorded: an upload whose R2 put failed.
    const gone = this.sql
      .exec<{ size: number; at: number }>("DELETE FROM files WHERE id = ? AND by = ? RETURNING size, at", fileId, this.byOf(a.subject))
      .toArray()[0];
    // A loaded budget counted it; one loaded later reads the rows and never sees it.
    const b = this.budget;
    if (gone !== undefined && b !== null && b.day === Math.floor(gone.at / DAY_MS)) {
      b.files -= 1;
      b.bytes -= gone.size;
    }
    return { ok: true };
  }

  async listFiles(caller: Caller): Promise<Ok<{ files: FileRow[]; rev: Revision }> | Denied> {
    const meta = this.readMeta();
    const a = this.require(caller, "view", meta);
    if (!a.ok) return a;
    if (!meta) return err("not_found");
    const files = this.sql.exec<FileSql>("SELECT id, name, type, size, by, at FROM files ORDER BY at, id").toArray().map(toFile);
    return { ok: true, files, rev: meta.rev };
  }

  async getFile(caller: Caller, fileId: FileId): Promise<Ok<{ file: FileRow }> | Denied> {
    const a = this.require(caller, "view");
    if (!a.ok) return a;
    const r = isFileId(fileId)
      ? this.sql.exec<FileSql>("SELECT id, name, type, size, by, at FROM files WHERE id = ?", fileId).toArray()[0]
      : undefined;
    return r ? { ok: true, file: toFile(r) } : err("not_found");
  }
}

// artifact-do module tests (docs/MODULES.md section 2): ArtifactRPC through artifactStub, the WebSocket protocol,
// hibernation, the trash alarm. Everything runs on the real DocStore.
import type { WriteOp } from "@kartka/proto/data";
import {
  FILE_MAX_BYTES,
  OPS_PER_SECOND_MAX,
  OPS_PER_WRITE_MAX,
  ROWS_PER_DAY_MAX,
  SUBS_PER_SECOND_MAX,
  UPLOAD_BYTES_PER_DAY_MAX,
  UPLOAD_FILES_PER_DAY_MAX,
  WRITES_PER_SECOND_MAX,
} from "@kartka/proto/data";
import {
  newArtifactId,
  newFileId,
  newRevision,
  type ArtifactId,
  type FileId,
  type LinkId,
  type MemberId,
  type Revision,
} from "@kartka/proto/ids";
import { CT_REQ_INTERVAL_MS, WS_CLOSE, type ServerMessage, type WelcomeMessage } from "@kartka/proto/ws";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_VIEW_COUNT_ROWS_MAX,
  AGENT_VIEW_COUNTS_MAX,
  AGENT_VIEW_MAX_BYTES,
  ASSET_MAX_BYTES,
  CLAIMS_HEADER,
  DO_WS_URL,
  FOLLOW_CLAIMS_MAX,
  FOLLOW_CUT_MS,
  FOLLOW_RECHECK_MS,
  MEMBERS_MAX,
  OPENS_LAYOUT,
  PURGE_RETRY_MS,
  READ_PAGE_MAX_BYTES,
  READ_PAGE_MIN_BYTES,
  SUB_FRAME_MAX_BYTES,
  TRASH_TTL_MS,
  UPGRADE_META_HEADER,
  VERSION_MAX_BYTES,
  artifactStub,
  assetContentType,
  spaceStub,
  type AgentView,
  type ArtifactStub,
  type Caller,
  type DataJson,
  type DataJsonOptions,
  type FollowClaims,
  type FollowCut,
  type LinkRow,
  type Manifest,
  type MemberCaller,
  type MemberRow,
  type Reach,
  type ReadCursor,
  type SpaceEntry,
} from "../src/contracts.ts";
import { asciiJson } from "../src/shell/ws.ts";
import { ArtifactDO, BUDGET_FLUSH_ROWS, isManifest, parseSocketClaims } from "../src/do/artifact.ts";
import { DocStore } from "../src/do/store.ts";
import { verifyContentToken, unixNow, type SocketClaims } from "../src/tokens.ts";

const AUTHOR = "author@example.com";
const EDITOR = "editor@example.com";
const SHA = "a".repeat(64);

afterEach(() => {
  ArtifactDO.clock = () => Date.now();
});

function entry(path: string, size = 10) {
  return { path, size, type: assetContentType(path), sha256: SHA };
}

function manifest(...extra: string[]): Manifest {
  return ["index.html", ...extra].sort().map((p) => entry(p));
}

const member = (email: string): MemberCaller => ({ kind: "member", email });
const ownerClaims = (m: MemberRow, exp = unixNow() + 3600): SocketClaims => ({ kind: "owner", mid: m.mid, exp });
const linkClaims = (l: LinkRow): SocketClaims => ({ kind: "link", linkId: l.id });
/** A chat card's view session as the shell host's routes forward it (4.7): ten minutes by default. */
const viewLink = (l: LinkRow, exp = unixNow() + 600): SocketClaims => ({ kind: "view", subject: "link", linkId: l.id, exp });
const viewMember = (m: MemberRow, exp = unixNow() + 600): SocketClaims => ({ kind: "view", subject: "member", mid: m.mid, exp });

type Seeded = { id: ArtifactId; stub: ArtifactStub; raw: DurableObjectStub; author: MemberRow };

async function seed(title = "Plan"): Promise<Seeded> {
  const id = newArtifactId();
  const stub = artifactStub(env.ARTIFACT, id);
  const r = await stub.create({ id, title, author: AUTHOR, rev: newRevision(1), manifest: manifest() });
  if (!r.ok) throw new Error(`seed: ${r.error}`);
  return { id, stub, raw: env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), author: r.member };
}

async function newLink(s: Seeded, level: "view" | "data", person = "Alice", expiresAt: number | null = null): Promise<LinkRow> {
  const r = await s.stub.createLink(member(AUTHOR), { person, level, expiresAt });
  if (!r.ok) throw new Error(`link: ${r.error}`);
  return r.link;
}

async function addEditor(s: Seeded, email = EDITOR): Promise<MemberRow> {
  const r = await s.stub.addMember(member(AUTHOR), email);
  if (!r.ok) throw new Error(`addMember: ${r.error}`);
  return r.member;
}

/** Waits for the artifact's background Space calls (decision 81): a test that reads a Space calls it first. */
async function spaceSynced(id: ArtifactId): Promise<void> {
  await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (i: ArtifactDO) => i["spaceChain"]);
}

/** The artifact's row in someone's Space, if any, once its Space calls ran. */
async function spaceRow(s: Seeded, email: string): Promise<SpaceEntry | undefined> {
  await spaceSynced(s.id);
  const space = spaceStub(env.SPACE, email);
  return [...(await space.list()), ...(await space.list({ trashed: true }))].find((e) => e.id === s.id);
}

// ---------------------------------------------------------------------------------------------------------
// WebSocket client

class Client {
  readonly ws: WebSocket;
  readonly res: Response;
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: ((m: ServerMessage) => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(res: Response) {
    this.res = res;
    const ws = res.webSocket;
    if (!ws) throw new Error(`no websocket (status ${res.status})`);
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (e) => {
      // Auto-response "pong" is not JSON; the ping test reads it directly.
      if (e.data === "pong") return;
      const m = JSON.parse(e.data as string) as ServerMessage;
      const w = this.waiters.shift();
      if (w) w(m);
      else this.queue.push(m);
    });
    this.closed = new Promise((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })));
  }

  send(m: unknown): void {
    this.ws.send(typeof m === "string" ? m : JSON.stringify(m));
  }

  next(ms = 3000): Promise<ServerMessage> {
    const m = this.queue.shift();
    if (m) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no message")), ms);
      this.waiters.push((x) => {
        clearTimeout(timer);
        resolve(x);
      });
    });
  }

  /** Messages that arrived without being awaited, after letting pending deliveries land. */
  async idle(ms = 50): Promise<ServerMessage[]> {
    await new Promise((r) => setTimeout(r, ms));
    return this.queue.splice(0);
  }

  async hello(since?: number): Promise<WelcomeMessage> {
    this.send(since === undefined ? { t: "hello" } : { t: "hello", since });
    const m = await this.next();
    if (m.t !== "welcome") throw new Error(`expected welcome, got ${JSON.stringify(m)}`);
    return m;
  }

  close(): void {
    try {
      this.ws.close(1000, "done");
    } catch {
      // already closed
    }
  }
}

function upgrade(claims: unknown, extra: Record<string, string> = {}): Request {
  return new Request(DO_WS_URL, {
    headers: {
      Upgrade: "websocket",
      [CLAIMS_HEADER]: typeof claims === "string" ? claims : JSON.stringify(claims),
      [UPGRADE_META_HEADER]: JSON.stringify({ country: "FR" }),
      ...extra,
    },
  });
}

async function connect(s: Seeded, claims: SocketClaims): Promise<Client> {
  return new Client(await s.stub.fetch(upgrade(claims)));
}

/** Records the opens events of the live instance (the AE binding has no local implementation). */
async function captureOpens(s: Seeded): Promise<AnalyticsEngineDataPoint[]> {
  const points: AnalyticsEngineDataPoint[] = [];
  await runInDurableObject(s.raw, (i: ArtifactDO) => {
    (i as unknown as { env: { OPENS: AnalyticsEngineDataset } }).env.OPENS = { writeDataPoint: (p) => void points.push(p ?? {}) };
  });
  return points;
}

const setOp = (path: string, data: Record<string, unknown>, ifVersion?: number): WriteOp =>
  (ifVersion === undefined ? { op: "set", path, data } : { op: "set", path, data, ifVersion }) as WriteOp;

// ---------------------------------------------------------------------------------------------------------

describe("create", () => {
  it("writes meta, the author member and the author's Space entry", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const rev = newRevision(1);
    const r = await stub.create({ id, title: "Shopping", author: AUTHOR, rev, manifest: manifest("app.js") });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.meta).toMatchObject({ id, title: "Shopping", author: AUTHOR, version: 1, rev, trashedAt: null });
    expect(r.meta.manifest.map((e) => e.path)).toEqual(["app.js", "index.html"]);
    expect(r.member).toMatchObject({ email: AUTHOR, role: "author" });
    expect(await stub.getMemberByEmail(AUTHOR)).toEqual(r.member);
    await spaceSynced(id);
    const space = await spaceStub(env.SPACE, AUTHOR).list();
    expect(space.find((e) => e.id === id)).toEqual({
      id,
      title: "Shopping",
      role: "author",
      updatedAt: r.meta.updatedAt,
      trashedAt: null,
    });
    expect(await stub.create({ id, title: "Again", author: AUTHOR, rev: newRevision(1), manifest: manifest() })).toEqual({
      ok: false,
      error: "exists",
    });
  });

  it("rejects bad input as invalid", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const ok = { id, title: "T", author: AUTHOR, rev: newRevision(1), manifest: manifest() };
    const bad = [
      { ...ok, rev: newRevision(2) },
      { ...ok, rev: "v1-short" },
      { ...ok, title: "" },
      { ...ok, title: "   " },
      { ...ok, title: "x".repeat(201) },
      { ...ok, title: "a\nb" },
      { ...ok, author: "Author@example.com" },
      { ...ok, author: "nobody" },
      { ...ok, id: "BAD" },
      // The DO name is the artifact id.
      { ...ok, id: newArtifactId() },
      { ...ok, manifest: [] },
      { ...ok, manifest: [entry("app.js")] },
    ];
    for (const input of bad) {
      expect(await stub.create(input as never), JSON.stringify(input)).toEqual({ ok: false, error: "invalid" });
    }
    expect((await stub.create(ok)).ok).toBe(true);
  });

  it("validates manifests strictly", () => {
    expect(isManifest(manifest("a.css", "img/x.png"))).toBe(true);
    const bad: unknown[] = [
      null,
      [],
      [entry("index.html"), entry("index.html")],
      [entry("z.js"), entry("index.html")],
      [entry("index.html", -1)],
      [entry("index.html", ASSET_MAX_BYTES + 1)],
      // Eleven full-size videos pass VERSION_MAX_BYTES (250 MB); ten fit (below).
      [entry("index.html"), ...Array.from({ length: 11 }, (_, i) => entry(`v${i}.mp4`, ASSET_MAX_BYTES))],
      [{ ...entry("index.html"), sha256: "A".repeat(64) }],
      [{ ...entry("index.html"), sha256: "a".repeat(63) }],
      [{ ...entry("index.html"), type: "text/plain" }],
      [{ ...entry("index.html"), extra: 1 }],
      [entry("../index.html")],
      [entry("_f/x"), entry("index.html")],
      Array.from({ length: 101 }, (_, i) => entry(`f${String(i).padStart(3, "0")}.js`)),
    ];
    for (const m of bad) expect(isManifest(m), JSON.stringify(m)?.slice(0, 80)).toBe(false);
    expect(isManifest(Array.from({ length: 100 }, (_, i) => entry(i === 99 ? "index.html" : `f${String(i).padStart(3, "0")}.js`)))).toBe(true);
    expect(ASSET_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(VERSION_MAX_BYTES).toBe(250 * 1024 * 1024);
    expect(isManifest([entry("index.html", 0), ...Array.from({ length: 10 }, (_, i) => entry(`v${i}.mp4`, ASSET_MAX_BYTES))])).toBe(true);
    // Phone formats have their own types now (decision 57).
    expect(isManifest([entry("clip.mov"), entry("index.html"), entry("voice.m4a")])).toBe(true);
    expect(assetContentType("clip.MOV")).toBe("video/quicktime");
    expect(assetContentType("a.3gp")).toBe("video/3gpp");
  });
});

describe("commitVersion", () => {
  it("bumps the version, returns previousRev, reloads sockets and updates every member's Space", async () => {
    const s = await seed("Old title");
    const editor = await addEditor(s);
    const link = await newLink(s, "view");
    const c = await connect(s, linkClaims(link));
    const welcome = await c.hello();
    const before = await s.stub.getMeta(member(AUTHOR));
    if (!before.ok) throw new Error();

    const rev = newRevision(2);
    const r = await s.stub.commitVersion(ownerClaims(editor), { baseVersion: 1, rev, manifest: manifest("b.js"), title: "New title" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.previousRev).toBe(before.meta.rev);
    expect(r.meta).toMatchObject({ version: 2, rev, title: "New title" });
    // reload carries a token for the new rev: the old one cannot open it, and ct_req may be throttled.
    const reload = await c.next();
    expect(reload).toEqual({ t: "reload", version: 2, rev, ct: expect.any(String), ctExp: expect.any(Number) });
    if (reload.t !== "reload") throw new Error();
    expect(await verifyContentToken(env.K_CONTENT, s.id, rev, reload.ct)).toMatchObject({ rev, exp: reload.ctExp / 1000 });
    expect(await verifyContentToken(env.K_CONTENT, s.id, rev, welcome.ct)).toBeNull();
    expect(await verifyContentToken(env.K_CONTENT, s.id, before.meta.rev, reload.ct)).toBeNull();
    await spaceSynced(s.id);
    for (const [email, role] of [[AUTHOR, "author"], [EDITOR, "editor"]] as const) {
      const e = (await spaceStub(env.SPACE, email).list()).find((x) => x.id === s.id);
      expect(e).toMatchObject({ title: "New title", role, updatedAt: r.meta.updatedAt });
    }
    c.close();
  });

  it("answers a stale base with conflict and the current version and rev", async () => {
    const s = await seed();
    const rev2 = newRevision(2);
    expect((await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: rev2, manifest: manifest() })).ok).toBe(true);
    // A racing publish from the same base loses.
    expect(await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: newRevision(2), manifest: manifest() })).toEqual({
      ok: false,
      error: "conflict",
      version: 2,
      rev: rev2,
    });
  });

  it("rejects a rev that is not baseVersion + 1, bad manifests and non-owners", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    for (const input of [
      { baseVersion: 1, rev: newRevision(3), manifest: manifest() },
      { baseVersion: 0, rev: newRevision(1), manifest: manifest() },
      { baseVersion: 1, rev: newRevision(2), manifest: [] },
      { baseVersion: 1, rev: newRevision(2), manifest: manifest(), title: "" },
    ]) {
      expect(await s.stub.commitVersion(caller, input as never)).toEqual({ ok: false, error: "invalid" });
    }
    const data = await newLink(s, "data");
    const input = { baseVersion: 1, rev: newRevision(2), manifest: manifest() };
    expect(await s.stub.commitVersion(linkClaims(data), input)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.commitVersion(member("stranger@example.com"), input)).toEqual({ ok: false, error: "not_found" });
    const none = artifactStub(env.ARTIFACT, newArtifactId());
    expect(await none.commitVersion(caller, input)).toEqual({ ok: false, error: "not_found" });
  });
});

describe("content token across a publish (4.3)", () => {
  /**
   * Sends `msg`, and while the DO mints its reply's content token (the next HMAC), commits v2 from inside the DO,
   * so the publish lands in the middle of that await. Returns the next two messages on the socket.
   */
  async function publishWhileMinting(s: Seeded, c: Client, msg: unknown): Promise<{ rev: Revision; reload: ServerMessage; reply: ServerMessage }> {
    const rev = newRevision(2);
    const instance = await runInDurableObject(s.raw, (i: ArtifactDO) => i);
    const real = crypto.subtle.sign.bind(crypto.subtle);
    let first = true;
    // The DO runs in this isolate and sees the same crypto.subtle; the mock runs in the DO's own context.
    const spy = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args: Parameters<SubtleCrypto["sign"]>) => {
      if (first) {
        first = false;
        const r = await instance.commitVersion(member(AUTHOR), { baseVersion: 1, rev, manifest: manifest() });
        if (!r.ok) throw new Error(`commit: ${r.error}`);
      }
      return real(...args);
    });
    try {
      c.send(msg);
      return { rev, reload: await c.next(), reply: await c.next() };
    } finally {
      spy.mockRestore();
    }
  }

  it("welcome minted across a publish comes after reload and pairs the new rev with a token for it", async () => {
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "view")));
    const { rev, reload, reply } = await publishWhileMinting(s, c, { t: "hello" });
    expect(reload).toMatchObject({ t: "reload", version: 2, rev });
    expect(reply).toMatchObject({ t: "welcome", version: 2, rev });
    if (reply.t !== "welcome") throw new Error();
    expect(await verifyContentToken(env.K_CONTENT, s.id, rev, reply.ct)).not.toBeNull();
    c.close();
  });

  it("a ct reply minted across a publish carries the new rev and a token for it", async () => {
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "view")));
    await c.hello();
    const { rev, reload, reply } = await publishWhileMinting(s, c, { t: "ct_req" });
    expect(reload).toMatchObject({ t: "reload", rev });
    expect(reply).toMatchObject({ t: "ct", rev });
    if (reply.t !== "ct") throw new Error();
    expect(await verifyContentToken(env.K_CONTENT, s.id, rev, reply.ct)).not.toBeNull();
    c.close();
  });
});

describe("access", () => {
  it("links: person and level from the row; missing, revoked and expired", async () => {
    const s = await seed();
    const view = await newLink(s, "view", "Bob");
    const r = await s.stub.resolveAccess(linkClaims(view));
    expect(r).toMatchObject({ ok: true, level: "view", person: "Bob", subject: { kind: "link", linkId: view.id } });
    expect(await s.stub.resolveAccess({ kind: "link", linkId: "zzzzzzzz" as LinkId })).toEqual({ ok: false, error: "not_found" });

    const soon = await newLink(s, "data", "Carol", Date.now() + 60_000);
    expect((await s.stub.resolveAccess(linkClaims(soon))).ok).toBe(true);
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await s.stub.resolveAccess(linkClaims(soon))).toEqual({ ok: false, error: "expired" });
    ArtifactDO.clock = () => Date.now();

    expect((await s.stub.revokeLink(member(AUTHOR), view.id)).ok).toBe(true);
    expect(await s.stub.resolveAccess(linkClaims(view))).toEqual({ ok: false, error: "revoked" });
  });

  it("owner tokens and Access emails; a malformed view caller is nobody", async () => {
    const s = await seed();
    const r = await s.stub.resolveAccess(ownerClaims(s.author));
    expect(r).toMatchObject({
      ok: true,
      level: "owner",
      person: "author",
      subject: { kind: "member", mid: s.author.mid, email: AUTHOR, role: "author" },
    });
    expect(await s.stub.resolveAccess(ownerClaims(s.author, unixNow() - 1))).toEqual({ ok: false, error: "expired" });
    expect(await s.stub.resolveAccess({ kind: "owner", mid: "nomember" as MemberId, exp: unixNow() + 60 })).toEqual({
      ok: false,
      error: "revoked",
    });
    // The pre-M4 view shape names no subject, so it reaches no row (view sessions: "view sessions (4.7)" below).
    expect(await s.stub.resolveAccess({ kind: "view", k: "m", id: s.author.mid, exp: unixNow() + 60 } as never)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect((await s.stub.resolveAccess(member(AUTHOR))).ok).toBe(true);
    // A non-member does not learn that the artifact exists.
    expect(await s.stub.resolveAccess(member("stranger@example.com"))).toEqual({ ok: false, error: "not_found" });
    expect(await artifactStub(env.ARTIFACT, newArtifactId()).resolveAccess(member(AUTHOR))).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  it("a removed member's owner token is revoked", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    expect((await s.stub.resolveAccess(ownerClaims(editor))).ok).toBe(true);
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
  });

  it("trashed: everything answers trashed except getMeta and restore by members", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await s.stub.resolveAccess(linkClaims(link))).toEqual({ ok: false, error: "trashed" });
    expect(await s.stub.resolveAccess(member(AUTHOR))).toEqual({ ok: false, error: "trashed" });
    expect(await s.stub.dataGet(member(AUTHOR), "a/b")).toEqual({ ok: false, error: "trashed" });
    expect(await s.stub.getMeta(linkClaims(link))).toEqual({ ok: false, error: "trashed" });
    const meta = await s.stub.getMeta(member(AUTHOR));
    expect(meta.ok && meta.meta.trashedAt).toBeTypeOf("number");
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
    expect((await s.stub.resolveAccess(linkClaims(link))).ok).toBe(true);
  });
});

describe("trash and restore", () => {
  it("author only; sets and clears the single alarm; marks every Space", async () => {
    const s = await seed();
    await addEditor(s);
    expect(await s.stub.trash(member(EDITOR))).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.trash(member("stranger@example.com"))).toEqual({ ok: false, error: "not_found" });

    const t = await s.stub.trash(member(AUTHOR));
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(await s.stub.trash(member(AUTHOR))).toEqual({ ok: true, trashedAt: t.trashedAt });
    await runInDurableObject(s.raw, async (_i, state) => {
      expect(await state.storage.getAlarm()).toBe(t.trashedAt + TRASH_TTL_MS);
    });
    await spaceSynced(s.id);
    for (const email of [AUTHOR, EDITOR]) {
      expect((await spaceStub(env.SPACE, email).list({ trashed: true })).find((e) => e.id === s.id)?.trashedAt).toBe(t.trashedAt);
    }

    expect(await s.stub.restore(member(EDITOR))).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
    await runInDurableObject(s.raw, async (_i, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
    await spaceSynced(s.id);
    for (const email of [AUTHOR, EDITOR]) {
      expect((await spaceStub(env.SPACE, email).list()).find((e) => e.id === s.id)?.trashedAt).toBeNull();
    }
  });
});

describe("links", () => {
  it("create, list and revoke (idempotent); owners only; input validated", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    const a = await newLink(s, "view", " Bob ");
    expect(a).toMatchObject({ person: "Bob", level: "view", expiresAt: null, revokedAt: null });
    const b = await newLink(s, "data", "Carol", Date.now() + 1000);
    const list = await s.stub.listLinks(caller);
    expect(list.ok && list.links.map((l) => l.id).sort()).toEqual([a.id, b.id].sort());

    for (const input of [
      { person: "", level: "view", expiresAt: null },
      { person: "x".repeat(65), level: "view", expiresAt: null },
      { person: "P", level: "owner", expiresAt: null },
      { person: "P", level: "view", expiresAt: Date.now() - 1 },
      { person: "P", level: "view", expiresAt: 1.5 },
    ]) {
      expect(await s.stub.createLink(caller, input as never)).toEqual({ ok: false, error: "invalid" });
    }
    expect(await s.stub.createLink(linkClaims(b), { person: "x", level: "view", expiresAt: null })).toEqual({
      ok: false,
      error: "forbidden",
    });
    expect(await s.stub.listLinks(linkClaims(b))).toEqual({ ok: false, error: "forbidden" });

    const r1 = await s.stub.revokeLink(caller, a.id);
    expect(r1.ok && r1.link.revokedAt).toBeTypeOf("number");
    const r2 = await s.stub.revokeLink(caller, a.id);
    expect(r2.ok && r2.link.revokedAt).toBe(r1.ok && r1.link.revokedAt);
    expect(await s.stub.revokeLink(caller, "nonexist" as LinkId)).toEqual({ ok: false, error: "not_found" });
  });
});

describe("members", () => {
  it("the author adds an editor by email: a fresh mid, a Space row, idempotent, listed with the links", async () => {
    const s = await seed("Shared");
    const r = await s.stub.addMember(member(AUTHOR), "new@example.com");
    if (!r.ok) throw new Error(r.error);
    expect(r.added).toBe(true);
    expect(r.member).toMatchObject({ email: "new@example.com", role: "editor" });
    expect(r.member.mid).not.toBe(s.author.mid);
    expect(r.members.map((m) => [m.email, m.role])).toEqual([
      [AUTHOR, "author"],
      ["new@example.com", "editor"],
    ]);
    expect(await spaceRow(s, "new@example.com")).toMatchObject({ role: "editor", title: "Shared" });
    // Again: unchanged, the same mid.
    expect(await s.stub.addMember(member(AUTHOR), "new@example.com")).toMatchObject({ ok: true, added: false, member: r.member });
    expect(await s.stub.addMember(member(AUTHOR), AUTHOR)).toMatchObject({ ok: true, added: false, member: s.author });
    expect(await s.stub.getMemberByEmail("NEW@example.com")).toEqual(r.member);
    expect(await s.stub.getMemberByEmail("none@example.com")).toBeNull();
    const links = await s.stub.listLinks(member(AUTHOR));
    expect(links.ok && links.members.map((m) => m.email)).toEqual([AUTHOR, "new@example.com"]);
    // The editor acts as an owner.
    expect(await s.stub.resolveAccess(member("new@example.com"))).toMatchObject({ ok: true, level: "owner" });
  });

  it("addMember: emails reach the DO normalized; only the author adds; not while trashed; at most MEMBERS_MAX", async () => {
    const s = await seed();
    await addEditor(s);
    for (const bad of [" New@Example.com", "New@example.com", "no-at-sign", "", 5]) {
      expect(await s.stub.addMember(member(AUTHOR), bad as never), String(bad)).toEqual({ ok: false, error: "invalid" });
    }
    expect(await s.stub.addMember(member(EDITOR), "third@example.com")).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.addMember(member("stranger@example.com"), "third@example.com")).toEqual({ ok: false, error: "not_found" });
    for (let i = 2; i < MEMBERS_MAX; i++) await addEditor(s, `e${i}@example.com`);
    expect(await s.stub.addMember(member(AUTHOR), "one-more@example.com")).toEqual({ ok: false, error: "too_large" });
    // An existing member still answers, so a retry can repair its Space row.
    expect(await s.stub.addMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, added: false });
    await s.stub.trash(member(AUTHOR));
    expect(await s.stub.addMember(member(AUTHOR), EDITOR)).toEqual({ ok: false, error: "trashed" });
  });

  it("the author removes an editor: row, owner token, sockets and Space row; again is removed: false; also in the trash", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const ed = await connect(s, ownerClaims(editor));
    const au = await connect(s, ownerClaims(s.author));
    await Promise.all([ed.hello(), au.hello()]);
    const r = await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(r).toEqual({ ok: true, removed: true, left: false, members: [s.author] });
    expect(await ed.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await ed.closed).code).toBe(WS_CLOSE.bye);
    expect(await au.idle()).toEqual([]);
    expect(await s.stub.getMemberByEmail(EDITOR)).toBeNull();
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
    expect(await s.stub.resolveAccess(member(EDITOR))).toEqual({ ok: false, error: "not_found" });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toEqual({ ok: true, removed: false, left: false, members: [s.author] });
    // Re-adding gives a new mid: the old owner token stays dead, a new one works.
    const again = await addEditor(s);
    expect(again.mid).not.toBe(editor.mid);
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
    expect((await s.stub.resolveAccess(ownerClaims(again))).ok).toBe(true);
    // In the trash, and the author never.
    await s.stub.trash(member(AUTHOR));
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await s.stub.removeMember(member(AUTHOR), AUTHOR)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.removeMember(member(AUTHOR), "Bad Email")).toEqual({ ok: false, error: "invalid" });
    au.close();
  });

  it("an editor leaves: the same effects as a removal; never removes others; also in the trash", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const other = await addEditor(s, "other@example.com");
    expect(await s.stub.removeMember(member(EDITOR), "other@example.com")).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.removeMember(member(EDITOR), AUTHOR)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.removeMember(member("stranger@example.com"), EDITOR)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.getMemberByEmail("other@example.com")).toEqual(other);

    const ed = await connect(s, ownerClaims(editor));
    await ed.hello();
    expect(await s.stub.removeMember(member(EDITOR), EDITOR)).toEqual({ ok: true, removed: true, left: true });
    expect(await ed.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await ed.closed).code).toBe(WS_CLOSE.bye);
    expect(await s.stub.getMemberByEmail(EDITOR)).toBeNull();
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();

    // A stale Space row (a leave whose Space call failed) is repaired by leaving again: not_found, row gone.
    await spaceStub(env.SPACE, EDITOR).upsert({ id: s.id, title: "Plan", role: "editor", updatedAt: 1, trashedAt: null });
    expect(await s.stub.removeMember(member(EDITOR), EDITOR)).toEqual({ ok: false, error: "not_found" });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();

    await s.stub.trash(member(AUTHOR));
    expect(await s.stub.removeMember(member("other@example.com"), "other@example.com")).toEqual({ ok: true, removed: true, left: true });
    expect(await spaceRow(s, "other@example.com")).toBeUndefined();
  });

  it("Space calls run in the background, in order: a removal right after a commit leaves no row (decision 81)", async () => {
    const s = await seed();
    await addEditor(s);
    // Two calls with no wait in between: the commit queues an upsert per member, the removal queues after them.
    const c = await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: newRevision(2), manifest: manifest(), title: "Two" });
    expect(c.ok).toBe(true);
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();
    expect(await spaceRow(s, AUTHOR)).toMatchObject({ role: "author", title: "Two" });
  });

  it("the background chain runs on its own: the Space row lands with no request into the Artifact DO", async () => {
    const s = await seed();
    const c = await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: newRevision(2), manifest: manifest(), title: "Alone" });
    expect(c.ok).toBe(true);
    // Poll the Space DO only: runInDurableObject would be a request into the Artifact DO, which could drive the chain.
    const space = spaceStub(env.SPACE, AUTHOR);
    let row: SpaceEntry | undefined;
    for (let i = 0; i < 100 && row?.title !== "Alone"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      row = (await space.list()).find((e) => e.id === s.id);
    }
    expect(row).toMatchObject({ role: "author", title: "Alone" });
  });

  it("a batch with a failed Space call runs once more, in order; a second failure is logged and the chain goes on", async () => {
    const s = await seed();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const runs: string[] = [];
    let flaky = 0;
    const call = async (name: string, fails: () => boolean): Promise<void> => {
      runs.push(name);
      if (fails()) throw new Error(name);
    };
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      await i["spaceChain"];
      i["spaceSync"](s.id, () => [call("ok", () => false), call(`flaky ${++flaky}`, () => flaky === 1)]);
      i["spaceSync"](s.id, () => [call("down", () => true)]);
      i["spaceSync"](s.id, () => [call("last", () => false)]);
      await i["spaceChain"];
    });
    // The whole batch runs again (every call can be repeated); the next batch waits for the retry.
    expect(runs).toEqual(["ok", "flaky 1", "ok", "flaky 2", "down", "down", "last"]);
    expect(errors.mock.calls.filter((c) => c[0] === "space sync failed")).toHaveLength(1);
    errors.mockRestore();
  });
});

describe("data (MCP)", () => {
  it("dataWrite needs data level, ifVersion on live docs, valid ops and writeIds; replays do not broadcast", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    const view = await newLink(s, "view");
    const data = await newLink(s, "data", "Carol");
    const watcher = await connect(s, linkClaims(view));
    await watcher.hello();

    const w1 = await s.stub.dataWrite(linkClaims(data), [setOp("tasks/t1", { title: "Bread" })]);
    expect(w1).toMatchObject({ ok: true, replayed: false, results: [{ path: "tasks/t1", v: 1 }] });
    const ch = await watcher.next();
    expect(ch).toMatchObject({ t: "changes", docs: [{ path: "tasks/t1", data: { title: "Bread" }, v: 1 }] });

    // MCP rule: a live document needs ifVersion.
    expect(await s.stub.dataWrite(caller, [setOp("tasks/t1", { title: "Milk" })])).toMatchObject({
      ok: false,
      error: "conflict",
      index: 0,
      path: "tasks/t1",
      current: { v: 1 },
    });
    const w2 = await s.stub.dataWrite(caller, [setOp("tasks/t1", { title: "Milk" }, 1)], { writeId: "run-0001.1" });
    expect(w2).toMatchObject({ ok: true, replayed: false });
    expect(await watcher.next()).toMatchObject({ t: "changes", docs: [{ data: { title: "Milk" }, v: 2 }] });
    const replay = await s.stub.dataWrite(caller, [setOp("tasks/t1", { title: "Milk" }, 1)], { writeId: "run-0001.1" });
    expect(replay).toMatchObject({ ok: true, replayed: true, changed: [], results: [{ path: "tasks/t1", v: 2 }] });
    expect(await watcher.idle()).toEqual([]);

    expect(await s.stub.dataWrite(linkClaims(view), [setOp("x/y", {})])).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.dataWrite(caller, [])).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.dataWrite(caller, [{ op: "set", path: "bad", data: {} }] as never)).toEqual({ ok: false, error: "invalid" });
    const many = Array.from({ length: OPS_PER_WRITE_MAX + 1 }, (_, i) => setOp(`c/d${i}`, {}));
    expect(await s.stub.dataWrite(caller, many)).toEqual({ ok: false, error: "too_large" });
    // The wid grammar with a client of 8+ characters: no `.n`, a leading zero, a short client, over 64, not a string.
    for (const writeId of ["run-0001", "run-0001.01", "short.1", `${"a".repeat(63)}.1`, "bad key.1", 42]) {
      expect(await s.stub.dataWrite(caller, [setOp("c/d", {})], { writeId } as never), String(writeId)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    watcher.close();
  });

  it("dataGet hides tombstones; dataQuery validates and supports since", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    await s.stub.dataWrite(caller, [setOp("n/a", { k: 1 }), setOp("n/b", { k: 2 })]);
    const g = await s.stub.dataGet(caller, "n/a");
    expect(g).toMatchObject({ ok: true, doc: { path: "n/a", id: "a", data: { k: 1 }, v: 1 } });
    const seq = g.ok ? g.seq : -1;
    await s.stub.dataWrite(caller, [{ op: "delete", path: "n/a", ifVersion: 1 }]);
    expect(await s.stub.dataGet(caller, "n/a")).toMatchObject({ ok: true, doc: null });
    expect(await s.stub.dataGet(caller, "n")).toEqual({ ok: false, error: "invalid" });

    const all = await s.stub.dataQuery(caller, { collection: "n" });
    expect(all.ok && all.docs.map((d) => d.path)).toEqual(["n/b"]);
    const since = await s.stub.dataQuery(caller, { collection: "n" }, { since: seq });
    expect(since.ok && since.docs.map((d) => [d.path, "deleted" in d && d.deleted])).toEqual([["n/a", true]]);
    expect(await s.stub.dataQuery(caller, { collection: "n/b" })).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.dataQuery(caller, { collection: "n" }, { since: -1 })).toEqual({ ok: false, error: "invalid" });
  });

  it("dataJson: all live docs, one collection, changes since, reset; link and owner claims only", async () => {
    const s = await seed("Board");
    const caller = member(AUTHOR);
    const view = await newLink(s, "view");
    await s.stub.dataWrite(caller, [setOp("a/1", { x: 1 }), setOp("b/1", { y: 1 })]);
    const full = await s.stub.dataJson(linkClaims(view) as never);
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(full.body).toMatchObject({ id: s.id, title: "Board", version: 1, level: "view" });
    expect(full.body.docs.map((d) => d.path)).toEqual(["a/1", "b/1"]);
    expect(full.body.reset).toBeUndefined();

    const one = await s.stub.dataJson(linkClaims(view) as never, { collection: "b" });
    expect(one.ok && one.body.docs.map((d) => d.path)).toEqual(["b/1"]);
    await s.stub.dataWrite(caller, [{ op: "delete", path: "a/1", ifVersion: 1 }]);
    const since = await s.stub.dataJson(ownerClaims(s.author) as never, { since: full.body.seq, country: "DE" });
    expect(since.ok && since.body.docs.map((d) => [d.path, d.deleted ?? false])).toEqual([["a/1", true]]);
    expect(since.ok && since.body.level).toBe("owner");
    // A since from another history resets to the full live set.
    const reset = await s.stub.dataJson(linkClaims(view) as never, { since: 10_000 });
    expect(reset.ok && reset.body.reset).toBe(true);
    expect(reset.ok && reset.body.docs.map((d) => d.path)).toEqual(["b/1"]);

    expect(await s.stub.dataJson(linkClaims(view) as never, { collection: "a/1" })).toEqual({ ok: false, error: "invalid" });
    // A view session never opens data.json (4.7), even a valid one for a live link; any other caller is invalid.
    expect(await s.stub.dataJson({ kind: "view", subject: "link", linkId: view.id, exp: unixNow() + 60 } as never)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await s.stub.dataJson({ kind: "view", k: "l", id: view.id, exp: unixNow() + 60 } as never)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await s.stub.dataJson(caller as never)).toEqual({ ok: false, error: "invalid" });
    await s.stub.revokeLink(caller, view.id);
    expect(await s.stub.dataJson(linkClaims(view) as never)).toEqual({ ok: false, error: "revoked" });
  });
});

describe("files", () => {
  it("recordFile at data level; listFiles and getFile at any level", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view");
    const id = newFileId();
    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error();
    const r = await s.stub.recordFile(linkClaims(data), { id, name: "photo.webp", type: "image/webp", size: 1234 });
    // The current rev, which the caller signs the reply URL's content token for.
    expect(r).toMatchObject({ ok: true, file: { id, name: "photo.webp", type: "image/webp", size: 1234, by: "Carol" }, rev: meta.meta.rev });
    // Same id again never overwrites.
    expect(await s.stub.recordFile(linkClaims(data), { id, name: "x", type: "image/png", size: 1 })).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(await s.stub.recordFile(linkClaims(view), { id: newFileId(), name: "x", type: "image/png", size: 1 })).toEqual({
      ok: false,
      error: "forbidden",
    });
    for (const f of [
      { id: "short", name: "x", type: "image/png", size: 1 },
      { id: newFileId(), name: "", type: "image/png", size: 1 },
      { id: newFileId(), name: "x", type: "image/png", size: -1 },
      { id: newFileId(), name: "x", type: "image/png", size: 26 * 1024 * 1024 },
    ]) {
      expect(await s.stub.recordFile(member(AUTHOR), f as never)).toEqual({ ok: false, error: "invalid" });
    }
    const list = await s.stub.listFiles(linkClaims(view));
    expect(list.ok && list.files.map((f) => f.id)).toEqual([id]);
    expect(list.ok && list.rev).toBe(meta.meta.rev);
    expect(await s.stub.getFile(linkClaims(view), id)).toMatchObject({ ok: true, file: { id } });
    expect(await s.stub.getFile(linkClaims(view), newFileId())).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.getFile(linkClaims(view), "nope" as FileId)).toEqual({ ok: false, error: "not_found" });
  });

  it("canUpload answers as recordFile would and writes nothing (the shell asks it before it reads a photo)", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view");
    const gone = await newLink(s, "data");
    expect((await s.stub.revokeLink(member(AUTHOR), gone.id)).ok).toBe(true);
    expect(await s.stub.canUpload(linkClaims(data), 1234)).toEqual({ ok: true });
    expect(await s.stub.canUpload(member(AUTHOR), 1234)).toEqual({ ok: true });
    expect(await s.stub.canUpload(linkClaims(view), 1234)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.canUpload(linkClaims(gone), 1234)).toEqual({ ok: false, error: "revoked" });
    expect(await s.stub.canUpload(member("stranger@example.com"), 1)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.canUpload(linkClaims(data), FILE_MAX_BYTES + 1)).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.canUpload(linkClaims(data), -1)).toEqual({ ok: false, error: "invalid" });
    // Past today's byte ceiling: refused like recordFile.
    expect(await s.stub.canUpload(linkClaims(data), UPLOAD_BYTES_PER_DAY_MAX + 1)).toEqual({ ok: false, error: "invalid" });
    const rows = await runInDurableObject(s.raw, (_i, st) => st.storage.sql.exec("SELECT id FROM files").toArray());
    expect(rows).toEqual([]);
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await s.stub.canUpload(linkClaims(data), 1)).toEqual({ ok: false, error: "trashed" });
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("WebSocket: FORWARD rules", () => {
  it("answers 400 to anything but a GET upgrade with well-formed claims", async () => {
    const s = await seed();
    const good = linkClaims(await newLink(s, "view"));
    const bad: Request[] = [
      new Request(DO_WS_URL),
      new Request(DO_WS_URL, { headers: { [CLAIMS_HEADER]: JSON.stringify(good) } }),
      new Request(DO_WS_URL, { headers: { Upgrade: "websocket" } }),
      upgrade("not json"),
      upgrade({ ...good, extra: 1 }),
      upgrade({ kind: "link", linkId: "short" }),
      upgrade({ kind: "owner", mid: s.author.mid, exp: "1" }),
      upgrade({ kind: "owner", mid: s.author.mid, exp: 1.5 }),
      // The pre-M4 view shape, and view claims with a key too many or a bad exp.
      upgrade({ kind: "view", k: "m", id: s.author.mid, exp: unixNow() + 60 }),
      upgrade({ kind: "view", subject: "member", mid: s.author.mid, exp: unixNow() + 60, linkId: "abcdefgh" }),
      upgrade({ kind: "view", subject: "link", linkId: "abcdefgh", exp: 0 }),
      upgrade({ kind: "content", exp: unixNow() + 60 }),
      upgrade([good]),
    ];
    for (const [i, req] of bad.entries()) {
      const res = await s.stub.fetch(req);
      expect(res.status, `case ${i}`).toBe(400);
      expect(res.webSocket).toBeNull();
      await res.body?.cancel();
    }
    // The stub transport sends every upgrade as a GET, so the method check is reached only directly.
    const post = new Request(DO_WS_URL, { method: "POST", headers: { Upgrade: "websocket", [CLAIMS_HEADER]: JSON.stringify(good) } });
    expect(await runInDurableObject(s.raw, async (i: ArtifactDO) => (await i.fetch(post)).status)).toBe(400);
  });

  it("parseSocketClaims is strict", () => {
    expect(parseSocketClaims(JSON.stringify({ kind: "link", linkId: "abcdefgh" }))).toEqual({ kind: "link", linkId: "abcdefgh" });
    expect(parseSocketClaims(JSON.stringify({ kind: "owner", mid: "abcdefgh", exp: 5 }))).toEqual({ kind: "owner", mid: "abcdefgh", exp: 5 });
    expect(parseSocketClaims(null)).toBeNull();
    // View sessions (4.7): exactly the two FORWARD shapes.
    expect(parseSocketClaims(JSON.stringify({ kind: "view", subject: "link", linkId: "abcdefgh", exp: 5 }))).toEqual({
      kind: "view",
      subject: "link",
      linkId: "abcdefgh",
      exp: 5,
    });
    expect(parseSocketClaims(JSON.stringify({ exp: 5, mid: "abcdefgh", subject: "member", kind: "view" }))).toEqual({
      kind: "view",
      subject: "member",
      mid: "abcdefgh",
      exp: 5,
    });
    // The pre-M4 shape stays refused.
    expect(parseSocketClaims(JSON.stringify({ kind: "view", k: "m", id: "abcdefgh", exp: 5 }))).toBeNull();
    expect(parseSocketClaims(JSON.stringify({ kind: "view", k: "l", id: "abcdefgh", exp: 5 }))).toBeNull();
    const view = { kind: "view", subject: "link", linkId: "abcdefgh", exp: 5 };
    for (const bad of [
      { ...view, extra: 1 },
      { ...view, mid: "abcdefgh" },
      { ...view, subject: "member" },
      { kind: "view", subject: "member", linkId: "abcdefgh", exp: 5 },
      { kind: "view", subject: "owner", mid: "abcdefgh", exp: 5 },
      { kind: "view", linkId: "abcdefgh", exp: 5 },
      { ...view, linkId: "short" },
      { kind: "view", subject: "member", mid: "has space", exp: 5 },
      { ...view, exp: 0 },
      { ...view, exp: -5 },
      { ...view, exp: 1.5 },
      { ...view, exp: "5" },
      { ...view, exp: 2 ** 53 },
      { kind: "view", subject: "link", linkId: "abcdefgh" },
    ]) {
      expect(parseSocketClaims(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(parseSocketClaims(JSON.stringify({ kind: "invite", inviteId: "abcdefgh" }))).toBeNull();
  });

  it("a denied socket gets bye and close 4000, still with a 101", async () => {
    const s = await seed();
    const link = await newLink(s, "view");
    await s.stub.revokeLink(member(AUTHOR), link.id);
    const c = await connect(s, linkClaims(link));
    expect(c.res.status).toBe(101);
    expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await c.closed).code).toBe(WS_CLOSE.bye);

    const gone = artifactStub(env.ARTIFACT, newArtifactId());
    const d = new Client(await gone.fetch(upgrade(linkClaims(link))));
    expect(await d.next()).toEqual({ t: "bye", reason: "deleted" });
    expect((await d.closed).code).toBe(WS_CLOSE.bye);

    const e = await connect(s, ownerClaims(s.author, unixNow() - 5));
    expect(await e.next()).toEqual({ t: "bye", reason: "expired" });
  });
});

describe("WebSocket protocol", () => {
  it("101 with kartka.v1, welcome with snapshot and a working content token", async () => {
    const s = await seed();
    await s.stub.dataWrite(member(AUTHOR), [setOp("tasks/t1", { title: "Bread" })]);
    const link = await newLink(s, "data", "Alice");
    const c = await connect(s, linkClaims(link));
    expect(c.res.status).toBe(101);
    expect(c.res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");

    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error();
    const w = await c.hello();
    expect(w).toMatchObject({ t: "welcome", level: "data", person: "Alice", version: 1, rev: meta.meta.rev, seq: 1 });
    expect(w.docs).toEqual([{ path: "tasks/t1", id: "t1", data: { title: "Bread" }, v: 1, seq: 1 }]);
    expect(w.reset).toBeUndefined();
    expect(w.omitted).toBeUndefined();
    const [exp] = w.ct.split(".");
    expect(w.ctExp).toBe(Number(exp) * 1000);
    expect(await verifyContentToken(env.K_CONTENT, s.id, w.rev, w.ct)).toMatchObject({ kind: "content", rev: w.rev });

    // ct_req gets a fresh token, with the rev it is signed for.
    c.send({ t: "ct_req" });
    const ct = await c.next();
    expect(ct).toMatchObject({ t: "ct", rev: w.rev });
    if (ct.t === "ct") expect(await verifyContentToken(env.K_CONTENT, s.id, ct.rev, ct.ct)).not.toBeNull();

    // Owner sockets show the email's local part.
    const o = await connect(s, ownerClaims(s.author));
    expect(await o.hello()).toMatchObject({ level: "owner", person: "author" });
    c.close();
    o.close();
  });

  it("hello with since sends only changes; an unusable since resets", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    await s.stub.dataWrite(caller, [setOp("a/1", { n: 1 })]);
    await s.stub.dataWrite(caller, [setOp("a/2", { n: 2 })]);
    const c = await connect(s, ownerClaims(s.author));
    const w = await c.hello(1);
    expect(w.docs.map((d) => d.path)).toEqual(["a/2"]);
    expect(w.seq).toBe(2);
    expect(w.reset).toBeUndefined();
    // One hello per socket: the reset case needs a new one.
    const c2 = await connect(s, ownerClaims(s.author));
    const r = await c2.hello(99);
    expect(r.reset).toBe(true);
    expect(r.docs.map((d) => d.path)).toEqual(["a/1", "a/2"]);
    c.close();
    c2.close();
  });

  it("a second hello on the same socket closes it with 4400, so one socket makes one welcome", async () => {
    const s = await seed();
    const c = await connect(s, ownerClaims(s.author));
    await c.hello();
    c.send({ t: "hello" });
    expect((await c.closed).code).toBe(WS_CLOSE.invalid);
  });

  it("nothing is served before hello: sub, write or ct_req first closes with 4400, and pushes skip the socket", async () => {
    const s = await seed();
    await s.stub.dataWrite(member(AUTHOR), [setOp("secret/s1", { pin: "1234" })]);
    const link = await newLink(s, "data", "X");
    const points = await captureOpens(s);
    const quiet = await connect(s, linkClaims(link));
    const writer = await connect(s, ownerClaims(s.author));
    await writer.hello();
    writer.send({ t: "write", rid: 1, ops: [setOp("secret/s2", { pin: "5678" })] });
    expect(await writer.next()).toMatchObject({ t: "ack", rid: 1 });
    // The broadcast skipped the socket that never said hello.
    expect(await quiet.idle()).toEqual([]);
    for (const first of [
      { t: "sub", rid: 1, collection: "secret" },
      { t: "write", rid: 2, wid: "x.2", ops: [setOp("secret/s3", {})] },
      { t: "ct_req" },
      { t: "write", rid: 3, ops: "not ops" },
    ]) {
      const c = await connect(s, linkClaims(link));
      c.send(first);
      expect((await c.closed).code).toBe(WS_CLOSE.invalid);
      expect(await c.idle()).toEqual([]);
    }
    expect((await s.stub.dataGet(member(AUTHOR), "secret/s3")).ok && (await s.stub.dataGet(member(AUTHOR), "secret/s3"))).toMatchObject({ doc: null });
    // Only the socket that said hello was served, yet every accepted socket is in the opens log.
    expect(points.map((p) => p.blobs?.[2])).toEqual([link.id, s.author.mid, link.id, link.id, link.id, link.id]);
    quiet.close();
    writer.close();
  });

  it("write: ack to the sender, changes to the other socket only", async () => {
    const s = await seed();
    const a = await connect(s, linkClaims(await newLink(s, "data", "A")));
    const b = await connect(s, linkClaims(await newLink(s, "view", "B")));
    await a.hello();
    await b.hello();

    a.send({ t: "write", rid: 7, ops: [setOp("tasks/t1", { done: false })] });
    expect(await a.next()).toEqual({ t: "ack", rid: 7, results: [{ path: "tasks/t1", v: 1, seq: 1 }] });
    const ch = await b.next();
    expect(ch).toEqual({
      t: "changes",
      seq: 1,
      docs: [{ path: "tasks/t1", id: "t1", data: { done: false }, v: 1, seq: 1 }],
    });
    expect(await a.idle()).toEqual([]);

    // A conflict carries the current document; nothing is broadcast.
    a.send({ t: "write", rid: 8, ops: [setOp("tasks/t1", { done: true }, 5)] });
    const ack = await a.next();
    expect(ack).toMatchObject({ t: "ack", rid: 8, error: "conflict", path: "tasks/t1", current: { v: 1 } });
    // Stored by person.
    const by = await runInDurableObject(s.raw, (_i, st) => st.storage.sql.exec<{ by: string }>("SELECT by FROM docs").one().by);
    expect(by).toBe("A");
    expect(await b.idle()).toEqual([]);
    a.close();
    b.close();
  });

  it("view level gets forbidden; bad writes with a rid get an ack; sub gets docs", async () => {
    const s = await seed();
    await s.stub.dataWrite(member(AUTHOR), [setOp("big/1", { x: 1 }), setOp("big/sub/2/x", { y: 1 })]);
    const v = await connect(s, linkClaims(await newLink(s, "view")));
    await v.hello();
    v.send({ t: "write", rid: 1, ops: [setOp("a/b", {})] });
    expect(await v.next()).toEqual({ t: "ack", rid: 1, error: "forbidden" });
    v.send({ t: "write", rid: 2, ops: [] });
    expect(await v.next()).toEqual({ t: "ack", rid: 2, error: "invalid" });
    v.send({ t: "sub", rid: 3, collection: "big" });
    expect(await v.next()).toMatchObject({ t: "docs", rid: 3, collection: "big", seq: 1, docs: [{ path: "big/1" }] });
    v.send({ t: "sub", rid: 4, collection: "big/1" });
    expect(await v.next()).toEqual({ t: "docs", rid: 4, collection: "big/1", error: "invalid" });
    v.close();
  });

  it("garbage without a rid closes with 4400", async () => {
    const s = await seed();
    for (const junk of ["not json", JSON.stringify({ t: "nope" }), JSON.stringify({ t: "write", ops: [] })]) {
      const c = await connect(s, ownerClaims(s.author));
      c.send(junk);
      expect((await c.closed).code).toBe(WS_CLOSE.invalid);
    }
  });

  it("more than 20 writes in a second closes with 4429", async () => {
    const s = await seed();
    const c = await connect(s, ownerClaims(s.author));
    await c.hello();
    // Frozen clock: every write lands in the same one-second window.
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    for (let i = 0; i < WRITES_PER_SECOND_MAX + 5; i++) c.send({ t: "write", rid: i, ops: [setOp(`r/d${i}`, { i })] });
    const { code } = await c.closed;
    expect(code).toBe(WS_CLOSE.rateLimited);
    const acks = (await c.idle(0)).filter((m) => m.t === "ack");
    expect(acks).toHaveLength(WRITES_PER_SECOND_MAX);
    const count = await s.stub.dataQuery(member(AUTHOR), { collection: "r" });
    expect(count.ok && count.docs).toHaveLength(WRITES_PER_SECOND_MAX);

    // A new second opens a new window.
    const d = await connect(s, ownerClaims(s.author));
    await d.hello();
    for (let i = 0; i < WRITES_PER_SECOND_MAX; i++) d.send({ t: "write", rid: i, ops: [setOp(`q/d${i}`, { i })] });
    for (let i = 0; i < WRITES_PER_SECOND_MAX; i++) expect((await d.next()).t).toBe("ack");
    ArtifactDO.clock = () => t0 + 1000;
    d.send({ t: "write", rid: 99, ops: [setOp("q/x", {})] });
    expect(await d.next()).toMatchObject({ t: "ack", rid: 99 });
    d.close();
  });

  it("revokeLink sends bye revoked to that link's sockets only", async () => {
    const s = await seed();
    const l1 = await newLink(s, "data", "One");
    const l2 = await newLink(s, "data", "Two");
    const a = await connect(s, linkClaims(l1));
    const a2 = await connect(s, linkClaims(l1));
    const b = await connect(s, linkClaims(l2));
    await Promise.all([a.hello(), a2.hello(), b.hello()]);
    await s.stub.revokeLink(member(AUTHOR), l1.id);
    expect(await a.next()).toEqual({ t: "bye", reason: "revoked" });
    expect(await a2.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await a.closed).code).toBe(WS_CLOSE.bye);
    b.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await b.next()).toMatchObject({ t: "ack", rid: 1 });
    b.close();
  });

  it("trash sends bye deleted to every socket", async () => {
    const s = await seed();
    const a = await connect(s, linkClaims(await newLink(s, "view")));
    const o = await connect(s, ownerClaims(s.author));
    await Promise.all([a.hello(), o.hello()]);
    await s.stub.trash(member(AUTHOR));
    for (const c of [a, o]) {
      expect(await c.next()).toEqual({ t: "bye", reason: "deleted" });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
  });

  it("a link that expires while its socket is open gets bye expired on the next message", async () => {
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "data", "Carol", Date.now() + 60_000)));
    await c.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    c.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await c.next()).toEqual({ t: "bye", reason: "expired" });
    expect((await c.closed).code).toBe(WS_CLOSE.bye);
  });

  it("survives hibernation: attachments keep level, person and identity", async () => {
    const s = await seed();
    const w = await connect(s, linkClaims(await newLink(s, "data", "Writer")));
    const v = await connect(s, linkClaims(await newLink(s, "view", "Viewer")));
    await w.hello();
    await v.hello();

    await evictDurableObject(s.raw);

    w.send({ t: "write", rid: 1, ops: [setOp("h/1", { after: "evict" })] });
    expect(await w.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "h/1", v: 1 }] });
    expect(await v.next()).toMatchObject({ t: "changes", docs: [{ path: "h/1", data: { after: "evict" } }] });
    expect(await w.idle()).toEqual([]);
    v.send({ t: "write", rid: 2, ops: [setOp("h/2", {})] });
    expect(await v.next()).toEqual({ t: "ack", rid: 2, error: "forbidden" });
    // The hello flag survived too: a second hello after the eviction still closes.
    expect(await w.idle()).toEqual([]);
    // Auto-response does not need the object.
    v.send("ping");
    expect(await new Promise((r) => v.ws.addEventListener("message", (e) => r(e.data), { once: true }))).toBe("pong");
    v.send({ t: "hello" });
    expect((await v.closed).code).toBe(WS_CLOSE.invalid);
    w.close();
  });

  it("a snapshot over 512 KB omits whole collections, which sub then loads", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    const big = "x".repeat(200_000);
    for (let i = 0; i < 3; i++) await s.stub.dataWrite(caller, [setOp(`big/d${i}`, { big })]);
    await s.stub.dataWrite(caller, [setOp("small/1", { n: 1 })]);
    const c = await connect(s, ownerClaims(s.author));
    const w = await c.hello();
    expect(w.omitted).toEqual(["big"]);
    expect(w.docs.map((d) => d.path)).toEqual(["small/1"]);
    c.send({ t: "sub", rid: 1, collection: "big" });
    // Several bounded frames, every one but the last marked `more`.
    const frames: ServerMessage[] = [];
    for (;;) {
      const m = await c.next();
      frames.push(m);
      if (m.t !== "docs" || !("more" in m) || m.more !== true) break;
    }
    expect(frames.length).toBe(2);
    const paths = frames.flatMap((f) => (f.t === "docs" && "docs" in f && f.docs ? f.docs.map((d) => d.path) : []));
    expect(paths).toEqual(["big/d0", "big/d1", "big/d2"]);
    for (const f of frames) expect(JSON.stringify(f).length).toBeLessThan(SUB_FRAME_MAX_BYTES + 4096);
    expect(frames.map((f) => f.t === "docs" && "rid" in f && f.rid)).toEqual([1, 1]);
    c.close();
  });

  it("writes one opens event per accepted socket, hello or not, and per data.json, in OPENS_LAYOUT order", async () => {
    const s = await seed();
    const link = await newLink(s, "view", "Bob");
    const gone = await newLink(s, "view", "Old");
    await s.stub.revokeLink(member(AUTHOR), gone.id);
    const points = await captureOpens(s);
    const c = await connect(s, linkClaims(link));
    expect(points).toHaveLength(1);
    await c.hello();
    // A socket that never says hello, and a reconnect, are opens too; a refused socket is not.
    const quiet = await connect(s, linkClaims(link));
    const again = await connect(s, linkClaims(link));
    await again.hello(0);
    const refused = await connect(s, linkClaims(gone));
    expect(await refused.next()).toEqual({ t: "bye", reason: "revoked" });
    await s.stub.dataJson(ownerClaims(s.author) as never, { country: "DE" });
    // A direct open has an empty sixth blob, `from` (4.11 item 10).
    const ws = { indexes: [s.id], blobs: ["ws", "link", link.id, "Bob", "FR", ""], doubles: [1] };
    expect(points).toEqual([ws, ws, ws, { indexes: [s.id], blobs: ["data.json", "member", s.author.mid, "author", "DE", ""], doubles: [1] }]);
    expect(OPENS_LAYOUT.blobs).toEqual(["via", "subject", "id", "person", "country", "from"]);
    for (const x of [c, quiet, again]) x.close();
  });

  it("kartka.v1 is the only subprotocol echoed, never anything from the client", async () => {
    const s = await seed();
    const res = await s.stub.fetch(upgrade(ownerClaims(s.author), { "Sec-WebSocket-Protocol": "kartka.v1, secret-token" }));
    expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
    new Client(res).close();
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("trash alarm", () => {
  async function putObjects(id: ArtifactId, n: number): Promise<string[]> {
    const keys: string[] = [];
    for (let i = 0; i < n; i++) keys.push(`a/${id}/v1-abcdefgh/f${i}.js`);
    keys.push(`f/${id}/${newFileId()}`, `f/${id}/${newFileId()}`);
    await Promise.all(keys.map((k) => env.BUCKET.put(k, "x")));
    return keys;
  }

  it("deletes both R2 prefixes, every member's Space row and all storage; then the artifact is gone", async () => {
    const s = await seed();
    await addEditor(s);
    const keys = await putObjects(s.id, 5);
    const other = await seed();
    const otherKeys = await putObjects(other.id, 1);
    await s.stub.dataWrite(member(AUTHOR), [setOp("d/1", { x: 1 })]);

    const t = await s.stub.trash(member(AUTHOR));
    if (!t.ok) throw new Error();
    // Before it is due, the alarm only re-arms.
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect((await env.BUCKET.list({ prefix: `a/${s.id}/` })).objects).toHaveLength(5);
    await runInDurableObject(s.raw, async (_i, st) => expect(await st.storage.getAlarm()).toBe(t.trashedAt + TRASH_TTL_MS));

    ArtifactDO.clock = () => t.trashedAt + TRASH_TTL_MS + 1;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    for (const prefix of [`a/${s.id}/`, `f/${s.id}/`]) expect((await env.BUCKET.list({ prefix })).objects).toEqual([]);
    for (const k of keys) expect(await env.BUCKET.head(k)).toBeNull();
    for (const k of otherKeys) expect(await env.BUCKET.head(k)).not.toBeNull();
    for (const email of [AUTHOR, EDITOR]) {
      const all = [...(await spaceStub(env.SPACE, email).list()), ...(await spaceStub(env.SPACE, email).list({ trashed: true }))];
      expect(all.find((e) => e.id === s.id)).toBeUndefined();
    }
    await spaceSynced(other.id);
    expect((await spaceStub(env.SPACE, AUTHOR).list()).some((e) => e.id === other.id)).toBe(true);
    const tablesAndRows = (st: DurableObjectState) => ({
      tables: st.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")
        .toArray()
        .map((t) => t.name),
      meta: st.storage.sql.exec<{ k: string }>("SELECT k FROM meta").toArray().map((r) => r.k),
    });
    // Only the `gone` marker is left.
    await runInDurableObject(s.raw, async (_i, st) => {
      expect(tablesAndRows(st)).toEqual({ tables: ["meta"], meta: ["gone"] });
      expect(await st.storage.getAlarm()).toBeNull();
    });
    // Running again is a no-op.
    expect(await runDurableObjectAlarm(s.raw)).toBe(false);
    // The live instance and a fresh one (after eviction) report the artifact as gone and never re-create tables.
    expect(await s.stub.resolveAccess(member(AUTHOR))).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.getMemberByEmail(AUTHOR)).toBeNull();
    await evictDurableObject(s.raw);
    const link = new Client(await s.stub.fetch(upgrade({ kind: "link", linkId: "abcdefgh" as LinkId })));
    expect(await link.next()).toEqual({ t: "bye", reason: "deleted" });
    expect(await s.stub.dataJson({ kind: "link", linkId: "abcdefgh" as LinkId })).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.create({ id: s.id, title: "again", author: AUTHOR, rev: newRevision(1), manifest: manifest() })).toEqual({
      ok: false,
      error: "exists",
    });
    await runInDurableObject(s.raw, async (_i, st) => {
      expect(tablesAndRows(st)).toEqual({ tables: ["meta"], meta: ["gone"] });
    });
  });

  it("a failed purge re-arms its own alarm and keeps the purging marker; restore stays refused; a later run finishes", async () => {
    const s = await seed();
    const keys = await putObjects(s.id, 2);
    const t = await s.stub.trash(member(AUTHOR));
    if (!t.ok) throw new Error();
    // R2 fails on the people's files prefix, after the agent's files are already gone.
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      const holder = i as unknown as { env: Env };
      const real = holder.env.BUCKET;
      holder.env = {
        ...holder.env,
        BUCKET: {
          list: (o: R2ListOptions) => real.list(o),
          delete: async (k: string[]) => {
            if (k.some((x) => x.startsWith("f/"))) throw new Error("R2 503");
            return real.delete(k);
          },
        } as unknown as R2Bucket,
      };
    });
    const due = t.trashedAt + TRASH_TTL_MS + 1;
    const state = () =>
      runInDurableObject(s.raw, async (_i, st) => ({
        alarm: await st.storage.getAlarm(),
        purging: st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'purging'").toArray()[0]?.v ?? null,
      }));
    ArtifactDO.clock = () => due;
    // Not thrown to the runtime (whose retries give out): the run re-armed itself before the first delete.
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect(await state()).toEqual({ alarm: due + PURGE_RETRY_MS, purging: String(due) });
    expect(await env.BUCKET.head(keys[0]!)).toBeNull();
    expect(await env.BUCKET.head(keys.at(-1)!)).not.toBeNull();
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: false, error: "trashed" });
    // Even with a clock that says "not due yet" (skew), the persisted purge marker refuses it.
    ArtifactDO.clock = () => t.trashedAt + 1;
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: false, error: "trashed" });

    // Still failing an hour later: armed again, and the marker keeps the first start.
    ArtifactDO.clock = () => due + PURGE_RETRY_MS;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect(await state()).toEqual({ alarm: due + 2 * PURGE_RETRY_MS, purging: String(due) });

    // R2 recovers: the armed alarm finishes the purge, and nothing stays armed.
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      (i as unknown as { env: Env }).env = env;
    });
    ArtifactDO.clock = () => due + 2 * PURGE_RETRY_MS;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    for (const k of keys) expect(await env.BUCKET.head(k)).toBeNull();
    expect(await s.stub.getMeta(member(AUTHOR))).toEqual({ ok: false, error: "not_found" });
    expect((await state()).alarm).toBeNull();
    expect(await runDurableObjectAlarm(s.raw)).toBe(false);
  });

  it("deletes more objects than one R2 batch", async () => {
    const s = await seed();
    await putObjects(s.id, 1005);
    const t = await s.stub.trash(member(AUTHOR));
    if (!t.ok) throw new Error();
    ArtifactDO.clock = () => t.trashedAt + TRASH_TTL_MS;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect((await env.BUCKET.list({ prefix: `a/${s.id}/` })).objects).toEqual([]);
  });

  it("a restore before the alarm cancels it", async () => {
    const s = await seed();
    const keys = await putObjects(s.id, 2);
    await s.stub.trash(member(AUTHOR));
    await s.stub.restore(member(AUTHOR));
    ArtifactDO.clock = () => Date.now() + TRASH_TTL_MS * 2;
    expect(await runDurableObjectAlarm(s.raw)).toBe(false);
    for (const k of keys) expect(await env.BUCKET.head(k)).not.toBeNull();
    expect((await s.stub.getMeta(member(AUTHOR))).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Review fixes: replay, expiry on push, per-socket limits, the daily row budget, paged reads.

describe("write replay after a lost ack (wid)", () => {
  it("a replayed write does not resurrect a document another client deleted, nor undo its update", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "A");
    const a1 = await connect(s, linkClaims(link));
    const b = await connect(s, linkClaims(await newLink(s, "data", "B")));
    await Promise.all([a1.hello(), b.hello()]);
    a1.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("t/x", { v: "A" })] });
    a1.send({ t: "write", rid: 2, wid: "tabA.2", ops: [setOp("t/z", { title: "Bread" })] });
    await a1.next();
    await a1.next();
    a1.close(); // both acks "lost"
    await b.next();
    await b.next();
    b.send({ t: "write", rid: 1, wid: "tabB.1", ops: [{ op: "delete", path: "t/x" }] });
    b.send({ t: "write", rid: 2, wid: "tabB.2", ops: [{ op: "update", path: "t/z", data: { done: true } }] });
    expect((await b.next()).t).toBe("ack");
    expect((await b.next()).t).toBe("ack");

    const a2 = await connect(s, linkClaims(link));
    await a2.hello(0);
    a2.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("t/x", { v: "A" })] });
    expect(await a2.next()).toEqual({ t: "ack", rid: 1, results: [{ path: "t/x", v: 2, seq: 3 }], replayed: true });
    a2.send({ t: "write", rid: 2, wid: "tabA.2", ops: [setOp("t/z", { title: "Bread" })] });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 2, replayed: true });
    expect((await s.stub.dataGet(member(AUTHOR), "t/x")).ok && (await s.stub.dataGet(member(AUTHOR), "t/x"))).toMatchObject({ doc: null });
    const z = await s.stub.dataGet(member(AUTHOR), "t/z");
    expect(z.ok && z.doc?.data).toEqual({ title: "Bread", done: true });
    // A replay changes nothing, so nobody gets `changes`.
    expect(await b.idle()).toEqual([]);
    a2.close();
    b.close();
  });

  it("a replay is recognised after many writes to the same document by another tab", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "A");
    const a1 = await connect(s, linkClaims(link));
    const b = await connect(s, linkClaims(await newLink(s, "data", "B")));
    await Promise.all([a1.hello(), b.hello()]);
    a1.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { title: "A", body: "A" })] });
    a1.send({ t: "write", rid: 2, wid: "tabA.2", ops: [{ op: "update", path: "notes/n1", data: { title: "A2" } }] });
    await a1.next();
    await a1.next();
    a1.close(); // both acks "lost"
    await b.next();
    await b.next();
    // Twelve edits by B: more than any fixed number of remembered write ids would cover.
    for (let i = 1; i <= 12; i++) {
      b.send({ t: "write", rid: i, wid: `tabB.${i}`, ops: [{ op: "update", path: "notes/n1", data: { title: `B${i}`, body: `B${i}` } }] });
      expect(await b.next()).toMatchObject({ t: "ack", rid: i });
    }
    const a2 = await connect(s, linkClaims(link));
    await a2.hello(2);
    a2.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { title: "A", body: "A" })] });
    a2.send({ t: "write", rid: 2, wid: "tabA.2", ops: [{ op: "update", path: "notes/n1", data: { title: "A2" } }] });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 1, replayed: true });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 2, replayed: true });
    const n1 = await s.stub.dataGet(member(AUTHOR), "notes/n1");
    expect(n1.ok && n1.doc?.data).toEqual({ title: "B12", body: "B12" });
    expect(await b.idle()).toEqual([]);
    a2.close();
    b.close();
  });

  it("an applied conditional write replays as success, not conflict; a bad wid is invalid", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    const a1 = await connect(s, linkClaims(link));
    await a1.hello();
    a1.send({ t: "write", rid: 7, wid: "t.7", ops: [setOp("t/y", { n: 1 }, 0)] });
    await a1.next();
    a1.close();
    const a2 = await connect(s, linkClaims(link));
    await a2.hello(0);
    a2.send({ t: "write", rid: 7, wid: "t.7", ops: [setOp("t/y", { n: 1 }, 0)] });
    expect(await a2.next()).toEqual({ t: "ack", rid: 7, results: [{ path: "t/y", v: 1, seq: 1 }], replayed: true });
    // Not `<client>.<n>` with a canonical safe integer n.
    for (const wid of ["has space", "t.07", "t:x.1", "t.x", ".1", "t.9007199254740992", `${"a".repeat(64)}.1`]) {
      a2.send({ t: "write", rid: 8, wid, ops: [setOp("t/q", {})] });
      expect(await a2.next()).toEqual({ t: "ack", rid: 8, error: "invalid" });
    }
    a2.close();
  });
});

// Behaviour only: the `docs.w` format belongs to store.test.ts.
describe("MCP write ids (writeId)", () => {
  it("a retry replays with the current versions: not a conflict, and a delete in between stays deleted", async () => {
    const s = await seed();
    const me = member(AUTHOR);
    const b = await connect(s, linkClaims(await newLink(s, "data", "B")));
    await b.hello();
    const create = [setOp("t/p", { n: 1 }, 0)];
    expect(await s.stub.dataWrite(me, create, { writeId: "run-0001.1" })).toMatchObject({ ok: true, replayed: false });
    expect(await b.next()).toMatchObject({ t: "changes" });
    b.send({ t: "write", rid: 1, wid: "tabB.1", ops: [{ op: "delete", path: "t/p" }] });
    expect(await b.next()).toMatchObject({ t: "ack", rid: 1 });
    expect(await s.stub.dataWrite(me, create, { writeId: "run-0001.1" })).toEqual({
      ok: true,
      results: [{ path: "t/p", v: 2, seq: 2 }],
      changed: [],
      seq: 2,
      replayed: true,
    });
    expect(await s.stub.dataGet(me, "t/p")).toMatchObject({ ok: true, doc: null });
    // A conditional update that was applied replays instead of conflicting on its old ifVersion.
    await s.stub.dataWrite(me, [setOp("t/q", { n: 1 }, 0)], { writeId: "run-0001.2" });
    const upd = [setOp("t/q", { n: 2 }, 1)];
    expect(await s.stub.dataWrite(me, upd, { writeId: "run-0001.3" })).toMatchObject({ ok: true, replayed: false });
    expect(await s.stub.dataWrite(me, upd, { writeId: "run-0001.3" })).toMatchObject({ ok: true, replayed: true });
    // Exact match: a lower n on a row this client wrote at a higher n is a new write (parallel calls land in any
    // order), checked like any other; a higher one too.
    expect(await s.stub.dataWrite(me, [setOp("t/q", { n: 9 }, 2)], { writeId: "run-0001.2" })).toMatchObject({ ok: true, replayed: false });
    expect(await s.stub.dataWrite(me, [setOp("t/q", { n: 3 }, 3)], { writeId: "run-0001.4" })).toMatchObject({ ok: true, replayed: false });
    expect(await s.stub.dataWrite(me, [setOp("t/q", { n: 9 }, 2)], { writeId: "run-0001.2" })).toMatchObject({ ok: false, error: "conflict" });
    expect(await b.idle()).toMatchObject([{ t: "changes" }, { t: "changes" }, { t: "changes" }, { t: "changes" }]);
    b.close();
  });

  it("namespaced by caller: one client string never replays across socket and MCP, two members, or member and link", async () => {
    const s = await seed();
    await addEditor(s);
    const link = await newLink(s, "data", "Carol");
    const tab = await connect(s, linkClaims(link));
    await tab.hello();
    // Socket first, then MCP with the same string.
    tab.send({ t: "write", rid: 1, wid: "same-0001.5", ops: [setOp("t/a", { by: "tab" })] });
    expect(await tab.next()).toMatchObject({ t: "ack", rid: 1 });
    expect(await s.stub.dataWrite(member(AUTHOR), [setOp("t/a", { by: "mcp" }, 1)], { writeId: "same-0001.5" })).toMatchObject({
      ok: true,
      replayed: false,
    });
    expect(await tab.next()).toMatchObject({ t: "changes" });
    // MCP first, then the socket.
    await s.stub.dataWrite(member(AUTHOR), [setOp("t/b", { by: "mcp" }, 0)], { writeId: "same-0002.1" });
    expect(await tab.next()).toMatchObject({ t: "changes" });
    tab.send({ t: "write", rid: 2, wid: "same-0002.1", ops: [setOp("t/b", { by: "tab" })] });
    expect(await tab.next()).toEqual({ t: "ack", rid: 2, results: [{ path: "t/b", v: 2, seq: 4 }] });
    // Author and editor.
    await s.stub.dataWrite(member(AUTHOR), [setOp("t/c", { by: "author" }, 0)], { writeId: "same-0003.1" });
    expect(await s.stub.dataWrite(member(EDITOR), [setOp("t/c", { by: "editor" }, 1)], { writeId: "same-0003.1" })).toMatchObject({
      ok: true,
      replayed: false,
    });
    // A link caller and a member.
    await s.stub.dataWrite(linkClaims(link), [setOp("t/d", { by: "link" }, 0)], { writeId: "same-0004.1" });
    expect(await s.stub.dataWrite(member(AUTHOR), [setOp("t/d", { by: "author" }, 1)], { writeId: "same-0004.1" })).toMatchObject({
      ok: true,
      replayed: false,
    });
    // Each caller kept its own mark: every one of these resends is still a replay.
    const resends: [Caller, string, WriteOp, string][] = [
      [member(AUTHOR), "t/a", setOp("t/a", { by: "mcp" }, 1), "same-0001.5"],
      [member(AUTHOR), "t/c", setOp("t/c", { by: "author" }, 0), "same-0003.1"],
      [member(EDITOR), "t/c", setOp("t/c", { by: "editor" }, 1), "same-0003.1"],
      [linkClaims(link), "t/d", setOp("t/d", { by: "link" }, 0), "same-0004.1"],
      [member(AUTHOR), "t/d", setOp("t/d", { by: "author" }, 1), "same-0004.1"],
    ];
    for (const [caller, path, op, writeId] of resends) {
      expect(await s.stub.dataWrite(caller, [op], { writeId }), `${path} ${writeId}`).toMatchObject({ ok: true, replayed: true });
    }
    await tab.idle();
    tab.send({ t: "write", rid: 3, wid: "same-0001.5", ops: [setOp("t/a", { by: "tab" })] });
    expect(await tab.next()).toMatchObject({ t: "ack", rid: 3, replayed: true });
    tab.close();
  });

  it("an agent takes one mark slot: a tab's resend is still recognised after ten agent writes to the same document", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "A");
    const a1 = await connect(s, linkClaims(link));
    await a1.hello();
    a1.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { by: "A" })] });
    await a1.next();
    a1.close(); // ack "lost"
    for (let n = 1; n <= 10; n++) {
      const r = await s.stub.dataWrite(member(AUTHOR), [setOp("notes/n1", { by: `agent ${n}` }, n)], { writeId: `agent-01.${n}` });
      expect(r).toMatchObject({ ok: true, replayed: false });
    }
    const a2 = await connect(s, linkClaims(link));
    await a2.hello(0);
    a2.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { by: "A" })] });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 1, replayed: true });
    const n1 = await s.stub.dataGet(member(AUTHOR), "notes/n1");
    expect(n1.ok && n1.doc).toMatchObject({ v: 11, data: { by: "agent 10" } });
    a2.close();
  });
});

describe("expiry on push", () => {
  it("an idle socket of an expired link gets bye expired instead of the next changes or reload", async () => {
    const s = await seed();
    const exp = Date.now() + 60_000;
    const c = await connect(s, linkClaims(await newLink(s, "view", "Temp", exp)));
    const d = await connect(s, linkClaims(await newLink(s, "view", "Temp2", exp)));
    await Promise.all([c.hello(), d.hello()]);
    ArtifactDO.clock = () => exp + 3_600_000;
    await s.stub.dataWrite(member(AUTHOR), [setOp("secret/x", { salary: 100 })]);
    expect(await c.next()).toEqual({ t: "bye", reason: "expired" });
    expect((await c.closed).code).toBe(WS_CLOSE.bye);
    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error();
    await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: newRevision(2), manifest: manifest() });
    expect(await d.next()).toEqual({ t: "bye", reason: "expired" });
  });
});

describe("per-socket limits", () => {
  it("writes carrying more than OPS_PER_SECOND_MAX ops in a second close with 4429", async () => {
    const s = await seed();
    const c = await connect(s, ownerClaims(s.author));
    await c.hello();
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const full = (k: number): WriteOp[] => Array.from({ length: OPS_PER_WRITE_MAX }, (_, i) => setOp(`o/w${k}d${i}`, { i }));
    const writes = Math.floor(OPS_PER_SECOND_MAX / OPS_PER_WRITE_MAX);
    for (let k = 0; k <= writes; k++) c.send({ t: "write", rid: k, ops: full(k) });
    expect((await c.closed).code).toBe(WS_CLOSE.rateLimited);
    const acks = (await c.idle(0)).filter((m) => m.t === "ack");
    expect(acks).toHaveLength(writes);
  });

  it("sub beyond SUBS_PER_SECOND_MAX gets rate_limited without closing; ct_req is answered once per interval", async () => {
    const s = await seed();
    const c = await connect(s, ownerClaims(s.author));
    await c.hello();
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    for (let i = 0; i <= SUBS_PER_SECOND_MAX; i++) c.send({ t: "sub", rid: i, collection: `c${i}` });
    const replies: ServerMessage[] = [];
    for (let i = 0; i <= SUBS_PER_SECOND_MAX; i++) replies.push(await c.next());
    expect(replies.slice(0, SUBS_PER_SECOND_MAX).every((m) => m.t === "docs" && !("error" in m && m.error))).toBe(true);
    expect(replies[SUBS_PER_SECOND_MAX]).toEqual({ t: "docs", rid: SUBS_PER_SECOND_MAX, collection: `c${SUBS_PER_SECOND_MAX}`, error: "rate_limited" });

    for (let i = 0; i < 5; i++) c.send({ t: "ct_req" });
    expect((await c.next()).t).toBe("ct");
    expect(await c.idle()).toEqual([]);
    ArtifactDO.clock = () => t0 + CT_REQ_INTERVAL_MS;
    c.send({ t: "ct_req" });
    expect((await c.next()).t).toBe("ct");
    c.close();
  });
});

describe("daily page budget: rows, upload bytes and files", () => {
  async function fill(s: Seeded, c: Client, rows: number, prefix: string): Promise<void> {
    // Spread over many one-second windows so the per-socket limits never trip.
    let t = Date.now();
    let rid = 1000;
    for (let done = 0; done < rows; ) {
      const n = Math.min(OPS_PER_WRITE_MAX, rows - done);
      ArtifactDO.clock = () => t;
      c.send({ t: "write", rid: rid++, ops: Array.from({ length: n }, (_, i) => setOp(`${prefix}/d${done + i}`, {})) });
      expect(await c.next()).toMatchObject({ t: "ack" });
      done += n;
      t += 1000;
    }
    void s;
  }

  /** A stored count for today, as if pages had written `n` rows already (a day's worth through a socket takes minutes). */
  function storePageRows(s: Seeded, n: number): Promise<void> {
    return runInDurableObject(s.raw, (_i, st) => {
      const v = JSON.stringify({ d: Math.floor(Date.now() / (24 * 60 * 60 * 1000)), n });
      st.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('page_rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", v);
    });
  }

  it("refuses page writes past ROWS_PER_DAY_MAX with rate_limited; the count survives eviction and reconnects", async () => {
    expect(ROWS_PER_DAY_MAX).toBe(1_000_000);
    const s = await seed();
    const link = await newLink(s, "data");
    // Before the first page write, which loads the count.
    await storePageRows(s, ROWS_PER_DAY_MAX - 90);
    const c = await connect(s, linkClaims(link));
    await c.hello();
    await fill(s, c, 30, "a");
    // Unflushed rows live in the attachment: an eviction keeps them.
    await evictDurableObject(s.raw);
    await fill(s, c, 30, "b");
    c.close();
    // After an eviction this close completes only at the runtime's close timeout (about 10 s).
    await c.closed;
    // The closing socket persisted its share; a fresh instance and a new socket start from the same count.
    await evictDurableObject(s.raw).catch(() => {}); // fine if it already hibernated with no sockets left
    const d = await connect(s, linkClaims(link));
    await d.hello();
    await fill(s, d, 30, "c");
    d.send({ t: "write", rid: 1, ops: [setOp("z/over", {})] });
    expect(await d.next()).toEqual({ t: "ack", rid: 1, error: "rate_limited" });
    // MCP writes by the owner's agent are not limited by it.
    expect((await s.stub.dataWrite(member(AUTHOR), [setOp("z/agent", {})])).ok).toBe(true);
    expect((await d.next()).t).toBe("changes");
    // A new UTC day starts again.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    d.send({ t: "write", rid: 2, ops: [setOp("z/tomorrow", {})] });
    expect(await d.next()).toMatchObject({ t: "ack", rid: 2, results: [{ path: "z/tomorrow" }] });
    d.close();
  }, 30_000);

  it("writes the count to meta once per BUDGET_FLUSH_ROWS page rows (0.1% of the ceiling), not once per write", async () => {
    expect(BUDGET_FLUSH_ROWS).toBe(ROWS_PER_DAY_MAX / 1000);
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "data")));
    await c.hello();
    const pageRows = () =>
      runInDurableObject(s.raw, (_i, st) => st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'page_rows'").toArray()[0]?.v ?? null);
    await fill(s, c, BUDGET_FLUSH_ROWS - 1, "a");
    expect(await pageRows()).toBeNull();
    await fill(s, c, 1, "b");
    expect(JSON.parse((await pageRows()) ?? "null")).toMatchObject({ n: BUDGET_FLUSH_ROWS });
    c.close();
  }, 60_000);

  const MiB = 1024 * 1024;
  const file = (size: number) => ({ id: newFileId(), name: "f", type: "application/octet-stream", size });

  it("refuses uploads past UPLOAD_BYTES_PER_DAY_MAX before writing a row; the count is read back from the files rows", async () => {
    expect(UPLOAD_BYTES_PER_DAY_MAX).toBe(1024 * MiB);
    const s = await seed();
    const link = linkClaims(await newLink(s, "data"));
    for (let i = 0; i < 40; i++) expect((await s.stub.recordFile(link, file(FILE_MAX_BYTES))).ok).toBe(true);
    // An eviction forgets nothing and nothing was flushed: the next load sums today's files rows.
    await evictDurableObject(s.raw);
    const meta = await runInDurableObject(s.raw, (_i, st) => st.storage.sql.exec("SELECT v FROM meta WHERE k = 'page_rows'").toArray());
    expect(meta).toEqual([]);
    expect(await s.stub.recordFile(link, file(24 * MiB + 1))).toEqual({ ok: false, error: "rate_limited" });
    const last = file(24 * MiB);
    expect((await s.stub.recordFile(link, last)).ok).toBe(true); // exactly the ceiling
    const refused = file(1);
    expect(await s.stub.recordFile(link, refused)).toEqual({ ok: false, error: "rate_limited" });
    expect(await s.stub.getFile(member(AUTHOR), refused.id)).toEqual({ ok: false, error: "not_found" });
    // canUpload sees the same ceiling: one more byte today is refused before any body is read.
    expect(await s.stub.canUpload(link, 1)).toEqual({ ok: false, error: "rate_limited" });
    // An upload whose R2 put failed gives its bytes back.
    expect((await s.stub.forgetFile(link, last.id)).ok).toBe(true);
    expect((await s.stub.recordFile(link, file(1))).ok).toBe(true);
    // A new UTC day starts again.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    expect(await s.stub.canUpload(link, FILE_MAX_BYTES)).toEqual({ ok: true });
    expect((await s.stub.recordFile(link, file(FILE_MAX_BYTES))).ok).toBe(true);
  });

  it("refuses uploads past UPLOAD_FILES_PER_DAY_MAX files, however small; forgetFile gives the slot back", async () => {
    expect(UPLOAD_FILES_PER_DAY_MAX).toBe(10_000);
    const s = await seed();
    const link = linkClaims(await newLink(s, "data"));
    // The DO counts today's files rows: seed all but one directly, then evict so the next upload loads them.
    await runInDurableObject(s.raw, (_i, st) => {
      for (let i = 0; i < UPLOAD_FILES_PER_DAY_MAX - 1; i++) {
        st.storage.sql.exec("INSERT INTO files (id, name, type, size, by, at) VALUES (?, 'f', 'application/octet-stream', 1, 'seed', ?)", newFileId(), Date.now());
      }
    });
    await evictDurableObject(s.raw);
    const last = file(1);
    expect((await s.stub.recordFile(link, last)).ok).toBe(true); // exactly the ceiling
    const refused = file(1);
    expect(await s.stub.recordFile(link, refused)).toEqual({ ok: false, error: "rate_limited" });
    expect(await s.stub.getFile(member(AUTHOR), refused.id)).toEqual({ ok: false, error: "not_found" });
    // An upload whose R2 put failed gives its slot back, and only that one.
    expect((await s.stub.forgetFile(link, last.id)).ok).toBe(true);
    expect((await s.stub.recordFile(link, file(1))).ok).toBe(true);
    expect(await s.stub.recordFile(link, file(1))).toEqual({ ok: false, error: "rate_limited" });
    // A new UTC day starts again.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    expect((await s.stub.recordFile(link, file(1))).ok).toBe(true);
  });

  /** Commits the next version with `uploaded`, as publish.ts does after copying agent uploads (9.3 step 5). */
  async function commitUploaded(s: Seeded, uploaded: unknown) {
    const before = await s.stub.getMeta(member(AUTHOR));
    if (!before.ok) throw new Error(before.error);
    const v = before.meta.version;
    return s.stub.commitVersion(member(AUTHOR), { baseVersion: v, rev: newRevision(v + 1), manifest: manifest(), uploaded } as never);
  }

  const agentUploads = (s: Seeded) =>
    runInDurableObject(s.raw, (_i, st) => {
      const v = st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'agent_uploads'").toArray()[0]?.v;
      return v === undefined ? null : (JSON.parse(v) as unknown);
    });
  const today = () => Math.floor(Date.now() / (24 * 60 * 60 * 1000));

  it("agent uploads in a commit count toward the day's bytes together with people's uploads (agent_uploads)", async () => {
    const s = await seed();
    const link = linkClaims(await newLink(s, "data"));
    for (let i = 0; i < 39; i++) expect((await s.stub.recordFile(link, file(FILE_MAX_BYTES))).ok).toBe(true);
    // 975 MiB from people, 25 MiB from the agent: 1000 MiB.
    expect((await commitUploaded(s, { files: 1, bytes: FILE_MAX_BYTES })).ok).toBe(true);
    expect(await agentUploads(s)).toEqual({ d: today(), n: 1, b: FILE_MAX_BYTES });
    // 24 MiB + 1 more would pass 1 GiB: refused, nothing changes.
    expect(await commitUploaded(s, { files: 1, bytes: 24 * MiB + 1 })).toEqual({ ok: false, error: "rate_limited" });
    const meta = await s.stub.getMeta(member(AUTHOR));
    expect(meta.ok && meta.meta.version).toBe(2);
    expect(await agentUploads(s)).toEqual({ d: today(), n: 1, b: FILE_MAX_BYTES });
    // People see the agent's bytes too: 24 MiB fits exactly, one more byte does not.
    expect((await s.stub.recordFile(link, file(24 * MiB))).ok).toBe(true);
    expect(await s.stub.recordFile(link, file(1))).toEqual({ ok: false, error: "rate_limited" });
    // A fresh instance reads the same count back from the files rows plus agent_uploads.
    await evictDurableObject(s.raw);
    expect(await s.stub.recordFile(link, file(1))).toEqual({ ok: false, error: "rate_limited" });
    expect(await commitUploaded(s, { files: 1, bytes: 1 })).toEqual({ ok: false, error: "rate_limited" });
    // A commit without uploads is not limited, and writes no agent_uploads.
    expect((await commitUploaded(s, undefined)).ok).toBe(true);
    expect((await commitUploaded(s, { files: 0, bytes: 0 })).ok).toBe(true);
    // A new UTC day starts again, and its row replaces the old day's.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    expect((await commitUploaded(s, { files: 2, bytes: 10 })).ok).toBe(true);
    expect(await agentUploads(s)).toEqual({ d: today() + 1, n: 2, b: 10 });
  });

  it("agent uploads count toward the day's files; agent_uploads of another day is ignored", async () => {
    const s = await seed();
    await runInDurableObject(s.raw, (_i, st) => {
      for (let i = 0; i < UPLOAD_FILES_PER_DAY_MAX - 3; i++) {
        st.storage.sql.exec("INSERT INTO files (id, name, type, size, by, at) VALUES (?, 'f', 'application/octet-stream', 1, 'seed', ?)", newFileId(), Date.now());
      }
      // Yesterday's agent uploads would fill the day; they do not count today.
      const yesterday = JSON.stringify({ d: today() - 1, n: 5000, b: 1024 * MiB });
      st.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('agent_uploads', ?)", yesterday);
    });
    await evictDurableObject(s.raw);
    expect(await commitUploaded(s, { files: 4, bytes: 4 })).toEqual({ ok: false, error: "rate_limited" });
    expect((await commitUploaded(s, { files: 2, bytes: 2 })).ok).toBe(true);
    expect(await agentUploads(s)).toEqual({ d: today(), n: 2, b: 2 });
    expect((await commitUploaded(s, { files: 1, bytes: 1 })).ok).toBe(true);
    expect(await commitUploaded(s, { files: 1, bytes: 1 })).toEqual({ ok: false, error: "rate_limited" });
    expect(await s.stub.recordFile(linkClaims(await newLink(s, "data")), file(1))).toEqual({ ok: false, error: "rate_limited" });
  });

  it("create counts uploaded files too; a malformed uploaded count is invalid", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const base = { id, title: "Up", author: AUTHOR, rev: newRevision(1), manifest: manifest() };
    for (const bad of [{ files: -1, bytes: 0 }, { files: 1 }, { files: 1.5, bytes: 1 }, { files: 101, bytes: 1 }, { files: 1, bytes: VERSION_MAX_BYTES + 1 }, 7]) {
      expect(await stub.create({ ...base, uploaded: bad } as never), JSON.stringify(bad)).toEqual({ ok: false, error: "invalid" });
    }
    expect((await stub.create({ ...base, uploaded: { files: 3, bytes: 3 * MiB } })).ok).toBe(true);
    const raw = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    const v = await runInDurableObject(raw, (_i, st) => st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'agent_uploads'").one().v);
    expect(JSON.parse(v)).toEqual({ d: today(), n: 3, b: 3 * MiB });
    const s: Seeded = { id, stub, raw, author: (await stub.getMemberByEmail(AUTHOR)) as MemberRow };
    expect(await commitUploaded(s, { files: 1, bytes: "1" })).toEqual({ ok: false, error: "invalid" });
  });

  it("an upload is one row of ROWS_PER_DAY_MAX, so tiny files cannot dodge the ceiling", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    await storePageRows(s, ROWS_PER_DAY_MAX - 2);
    const c = await connect(s, linkClaims(link));
    await c.hello();
    expect((await s.stub.recordFile(linkClaims(link), file(1))).ok).toBe(true);
    c.send({ t: "write", rid: 1, ops: [setOp("a/1", {})] });
    expect(await c.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "a/1" }] });
    expect(await s.stub.recordFile(linkClaims(link), file(1))).toEqual({ ok: false, error: "rate_limited" });
    c.send({ t: "write", rid: 2, ops: [setOp("a/2", {})] });
    expect(await c.next()).toEqual({ t: "ack", rid: 2, error: "rate_limited" });
    c.close();
  });
});

describe("paged reads", () => {
  it("dataQuery: pages stay under maxBytes and continue with a cursor; bad cursors and since + orderBy are invalid", async () => {
    const s = await seed();
    const big = "x".repeat(250_000);
    for (let i = 0; i < 12; i++) await s.stub.dataWrite(member(AUTHOR), [setOp(`big/d${String(i).padStart(2, "0")}`, { big })]);
    const read = async (opts: { since?: number; maxBytes?: number }) => {
      const pages = [];
      let cursor: ReadCursor | undefined;
      do {
        const p = await s.stub.dataQuery(member(AUTHOR), { collection: "big" }, { ...opts, ...(cursor !== undefined ? { cursor } : {}) });
        if (!p.ok) throw new Error(p.error);
        const max = Math.max(opts.maxBytes ?? READ_PAGE_MAX_BYTES, READ_PAGE_MIN_BYTES);
        expect(JSON.stringify(p.docs).length).toBeLessThanOrEqual(max);
        pages.push(p);
        cursor = p.next;
      } while (cursor !== undefined);
      return pages;
    };
    const full = await read({});
    expect(full.length).toBeGreaterThan(1);
    const ids = Array.from({ length: 12 }, (_, i) => `big/d${String(i).padStart(2, "0")}`);
    expect(full.flatMap((p) => p.docs.map((d) => d.path))).toEqual(ids);
    // The change feed pages the same way; a small page turns every document into a stub.
    const feed = await read({ since: 0, maxBytes: 8192 });
    expect(feed.flatMap((p) => p.docs.map((d) => d.path))).toEqual(ids);
    expect(feed.flatMap((p) => p.docs).every((d) => "truncated" in d && d.size > 250_000)).toBe(true);
    // maxBytes is clamped to READ_PAGE_MIN_BYTES.
    expect((await read({ maxBytes: 1 })).length).toBeGreaterThan(0);

    const bad: [unknown, Record<string, unknown>][] = [
      [{ by: "path", path: "other/d01" }, { collection: "big" }],
      [{ by: "path", path: "big/d01" }, { collection: "big", orderBy: { field: "big", dir: "asc" } }],
      [{ by: "seq", seq: 0, path: "big/d01" }, { collection: "big" }],
      [{ by: "order", missing: false, rank: 9, value: 1, cut: false, path: "big/d01", seq: 1 }, { collection: "big", orderBy: { field: "big", dir: "asc" } }],
      [{ by: "path", path: "big/d01", extra: 1 }, { collection: "big" }],
    ];
    for (const [cursor, query] of bad) {
      expect(await s.stub.dataQuery(member(AUTHOR), query as never, { cursor: cursor as ReadCursor })).toEqual({ ok: false, error: "invalid" });
    }
    expect(await s.stub.dataQuery(member(AUTHOR), { collection: "big", orderBy: { field: "big", dir: "asc" } }, { since: 0 })).toEqual({
      ok: false,
      error: "invalid",
    });
  });

  it("dataJson pages a full read and a feed with after, cut by bytes anywhere, inside one write too", async () => {
    const s = await seed();
    const big = "x".repeat(250_000);
    const p = Array.from({ length: 10 }, (_, i) => `p/d${i}`);
    const q = Array.from({ length: 10 }, (_, i) => `q/e${i}`);
    for (const path of p) await s.stub.dataWrite(member(AUTHOR), [setOp(path, { big })]); // seq 1..10
    // One write of 2.5 MB: more than one body holds.
    await s.stub.dataWrite(member(AUTHOR), q.map((path) => setOp(path, { big }))); // seq 11
    const view = linkClaims(await newLink(s, "view")) as never;
    const walk = async (opts: DataJsonOptions): Promise<DataJson[]> => {
      const bodies: DataJson[] = [];
      let next = opts;
      for (;;) {
        const r = await s.stub.dataJson(view, next);
        if (!r.ok) throw new Error(r.error);
        expect(r.body.docs.reduce((n, d) => n + JSON.stringify(d).length + 1, 0)).toBeLessThanOrEqual(READ_PAGE_MAX_BYTES);
        bodies.push(r.body);
        if (r.body.more !== true) return bodies;
        // The documented continuation: `after`, and in a feed (not a reset, which is a full read) this body's seq.
        const feed = next.since !== undefined && r.body.reset !== true;
        next = { ...(opts.collection !== undefined ? { collection: opts.collection } : {}), after: r.body.after, ...(feed ? { since: r.body.seq } : {}) };
      }
    };
    const paths = (bodies: DataJson[]) => bodies.flatMap((b) => b.docs.map((d) => d.path));
    const full = await walk({});
    expect(full.length).toBeGreaterThan(2);
    expect(paths(full)).toEqual([...p, ...q]);
    expect(full.every((b) => b.seq === 11 && b.reset === undefined)).toBe(true);
    const one = await walk({ collection: "q" });
    expect(paths(one)).toEqual(q);
    const feed = await walk({ since: 9 });
    expect(paths(feed)).toEqual(["p/d9", ...q]);
    // The first body ends inside write 11: its seq names that write, the last body has the current seq.
    expect(feed[0]).toMatchObject({ seq: 11, more: true });
    expect(feed.at(-1)).toMatchObject({ seq: 11 });
    expect(feed.at(-1)?.more).toBeUndefined();
    // A since the store cannot serve resets to a full read, which goes on by path like any other.
    const reset = await walk({ since: 99 });
    expect(reset[0]).toMatchObject({ reset: true, more: true });
    expect(paths(reset)).toEqual([...p, ...q]);
    // A since unusable for the cursor's write, or a cursor outside the collection, is refused.
    expect(await s.stub.dataJson(view, { since: 0, after: "p/d1" })).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.dataJson(view, { collection: "p", after: "q/e1" })).toEqual({ ok: false, error: "invalid" });
  });
});

describe("forgetFile", () => {
  it("drops only the caller's own row", async () => {
    const s = await seed();
    const a = await newLink(s, "data", "A");
    const b = await newLink(s, "data", "B");
    const id = newFileId();
    expect((await s.stub.recordFile(linkClaims(a), { id, name: "x.png", type: "image/png", size: 1 })).ok).toBe(true);
    expect(await s.stub.forgetFile(linkClaims(b), id)).toEqual({ ok: true });
    expect((await s.stub.getFile(member(AUTHOR), id)).ok).toBe(true);
    expect(await s.stub.forgetFile(linkClaims(a), id)).toEqual({ ok: true });
    expect(await s.stub.getFile(member(AUTHOR), id)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.forgetFile(linkClaims(await newLink(s, "view")), id)).toEqual({ ok: false, error: "forbidden" });
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("view sessions (4.7)", () => {
  const file = (size = 10) => ({ id: newFileId(), name: "photo.webp", type: "image/webp", size });

  it("resolve exactly as their link or member, after their own exp", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    expect(await s.stub.resolveAccess(viewLink(data))).toMatchObject({
      ok: true,
      level: "data",
      person: "Carol",
      subject: { kind: "link", linkId: data.id },
    });
    expect(await s.stub.resolveAccess(viewMember(s.author))).toMatchObject({
      ok: true,
      level: "owner",
      person: "author",
      subject: { kind: "member", mid: s.author.mid, email: AUTHOR, role: "author" },
    });
    // The session's own exp comes first, whatever the row says.
    expect(await s.stub.resolveAccess(viewLink(data, unixNow() - 1))).toEqual({ ok: false, error: "expired" });
    expect(await s.stub.resolveAccess(viewMember(s.author, unixNow() - 1))).toEqual({ ok: false, error: "expired" });
    // Then the row: an unknown link, a member who is not there (as for an owner token).
    const later = unixNow() + 60;
    expect(await s.stub.resolveAccess({ kind: "view", subject: "link", linkId: "zzzzzzzz" as LinkId, exp: later })).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await s.stub.resolveAccess({ kind: "view", subject: "member", mid: "nomember" as MemberId, exp: later })).toEqual({
      ok: false,
      error: "revoked",
    });
    // A link that expired while its session is still valid.
    const soon = await newLink(s, "view", "Bob", Date.now() + 60_000);
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await s.stub.resolveAccess(viewLink(soon, unixNow() + 600))).toEqual({ ok: false, error: "expired" });
    ArtifactDO.clock = () => Date.now();
    await s.stub.revokeLink(member(AUTHOR), data.id);
    expect(await s.stub.resolveAccess(viewLink(data))).toEqual({ ok: false, error: "revoked" });
    // A removed member's session: revoked, like their owner token.
    const editor = await addEditor(s);
    expect((await s.stub.resolveAccess(viewMember(editor))).ok).toBe(true);
    await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(await s.stub.resolveAccess(viewMember(editor))).toEqual({ ok: false, error: "revoked" });
  });

  it("a view socket gets welcome at its link's or member's level and person, and logs its open with via chat", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view", "Bob");
    const points = await captureOpens(s);
    const d = await connect(s, viewLink(data));
    expect(d.res.status).toBe(101);
    expect(d.res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
    expect(await d.hello()).toMatchObject({ level: "data", person: "Carol" });
    const v = await connect(s, viewLink(view));
    expect(await v.hello()).toMatchObject({ level: "view", person: "Bob" });
    const o = await connect(s, viewMember(s.author));
    const welcome = await o.hello();
    expect(welcome).toMatchObject({ level: "owner", person: "author" });
    // The content token works like any socket's.
    expect(await verifyContentToken(env.K_CONTENT, s.id, welcome.rev, welcome.ct)).not.toBeNull();

    // Live both ways at the subject's level.
    d.send({ t: "write", rid: 1, ops: [setOp("t/1", { a: 1 })] });
    expect(await d.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "t/1", v: 1 }] });
    expect(await o.next()).toMatchObject({ t: "changes", docs: [{ path: "t/1", data: { a: 1 } }] });
    expect(await v.next()).toMatchObject({ t: "changes", docs: [{ path: "t/1" }] });
    v.send({ t: "write", rid: 1, ops: [setOp("t/2", {})] });
    expect(await v.next()).toEqual({ t: "ack", rid: 1, error: "forbidden" });

    const chat = (subject: string, id: string, person: string) => ({ indexes: [s.id], blobs: ["chat", subject, id, person, "FR", ""], doubles: [1] });
    expect(points).toEqual([chat("link", data.id, "Carol"), chat("link", view.id, "Bob"), chat("member", s.author.mid, "author")]);
    for (const c of [d, v, o]) c.close();
  });

  it("a new publication reloads every view socket of the artifact with the new rev and a token for it", async () => {
    const s = await seed();
    const link = await newLink(s, "view", "Bob");
    // Two cards of one conversation (an older one too) and a tab by link: all move to the new rev.
    const cards = [await connect(s, viewLink(link)), await connect(s, viewMember(s.author)), await connect(s, viewMember(s.author))];
    const tab = await connect(s, linkClaims(link));
    for (const c of [...cards, tab]) await c.hello();
    const rev = newRevision(2);
    const r = await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev, manifest: manifest() });
    expect(r.ok).toBe(true);
    for (const c of [...cards, tab]) {
      const reload = await c.next();
      expect(reload).toEqual({ t: "reload", version: 2, rev, ct: expect.any(String), ctExp: expect.any(Number) });
      if (reload.t === "reload") expect(await verifyContentToken(env.K_CONTENT, s.id, rev, reload.ct)).not.toBeNull();
      c.close();
    }
  });

  it("an open view socket outlives its session's exp, like an owner token's socket", async () => {
    const s = await seed();
    const c = await connect(s, viewMember(s.author, unixNow() + 60));
    await c.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    c.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await c.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "x/1", v: 1 }] });
    c.close();
  });

  it("bye expired for a past exp and for an expired link; refused sockets log nothing", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "Carol", Date.now() + 60_000);
    const points = await captureOpens(s);
    for (const claims of [viewLink(link, unixNow() - 1), viewMember(s.author, unixNow() - 1)]) {
      const c = await connect(s, claims);
      expect(c.res.status).toBe(101);
      expect(await c.next()).toEqual({ t: "bye", reason: "expired" });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
    expect(points).toEqual([]);
    // The link's expiry rides in the attachment, as for a link token's socket.
    const open = await connect(s, viewLink(link));
    await open.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    open.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await open.next()).toEqual({ t: "bye", reason: "expired" });
    expect((await open.closed).code).toBe(WS_CLOSE.bye);
  });

  it("bye revoked when the link is revoked or the member removed, open sockets too (by their tag)", async () => {
    const s = await seed();
    const link = await newLink(s, "view", "Bob");
    const editor = await addEditor(s);
    const l = await connect(s, viewLink(link));
    const e = await connect(s, viewMember(editor));
    const a = await connect(s, viewMember(s.author));
    await Promise.all([l.hello(), e.hello(), a.hello()]);

    await s.stub.revokeLink(member(AUTHOR), link.id);
    expect(await l.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await l.closed).code).toBe(WS_CLOSE.bye);
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await e.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await e.closed).code).toBe(WS_CLOSE.bye);
    expect(await a.idle()).toEqual([]);

    // A new session for either is refused at once.
    for (const claims of [viewLink(link), viewMember(editor)]) {
      const c = await connect(s, claims);
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
    a.close();
  });

  it("bye deleted on trash, for open view sockets and new ones; resolve answers trashed", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    const l = await connect(s, viewLink(link));
    const m = await connect(s, viewMember(s.author));
    await Promise.all([l.hello(), m.hello()]);
    await s.stub.trash(member(AUTHOR));
    for (const c of [l, m]) {
      expect(await c.next()).toEqual({ t: "bye", reason: "deleted" });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
    for (const claims of [viewLink(link), viewMember(s.author)]) {
      const c = await connect(s, claims);
      expect(await c.next()).toEqual({ t: "bye", reason: "deleted" });
      expect(await s.stub.resolveAccess(claims)).toEqual({ ok: false, error: "trashed" });
    }
  });

  it("uploads: recordFile and forgetFile take view sessions at their subject's level", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view", "Bob");
    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error("getMeta");
    const f = file();
    expect(await s.stub.recordFile(viewLink(data), f)).toEqual({ ok: true, file: { ...f, by: "Carol", at: expect.any(Number) }, rev: meta.meta.rev });
    const g = file();
    expect(await s.stub.recordFile(viewMember(s.author), g)).toMatchObject({ ok: true, file: { id: g.id, by: AUTHOR } });
    expect(await s.stub.recordFile(viewLink(view), file())).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.recordFile(viewLink(data, unixNow() - 1), file())).toEqual({ ok: false, error: "expired" });
    // forgetFile: only the same person's row, at data level.
    expect(await s.stub.forgetFile(viewLink(view), f.id)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.forgetFile(viewLink(data), f.id)).toEqual({ ok: true });
    expect(await s.stub.getFile(member(AUTHOR), f.id)).toEqual({ ok: false, error: "not_found" });
    expect((await s.stub.getFile(member(AUTHOR), g.id)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("agentView (ARCHITECTURE 9.10 step 7)", () => {
  /** The head fields of `s` as the DO answers them. */
  async function headOf(s: Seeded): Promise<Omit<AgentView, "level" | "person">> {
    const m = await s.stub.getMeta(member(AUTHOR));
    if (!m.ok) throw new Error(m.error);
    return { id: s.id, title: m.meta.title, version: m.meta.version, rev: m.meta.rev, updatedAt: m.meta.updatedAt };
  }

  it("levels and person: a link's person, null for an owner token and a member; head has no data", async () => {
    const s = await seed("Shopping");
    const head = await headOf(s);
    const view = await newLink(s, "view", "Alice");
    const data = await newLink(s, "data", "Carol");
    const cases: [unknown, AgentView["level"], string | null][] = [
      [linkClaims(view), "view", "Alice"],
      [linkClaims(data), "data", "Carol"],
      [ownerClaims(s.author), "owner", null],
      [member(AUTHOR), "owner", null],
    ];
    for (const [caller, level, person] of cases) {
      const r = await s.stub.agentView(caller as never, { head: true });
      expect(r, level).toEqual({ ok: true, body: { ...head, level, person } });
      const full = await s.stub.agentView(caller as never);
      expect(full.ok && full.body).toMatchObject({ ...head, level, person, data: { docs: [], counts: {} } });
    }
  });

  it("refuses as dataJson does: revoked, expired, removed, trashed for every caller; view sessions and others", async () => {
    const s = await seed();
    const view = await newLink(s, "view");
    const soon = await newLink(s, "data", "Carol", Date.now() + 60_000);
    const editor = await addEditor(s);
    const no = (error: string) => ({ ok: false, error });

    await s.stub.revokeLink(member(AUTHOR), view.id);
    expect(await s.stub.agentView(linkClaims(view) as never)).toEqual(no("revoked"));
    expect(await s.stub.agentView(linkClaims(view) as never, { head: true })).toEqual(no("revoked"));
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await s.stub.agentView(linkClaims(soon) as never)).toEqual(no("expired"));
    ArtifactDO.clock = () => Date.now();
    expect(await s.stub.agentView(ownerClaims(s.author, unixNow() - 1) as never)).toEqual(no("expired"));
    await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(await s.stub.agentView(ownerClaims(editor) as never)).toEqual(no("revoked"));
    expect(await s.stub.agentView(member(EDITOR))).toEqual(no("not_found"));
    expect(await s.stub.agentView({ kind: "link", linkId: "zzzzzzzz" as LinkId })).toEqual(no("not_found"));

    // A view session never gets a text view (4.7); any other kind of caller is invalid.
    expect(await s.stub.agentView(viewMember(s.author) as never)).toEqual(no("not_found"));
    for (const caller of [{ kind: "content", rev: "r" }, { kind: "nobody" }, null, "link"]) {
      expect(await s.stub.agentView(caller as never), JSON.stringify(caller)).toEqual(no("invalid"));
    }
    // No artifact at all.
    expect(await artifactStub(env.ARTIFACT, newArtifactId()).agentView(member(AUTHOR))).toEqual(no("not_found"));

    // The trash is refused for owner tokens and members too, unlike getMeta.
    const data = await newLink(s, "data", "Dan");
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    for (const caller of [linkClaims(data), ownerClaims(s.author), member(AUTHOR)]) {
      expect(await s.stub.agentView(caller as never)).toEqual(no("trashed"));
      expect(await s.stub.agentView(caller as never, { head: true })).toEqual(no("trashed"));
    }
  });

  it("refuses bad options: head with after, an after that is not a document path, a head or noOpen that is not true", async () => {
    const s = await seed();
    const caller = ownerClaims(s.author) as never;
    const bad: unknown[] = [
      { head: true, after: "a/1" },
      { after: "a" },
      { after: "a/1/b" },
      { after: 5 },
      { head: false },
      { head: "yes" },
      { noOpen: false },
      { noOpen: 1 },
      "head",
      [],
    ];
    for (const opts of bad) expect(await s.stub.agentView(caller, opts as never), JSON.stringify(opts)).toEqual({ ok: false, error: "invalid" });
  });

  it("pages every live document in path order under AGENT_VIEW_MAX_BYTES; a large one is a stub; counts on every page", async () => {
    const s = await seed();
    const text = "n".repeat(5000);
    const notes = Array.from({ length: 30 }, (_, i) => `notes/n${String(i).padStart(2, "0")}`);
    await s.stub.dataWrite(member(AUTHOR), notes.map((p) => setOp(p, { text })));
    await s.stub.dataWrite(member(AUTHOR), [setOp("big/b1", { blob: "b".repeat(100_000) }), setOp("a/1", { x: 1 }), setOp("a/2", { x: 2 })]);
    await s.stub.dataWrite(member(AUTHOR), [setOp("a/3", { x: 3 })]);
    await s.stub.dataWrite(member(AUTHOR), [{ op: "delete", path: "a/3", ifVersion: 1 }]);
    const view = linkClaims(await newLink(s, "view")) as never;

    const pages: NonNullable<AgentView["data"]>[] = [];
    let after: string | undefined;
    do {
      const r = await s.stub.agentView(view, after === undefined ? { country: "DE" } : { after, country: "DE" });
      if (!r.ok) throw new Error(r.error);
      const d = r.body.data;
      if (d === undefined) throw new Error("no data");
      expect(d.docs.reduce((n, x) => n + JSON.stringify(x).length + 1, 0)).toBeLessThanOrEqual(AGENT_VIEW_MAX_BYTES);
      expect(d.counts).toEqual({ a: 2, big: 1, notes: 30 });
      expect(d.countsCut).toBeUndefined();
      expect(d.seq).toBe(4);
      if (d.more === true) expect(d.after).toBe(d.docs.at(-1)?.path);
      else expect(d.after).toBeUndefined();
      pages.push(d);
      after = d.more === true ? d.after : undefined;
    } while (after !== undefined);

    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flatMap((p) => p.docs.map((d) => d.path))).toEqual(["a/1", "a/2", "big/b1", ...notes]);
    const stub = pages.flatMap((p) => p.docs).find((d) => d.path === "big/b1");
    expect(stub).toMatchObject({ path: "big/b1", v: 1, truncated: true });
    expect(stub !== undefined && "size" in stub && stub.size).toBeGreaterThan(100_000);
    expect(pages[0]?.docs[0]).toMatchObject({ path: "a/1", id: "1", data: { x: 1 }, v: 1 });
  });

  it("a member (the publish orphan check) gets the same documents and no counts pass", async () => {
    const s = await seed();
    await s.stub.dataWrite(member(AUTHOR), [setOp("a/1", { x: 1 }), setOp("a/2", { x: 2 }), setOp("b/1", { y: 1 })]);
    const link = await s.stub.agentView(linkClaims(await newLink(s, "view")) as never);
    const own = await s.stub.agentView(member(AUTHOR));
    if (!link.ok || !own.ok) throw new Error("agentView");
    expect(link.body.data?.counts).toEqual({ a: 2, b: 1 });
    expect(own.body.data).toEqual({ ...link.body.data, counts: {} });
  });

  it("logs one open via agent for a link or owner token without head, after and noOpen; data pages, head and members log none", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "Bob");
    await s.stub.dataWrite(member(AUTHOR), [setOp("a/1", {}), setOp("a/2", {})]);
    const points = await captureOpens(s);
    expect((await s.stub.agentView(linkClaims(link) as never, { country: "FR" })).ok).toBe(true);
    expect((await s.stub.agentView(ownerClaims(s.author) as never, { country: "DE" })).ok).toBe(true);
    const quiet = [
      { head: true as const },
      { after: "a/1" },
      { after: "a/1", country: "FR" },
      { noOpen: true as const },
      { noOpen: true as const, country: "FR" },
      { after: "a/1", noOpen: true as const },
    ];
    for (const opts of quiet) {
      expect((await s.stub.agentView(linkClaims(link) as never, opts)).ok).toBe(true);
    }
    expect((await s.stub.agentView(member(AUTHOR), { country: "DE" })).ok).toBe(true);
    expect((await s.stub.agentView(member(AUTHOR), { head: true })).ok).toBe(true);
    // A refused caller logs nothing either.
    await s.stub.revokeLink(member(AUTHOR), link.id);
    expect((await s.stub.agentView(linkClaims(link) as never)).ok).toBe(false);
    expect(points).toEqual([
      { indexes: [s.id], blobs: ["agent", "link", link.id, "Bob", "FR", ""], doubles: [1] },
      { indexes: [s.id], blobs: ["agent", "member", s.author.mid, "author", "DE", ""], doubles: [1] },
    ]);
  });

  it("head reads no documents; a full view makes one page and one counts pass with the caps; a cut is countsCut", async () => {
    const calls: string[] = [];
    const base = ArtifactDO.storeFactory;
    ArtifactDO.storeFactory = (storage, clock) => {
      const store = new DocStore(storage, clock);
      const page = store.page.bind(store);
      const counts = store.counts.bind(store);
      store.page = ((query, opts) => {
        calls.push(`page ${JSON.stringify(query)} ${JSON.stringify(opts)}`);
        return page(query, opts);
      }) as DocStore["page"];
      store.counts = (rows, collections) => {
        calls.push(`counts ${rows} ${collections}`);
        return counts(2, collections);
      };
      return store;
    };
    try {
      const s = await seed();
      await s.stub.dataWrite(member(AUTHOR), [setOp("a/1", {}), setOp("a/2", {}), setOp("b/1", {})]);
      calls.length = 0;
      expect((await s.stub.agentView(ownerClaims(s.author) as never, { head: true })).ok).toBe(true);
      expect(calls).toEqual([]);
      const r = await s.stub.agentView(ownerClaims(s.author) as never);
      expect(r.ok && r.body.data).toMatchObject({ counts: { a: 2 }, countsCut: true });
      expect(r.ok && r.body.data?.docs.map((d) => d.path)).toEqual(["a/1", "a/2", "b/1"]);
      expect(calls).toEqual([`page null {"maxBytes":${AGENT_VIEW_MAX_BYTES}}`, `counts ${AGENT_VIEW_COUNT_ROWS_MAX} ${AGENT_VIEW_COUNTS_MAX}`]);
      calls.length = 0;
      await s.stub.agentView(ownerClaims(s.author) as never, { after: "a/1" });
      expect(calls[0]).toBe(`page null {"maxBytes":${AGENT_VIEW_MAX_BYTES},"cursor":{"by":"path","path":"a/1"}}`);
    } finally {
      ArtifactDO.storeFactory = base;
    }
  });
});

describe("links between cards: the meta keys links and reach (ARCHITECTURE 4.11 items 2 and 3)", () => {
  const B = "r7m2k9q4x1ba" as ArtifactId;
  const C = "c0c0c0c0c0c0" as ArtifactId;
  const KEYS = ["links", "reach"];
  /** A stored `links` value: each edge with its voucher. */
  const edges = (...pairs: [ArtifactId, string | null][]) => JSON.stringify(pairs);

  /** The two keys as stored. */
  async function linkRows(s: Seeded): Promise<Record<string, string>> {
    return runInDurableObject(s.raw, (_i, st) =>
      Object.fromEntries(
        st.storage.sql
          .exec<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k IN ('links', 'reach')")
          .toArray()
          .map((r) => [r.k, r.v]),
      ),
    );
  }

  /**
   * One commit inside the DO, the writes of the two keys that it made (`INSERT <key>` or `DELETE <key>`), and the
   * edges that it answers the caller vouches for.
   */
  async function commitWrites(
    s: Seeded,
    caller: Caller,
    input: Record<string, unknown>,
  ): Promise<{ ok: boolean; writes: string[]; vouched?: ArtifactId[] }> {
    return runInDurableObject(s.raw, async (i: ArtifactDO, st) => {
      const spy = vi.spyOn(st.storage.sql, "exec");
      try {
        const r = await i.commitVersion(caller, input as never);
        const writes: string[] = [];
        for (const [query, ...args] of spy.mock.calls) {
          const m = /^(INSERT INTO|DELETE FROM) meta/.exec(query);
          if (m && KEYS.includes(String(args[0]))) writes.push(`${m[1] === "DELETE FROM" ? "DELETE" : "INSERT"} ${String(args[0])}`);
        }
        return r.ok ? { ok: true, writes, vouched: r.vouched } : { ok: false, writes };
      } finally {
        spy.mockRestore();
      }
    });
  }

  const next = async (s: Seeded): Promise<{ baseVersion: number; rev: Revision; manifest: Manifest }> => {
    const m = await s.stub.getMeta(member(AUTHOR));
    if (!m.ok) throw new Error(m.error);
    return { baseVersion: m.meta.version, rev: newRevision(m.meta.version + 1), manifest: manifest() };
  };

  it("create writes the edges with the author as voucher, and the reach; getMeta and agentView read them", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const r = await stub.create({ id, title: "List", author: AUTHOR, rev: newRevision(1), manifest: manifest(), links: [B, C], reach: "view" });
    if (!r.ok) throw new Error(r.error);
    expect(r.meta.reach).toBe("view");
    const s: Seeded = { id, stub, raw: env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), author: r.member };
    expect(await linkRows(s)).toEqual({ links: edges([B, AUTHOR], [C, AUTHOR]), reach: "view" });
    const link = await newLink(s, "view");
    for (const opts of [undefined, { head: true as const }]) {
      const v = await stub.agentView(linkClaims(link) as never, opts);
      if (!v.ok) throw new Error(v.error);
      // The ids only: a voucher never reaches a view.
      expect(v.body.links).toEqual([B, C]);
    }
  });

  it("no edges and no reach: no row; agentView has no links; getMeta's reach is null", async () => {
    const s = await seed();
    expect(await linkRows(s)).toEqual({});
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.reach).toBe(null);
    const v = await s.stub.agentView(member(AUTHOR));
    expect(v.ok && v.body).not.toHaveProperty("links");
  });

  it("a commit writes each key only when it changes; an absent reach keeps it, null deletes it, absent links clears them", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: [B], reach: "data" })).toEqual({
      ok: true,
      writes: ["INSERT links", "INSERT reach"],
      vouched: [B],
    });
    // The same edges, no reach: nothing to write, and the reach stays.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: [B] })).toEqual({ ok: true, writes: [], vouched: [B] });
    expect(await linkRows(s)).toEqual({ links: edges([B, AUTHOR]), reach: "data" });
    // Another member publishes through an owner token: the edge it adds is its own; the kept edge stays the author's.
    expect(await commitWrites(s, ownerClaims(editor), { ...(await next(s)), links: [C, B], reach: "data" })).toEqual({
      ok: true,
      writes: ["INSERT links"],
      vouched: [C],
    });
    expect(await linkRows(s)).toEqual({ links: edges([C, EDITOR], [B, AUTHOR]), reach: "data" });
    // reach null: not reachable; absent links: no edges. Edges never outlive their version.
    expect(await commitWrites(s, member(EDITOR), { ...(await next(s)), reach: null })).toEqual({
      ok: true,
      writes: ["DELETE links", "DELETE reach"],
      vouched: [],
    });
    expect(await linkRows(s)).toEqual({});
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.reach).toBe(null);
    expect(await commitWrites(s, member(EDITOR), { ...(await next(s)), links: [], reach: null })).toEqual({ ok: true, writes: [], vouched: [] });
    // An edge that was dropped and comes back is new again: the member who adds it vouches for it.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: [B] })).toMatchObject({ ok: true, vouched: [B] });
    expect(await linkRows(s)).toEqual({ links: edges([B, AUTHOR]) });
    // A refused commit writes nothing.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), baseVersion: 1, links: [B], reach: "view" })).toMatchObject({
      ok: false,
      writes: [],
    });
  });

  it("refuses bad edges and a bad reach as invalid, on create and on commit", async () => {
    const s = await seed();
    const bad: Record<string, unknown>[] = [
      { links: [s.id] },
      { links: [B, B] },
      { links: ["R7M2K9Q4X1BA"] },
      { links: [B, 12] },
      { links: "r7m2k9q4x1ba" },
      { links: Array.from({ length: 101 }, (_, i) => `t${String(i).padStart(11, "0")}`) },
      { reach: "owner" },
      { reach: "" },
      { reach: 1 },
    ];
    for (const extra of bad) {
      expect(await s.stub.commitVersion(member(AUTHOR), { ...(await next(s)), ...extra } as never), JSON.stringify(extra)).toEqual({
        ok: false,
        error: "invalid",
      });
      const id = newArtifactId();
      const self = extra["links"] !== undefined && (extra["links"] as unknown[])[0] === s.id ? { links: [id] } : extra;
      const created = await artifactStub(env.ARTIFACT, id).create({ id, title: "T", author: AUTHOR, rev: newRevision(1), manifest: manifest(), ...self } as never);
      expect(created, JSON.stringify(self)).toEqual({ ok: false, error: "invalid" });
    }
    // At most 100 distinct ids pass.
    const hundred = Array.from({ length: 100 }, (_, i) => `t${String(i).padStart(11, "0")}`);
    expect((await s.stub.commitVersion(member(AUTHOR), { ...(await next(s)), links: hundred } as never)).ok).toBe(true);
  });

  it("an edge added when the old list was full gets no voucher: the old version may have held it past the limit", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const junk = Array.from({ length: 100 }, (_, i) => `j${String(i).padStart(11, "0")}` as ArtifactId);
    // The editor's version holds 100 ids and then B: the scan keeps the first 100 only.
    expect(await commitWrites(s, ownerClaims(editor), { ...(await next(s)), links: junk })).toMatchObject({ ok: true, vouched: junk });
    // The author drops one of them: B moves into the list, but nobody vouches for it.
    const shifted = [...junk.slice(1), B];
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: shifted })).toMatchObject({ ok: true, vouched: [] });
    const stored = JSON.parse((await linkRows(s))["links"] as string) as [string, string | null][];
    expect(stored.at(-1)).toEqual([B, null]);
    expect(stored.slice(0, 99).every(([, by]) => by === EDITOR)).toBe(true);
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toEqual({ ok: false, error: "not_found" });
    // A version under the limit, then B again: now it is new for certain, and the author vouches for it.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: junk.slice(1) })).toMatchObject({ ok: true, vouched: [] });
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: shifted })).toMatchObject({ ok: true, vouched: [B] });
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toMatchObject({ ok: true, vouch: { publisher: AUTHOR } });
  });

  it("a card from before the deploy has no keys: no edges, not reachable", async () => {
    const s = await seed();
    await runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec("DELETE FROM meta WHERE k IN ('links', 'reach')");
    });
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.reach).toBe(null);
    const v = await s.stub.agentView(member(AUTHOR), { head: true });
    expect(v.ok && v.body).not.toHaveProperty("links");
    // A broken links row counts as no edges.
    await runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('links', '{')");
    });
    const w = await s.stub.agentView(member(AUTHOR), { head: true });
    expect(w.ok && w.body).not.toHaveProperty("links");
    // Ids without vouchers (the first build's form) count as no edges either: nobody vouches for them.
    await runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec("UPDATE meta SET v = ? WHERE k = 'links'", JSON.stringify([B]));
    });
    const x = await s.stub.agentView(member(AUTHOR), { head: true });
    expect(x.ok && x.body).not.toHaveProperty("links");
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toEqual({ ok: false, error: "not_found" });
  });
});

// ---------------------------------------------------------------------------------------------------------
// Links between cards: follow access (ARCHITECTURE 4.11 items 5 to 10; MODULES 15.4)

describe("links between cards: vouch, follow access, follow sockets, cuts and the fan-out (4.11)", () => {
  const OWNER2 = "owner2@example.com";

  /** A card with the edges and the opt-in that a publish sends. */
  async function card(opts: { author?: string; links?: ArtifactId[]; reach?: Reach | null } = {}): Promise<Seeded> {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const r = await stub.create({
      id,
      title: "Card",
      author: opts.author ?? AUTHOR,
      rev: newRevision(1),
      manifest: manifest(),
      ...(opts.links !== undefined ? { links: opts.links } : {}),
      ...(opts.reach !== undefined ? { reach: opts.reach } : {}),
    });
    if (!r.ok) throw new Error(`card: ${r.error}`);
    return { id, stub, raw: env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), author: r.member };
  }

  /** The next commit input of `s` (as `caller`, whose access reads the meta). */
  async function nextOf(s: Seeded, extra: Record<string, unknown> = {}, by: Caller = member(AUTHOR)): Promise<never> {
    const m = await s.stub.getMeta(by);
    if (!m.ok) throw new Error(m.error);
    return { baseVersion: m.meta.version, rev: newRevision(m.meta.version + 1), manifest: manifest(), ...extra } as never;
  }

  /** What the Worker sends B after A vouched (shell/follow.ts). Throws when A refuses. */
  async function vouched(a: Seeded, root: SocketClaims, b: ArtifactId): Promise<FollowClaims> {
    const r = await a.stub.vouch(root as never, b);
    if (!r.ok) throw new Error(`vouch: ${r.error}`);
    return { kind: "follow", from: a.id, ...r.vouch };
  }

  /** B with `reach`; A, by the same author, links to B; a link of A at `level`. */
  async function pair(reach: Reach | null = "view", level: "view" | "data" = "data") {
    const b = await card({ reach });
    const a = await card({ links: [b.id] });
    const link = await newLink(a, level, "Alice");
    return { a, b, link };
  }

  async function follow(b: Seeded, claims: unknown): Promise<Client> {
    return new Client(await b.stub.fetch(upgrade(claims)));
  }

  /** The tags and attachment of every socket of `s` that has `tag`. */
  async function sockets(s: Seeded, tag?: string): Promise<{ tags: string[]; att: unknown }[]> {
    return runInDurableObject(s.raw, (_i, st) =>
      st.getWebSockets(tag).map((ws) => ({ tags: st.getTags(ws), att: ws.deserializeAttachment() as unknown })),
    );
  }

  /** Replaces the ARTIFACT namespace that `s`'s instance fans out through; `fail` calls throw first. */
  async function spyFanOut(s: Seeded, fail = 0): Promise<{ calls: [string, FollowCut][]; done: () => Promise<void> }> {
    const calls: [string, FollowCut][] = [];
    let failures = fail;
    let restore = (): void => {};
    await runInDurableObject(s.raw, (i: ArtifactDO) => {
      const e = (i as unknown as { env: { ARTIFACT: unknown } }).env;
      const real = e.ARTIFACT;
      e.ARTIFACT = {
        idFromName: (name: string) => ({ name }),
        get: (id: { name: string }) => ({
          followCut: async (cut: FollowCut) => {
            calls.push([id.name, cut]);
            if (failures-- > 0) throw new Error("down");
          },
        }),
      };
      restore = () => {
        e.ARTIFACT = real;
      };
    });
    // Waits for the fan-out that waitUntil runs, then puts the real namespace back.
    const done = async (): Promise<void> => {
      await runInDurableObject(s.raw, async (i: ArtifactDO) => {
        await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
      });
      restore();
    };
    return { calls, done };
  }

  /** Waits for the real fan-out of `s` to land. */
  async function settled(s: Seeded): Promise<void> {
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
    });
  }

  describe("vouch (step 4)", () => {
    it("answers for a link root and an owner root: who the root is, and who vouches for the edge", async () => {
      const { a, b, link } = await pair();
      const until = Date.now() + 3_600_000;
      const timed = await newLink(a, "view", "Bob", until);
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({
        ok: true,
        vouch: { root: "link", rootId: link.id, level: "data", person: "Alice", publisher: AUTHOR, member: null, until: null },
      });
      expect(await a.stub.vouch(linkClaims(timed) as never, b.id)).toMatchObject({ ok: true, vouch: { level: "view", until } });
      expect(await a.stub.vouch(ownerClaims(a.author) as never, b.id)).toEqual({
        ok: true,
        vouch: { root: "member", rootId: a.author.mid, level: "owner", person: "author", publisher: AUTHOR, member: AUTHOR, until: null },
      });
    });

    it("refuses with not_found for every reason", async () => {
      const { a, b, link } = await pair();
      const no = { ok: false, error: "not_found" };
      const c = await card({ reach: "view" });
      const revoked = await newLink(a, "data", "Rev");
      await a.stub.revokeLink(member(AUTHOR), revoked.id);
      const expiring = await newLink(a, "data", "Exp", Date.now() + 60_000);
      const editor = await addEditor(a);
      const editorRoot = ownerClaims(editor);
      await a.stub.removeMember(member(AUTHOR), EDITOR);
      const cases: [string, unknown, unknown][] = [
        ["a revoked link", linkClaims(revoked), b.id],
        ["an owner token past its exp", ownerClaims(a.author, unixNow() - 1), b.id],
        ["a removed member's owner token", editorRoot, b.id],
        ["a card that is not an edge", linkClaims(link), c.id],
        ["A itself", linkClaims(link), a.id],
        ["a bad id", linkClaims(link), "NOTANID"],
        ["a view session as root", viewLink(link), b.id],
        ["a follow as root", { kind: "follow" }, b.id],
        ["junk", null, b.id],
      ];
      for (const [why, root, to] of cases) expect(await a.stub.vouch(root as never, to as never), why).toEqual(no);
      ArtifactDO.clock = () => Date.now() + 120_000;
      expect(await a.stub.vouch(linkClaims(expiring) as never, b.id), "an expired link").toEqual(no);
      ArtifactDO.clock = () => Date.now();
      // A in the trash.
      await a.stub.trash(member(AUTHOR));
      expect(await a.stub.vouch(linkClaims(link) as never, b.id), "a trashed A").toEqual(no);
    });

    it("refuses when the edge's voucher left A, and for a card from before the deploy (no links key)", async () => {
      const b = await card({ reach: "view" });
      const a = await card();
      const link = await newLink(a, "data");
      // Before the deploy: no edges, so nothing is vouched for, whatever A's page says.
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({ ok: false, error: "not_found" });
      // An editor publishes the edge, then leaves: the edge has no voucher who is a member.
      await addEditor(a);
      expect((await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [b.id] }, member(EDITOR)))).ok).toBe(true);
      expect((await a.stub.vouch(linkClaims(link) as never, b.id)).ok).toBe(true);
      await a.stub.removeMember(member(EDITOR), EDITOR);
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({ ok: false, error: "not_found" });
    });

    it("the voucher is the member who added the edge, never a later committer (4.11 item 13)", async () => {
      // The author's card P opted in; an editor of A who is no member of P adds an edge to it.
      const p = await card({ reach: "view" });
      const q = await card({ reach: "view" });
      const a = await card();
      await addEditor(a);
      const link = await newLink(a, "data");
      expect((await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [p.id] }, member(EDITOR)))).ok).toBe(true);
      // The author's later commit keeps P and adds Q: P stays the editor's, Q is the author's.
      const r = await a.stub.commitVersion(member(AUTHOR), await nextOf(a, { links: [p.id, q.id] }));
      expect(r.ok && r.vouched).toEqual([q.id]);
      const toP = await vouched(a, linkClaims(link), p.id);
      expect(toP.publisher).toBe(EDITOR);
      expect(await p.stub.dataJson(toP)).toEqual({ ok: false, error: "not_found" });
      const toQ = await vouched(a, linkClaims(link), q.id);
      expect(toQ.publisher).toBe(AUTHOR);
      expect((await q.stub.dataJson(toQ)).ok).toBe(true);
      // The author removes the editor: the edge P has no voucher who is a member, and no later commit takes it over.
      await a.stub.removeMember(member(AUTHOR), EDITOR);
      expect(await a.stub.vouch(linkClaims(link) as never, p.id)).toEqual({ ok: false, error: "not_found" });
      expect((await a.stub.commitVersion(member(AUTHOR), await nextOf(a, { links: [p.id, q.id] }))).ok).toBe(true);
      expect(await a.stub.vouch(linkClaims(link) as never, p.id)).toEqual({ ok: false, error: "not_found" });
    });
  });

  describe("follow access on B (step 5)", () => {
    it("needs B's reach; the level is the lower of the root's level and the reach", async () => {
      const levels: [Reach | null, "view" | "data", string | null][] = [
        [null, "data", null],
        ["view", "data", "view"],
        ["view", "view", "view"],
        ["data", "data", "data"],
        ["data", "view", "view"],
      ];
      for (const [reach, level, want] of levels) {
        const { a, b, link } = await pair(reach, level);
        const claims = await vouched(a, linkClaims(link), b.id);
        const r = await b.stub.dataJson(claims);
        if (want === null) expect(r, `${reach}/${level}`).toEqual({ ok: false, error: "not_found" });
        else expect(r.ok && r.body.level, `${reach}/${level}`).toBe(want);
      }
    });

    it("an owner root: owner on a card of the same member; the reach level through the voucher otherwise", async () => {
      // Same author: the member opens their own card, as at /open/<B>.
      const { a, b } = await pair("view");
      const own = await vouched(a, ownerClaims(a.author), b.id);
      const r = await b.stub.agentView(own, { head: true });
      expect(r.ok && [r.body.level, r.body.person]).toEqual(["owner", null]);
      // An editor of A who is no member of B: the reach level, through the edge's voucher (a member of B).
      const editor = await addEditor(a);
      const viaPublisher = await vouched(a, ownerClaims(editor), b.id);
      const v = await b.stub.agentView(viaPublisher, { head: true });
      expect(v.ok && v.body.level).toBe("view");
      // Deviation 1 (DECISIONS 88): an owner root needs B's reach too.
      const closed = await card({ reach: null });
      const a2 = await card({ links: [closed.id] });
      expect(await closed.stub.agentView(await vouched(a2, ownerClaims(a2.author), closed.id), { head: true })).toEqual({
        ok: false,
        error: "not_found",
      });
    });

    it("the delegation rule: the edge's voucher must be a member of B", async () => {
      // B belongs to another owner and opted in; A's author is no member of B.
      const b = await card({ author: OWNER2, reach: "data" });
      const a = await card({ links: [b.id] });
      const link = await newLink(a, "data");
      const claims = await vouched(a, linkClaims(link), b.id);
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect(await b.stub.agentView(await vouched(a, ownerClaims(a.author), b.id))).toEqual({ ok: false, error: "not_found" });
      // Once B's author adds the voucher, the same claims open B.
      expect((await b.stub.addMember(member(OWNER2), AUTHOR)).ok).toBe(true);
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
    });

    it("a trashed or unknown B, a fresh cut, an expired root link, A = B and bad claims: not_found, never trashed", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      const no = { ok: false, error: "not_found" };
      expect(await b.stub.dataJson({ ...claims, from: b.id })).toEqual(no);
      expect(await b.stub.dataJson({ ...claims, until: Date.now() - 1 })).toEqual(no);
      for (const bad of [
        { ...claims, extra: 1 },
        { ...claims, level: "owner" },
        { ...claims, member: AUTHOR },
        { ...claims, publisher: "Author@example.com" },
        { ...claims, rootId: "x" },
        { ...claims, person: "" },
        { ...claims, root: "view" },
      ]) {
        expect(await b.stub.dataJson(bad as never), JSON.stringify(bad)).toEqual(no);
      }
      const unknown = artifactStub(env.ARTIFACT, newArtifactId());
      expect(await unknown.dataJson(claims)).toEqual(no);
      await b.stub.trash(member(AUTHOR));
      expect(await b.stub.dataJson(claims)).toEqual(no);
      expect(await b.stub.agentView(claims)).toEqual(no);
    });

    it("only the follow routes' methods take a follow; every other method answers not_found", async () => {
      const { a, b } = await pair("data");
      // Owner level on B: the strongest follow there is.
      const claims = await vouched(a, ownerClaims(a.author), b.id);
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      const no = { ok: false, error: "not_found" };
      expect(await b.stub.getMeta(claims)).toEqual(no);
      expect(await b.stub.resolveAccess(claims)).toEqual(no);
      expect(await b.stub.createLink(claims, { person: "X", level: "data", expiresAt: null })).toEqual(no);
      expect(await b.stub.listLinks(claims)).toEqual(no);
      expect(await b.stub.dataGet(claims, "a/b" as never)).toEqual(no);
      expect(await b.stub.dataWrite(claims, [setOp("a/b", { x: 1 })])).toEqual(no);
      expect(await b.stub.listFiles(claims)).toEqual(no);
      expect(await b.stub.commitVersion(claims, await nextOf(b))).toEqual(no);
      // The collections overview came with the MCP optimisation, after the follow kind (MODULES 15.6).
      expect(await b.stub.dataCollections(claims)).toEqual(no);
    });

    it("uploads: canUpload and recordFile at data, forbidden at view; files.by is the person; forgetFile", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      expect(await b.stub.canUpload(claims, 10)).toEqual({ ok: true });
      const fileId = newFileId();
      const r = await b.stub.recordFile(claims, { id: fileId, name: "a.png", type: "image/png", size: 10 });
      expect(r.ok && r.file.by).toBe("Alice");
      expect(await b.stub.forgetFile(claims, fileId)).toEqual({ ok: true });
      const files = await b.stub.listFiles(member(AUTHOR));
      expect(files.ok && files.files).toEqual([]);
      const { a: a2, b: b2, link: viewLinkOfA } = await pair("view", "data");
      const viewClaims = await vouched(a2, linkClaims(viewLinkOfA), b2.id);
      expect(await b2.stub.canUpload(viewClaims, 10)).toEqual({ ok: false, error: "forbidden" });
      expect(await b2.stub.recordFile(viewClaims, { id: newFileId(), name: "a.png", type: "image/png", size: 10 })).toEqual({
        ok: false,
        error: "forbidden",
      });
    });

    it("dataJson and agentView log the root and `from` in the sixth blob; agentView gives B's own links", async () => {
      const c = await card({ reach: "view" });
      const b = await card({ reach: "view", links: [c.id] });
      const a = await card({ links: [b.id] });
      const link = await newLink(a, "data", "Bob");
      const claims = await vouched(a, linkClaims(link), b.id);
      const points = await captureOpens(b);
      const v = await b.stub.agentView(claims, { country: "FR" });
      expect(v.ok && [v.body.level, v.body.person, v.body.links]).toEqual(["view", "Bob", [c.id]]);
      await b.stub.agentView(claims, { noOpen: true });
      await b.stub.dataJson(claims, { country: "DE" });
      expect(points).toEqual([
        { indexes: [b.id], blobs: ["agent", "link", link.id, "Bob", "FR", a.id], doubles: [1] },
        { indexes: [b.id], blobs: ["data.json", "link", link.id, "Bob", "DE", a.id], doubles: [1] },
      ]);
      // A refusal logs nothing.
      await b.stub.dataJson({ ...claims, from: b.id });
      expect(points).toHaveLength(2);
    });
  });

  describe("follow sockets on B (item 8)", () => {
    it("the attachment and exactly four tags; welcome at the follow's level; the open logged with from", async () => {
      const { a, b, link } = await pair("view", "data");
      const claims = await vouched(a, linkClaims(link), b.id);
      const points = await captureOpens(b);
      const direct = await connect(b, linkClaims(await newLink(b, "data", "Direct")));
      const c = await follow(b, claims);
      expect(c.res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
      const w = await c.hello();
      expect([w.level, w.person]).toEqual(["view", "Alice"]);
      const [s] = await sockets(b, "f");
      expect(s?.tags).toEqual(["f", `f:${a.id}`, `f:${a.id}:l:${link.id}`, `m:${b.author.mid}`]);
      expect(s?.att).toMatchObject({ kind: "follow", id: link.id, from: a.id, root: "link", level: "view", person: "Alice", by: "Alice", until: null });
      const att = s?.att as { recheckAt: number };
      expect(att.recheckAt).toBeGreaterThan(Date.now() + FOLLOW_RECHECK_MS - 60_000);
      // Never an l: tag: B's own link revocations do not touch it, and B's direct sockets are not follows.
      expect((await sockets(b)).filter((x) => x.tags.some((t) => t.startsWith("l:")))).toHaveLength(1);
      expect(points.at(-1)).toEqual({ indexes: [b.id], blobs: ["ws", "link", link.id, "Alice", "FR", a.id], doubles: [1] });
      // At view, writes are refused.
      c.send({ t: "write", rid: 1, ops: [setOp("a/b", { x: 1 })] });
      expect(await c.next()).toMatchObject({ t: "ack", rid: 1, error: "forbidden" });
      c.close();
      direct.close();
    });

    it("an owner-root follow at owner level carries B's own member mid and its email as `by`", async () => {
      const { a, b } = await pair("data");
      const c = await follow(b, await vouched(a, ownerClaims(a.author), b.id));
      expect((await c.hello()).level).toBe("owner");
      const [s] = await sockets(b, "f");
      expect(s?.tags).toEqual(["f", `f:${a.id}`, `f:${a.id}:m:${a.author.mid}`, `m:${b.author.mid}`]);
      expect(s?.att).toMatchObject({ kind: "follow", id: a.author.mid, root: "member", by: AUTHOR, until: null });
      c.close();
    });

    it("a refusal is `bye revoked` for every reason, also for a trashed or unknown B", async () => {
      const { a, b, link } = await pair("view");
      const claims = await vouched(a, linkClaims(link), b.id);
      const unknown = { stub: artifactStub(env.ARTIFACT, newArtifactId()) } as Seeded;
      const closed = await card({ reach: null });
      for (const [why, target, c] of [
        ["no reach", closed, claims],
        ["A = B", b, { ...claims, from: b.id }],
        ["unknown B", unknown, claims],
      ] as [string, Seeded, unknown][]) {
        const ws = await follow(target, c);
        expect(await ws.next(), why).toEqual({ t: "bye", reason: "revoked" });
        expect(await ws.closed, why).toEqual({ code: WS_CLOSE.bye, reason: "bye" });
      }
      // An open follow socket gets `bye deleted` when B goes to the trash, as a direct socket does (4.11 item 9).
      const open = await follow(b, claims);
      await open.hello();
      await b.stub.trash(member(AUTHOR));
      expect(await open.next()).toEqual({ t: "bye", reason: "deleted" });
      const ws = await follow(b, claims);
      expect(await ws.next()).toEqual({ t: "bye", reason: "revoked" });
    });

    it("until passed: bye expired; recheckAt passed: close 4001 without bye, on a message and on a push", async () => {
      const { a, b } = await pair("data");
      const timed = await newLink(a, "data", "Tim", Date.now() + 60_000);
      const c = await follow(b, await vouched(a, linkClaims(timed), b.id));
      await c.hello();
      ArtifactDO.clock = () => Date.now() + 120_000;
      c.send({ t: "ct_req" });
      expect(await c.next()).toEqual({ t: "bye", reason: "expired" });
      ArtifactDO.clock = () => Date.now();

      const link = await newLink(a, "data", "Rec");
      const claims = await vouched(a, linkClaims(link), b.id);
      const onMessage = await follow(b, claims);
      const onPush = await follow(b, claims);
      await onMessage.hello();
      await onPush.hello();
      ArtifactDO.clock = () => Date.now() + FOLLOW_RECHECK_MS + 1;
      onMessage.send({ t: "ct_req" });
      expect(await onMessage.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await onMessage.idle()).toEqual([]);
      // A write by B's owner pushes `changes`: the follow socket past its time is closed instead.
      await b.stub.dataWrite(member(AUTHOR), [setOp("a/b", { x: 1 })]);
      expect(await onPush.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await onPush.idle()).toEqual([]);
    });

    it("B's own removeMember cuts the follow sockets that the removed member carried (tag m:<mid>)", async () => {
      // A belongs to OWNER2, who is an editor of B: A's links reach B through that membership.
      const b = await card({ reach: "data" });
      const a = await card({ author: OWNER2, links: [b.id] });
      const added = await b.stub.addMember(member(AUTHOR), OWNER2);
      if (!added.ok) throw new Error(added.error);
      const r = await a.stub.createLink(member(OWNER2), { person: "Ann", level: "data", expiresAt: null });
      if (!r.ok) throw new Error(r.error);
      const c = await follow(b, await vouched(a, linkClaims(r.link), b.id));
      expect((await c.hello()).level).toBe("data");
      const [s] = await sockets(b, "f");
      expect(s?.tags.at(-1)).toBe(`m:${added.member.mid}`);
      await b.stub.removeMember(member(AUTHOR), OWNER2);
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
    });

    it("a commit of B that changes its reach closes the follow sockets with 4001 before the reload; direct sockets only reload", async () => {
      const { a, b, link } = await pair("view");
      const claims = await vouched(a, linkClaims(link), b.id);
      const f = await follow(b, claims);
      const d = await connect(b, linkClaims(await newLink(b, "data", "Direct")));
      await f.hello();
      await d.hello();
      // The same reach: nothing closes.
      expect((await b.stub.commitVersion(member(AUTHOR), await nextOf(b, { reach: "view" }))).ok).toBe(true);
      expect((await f.next()).t).toBe("reload");
      expect((await d.next()).t).toBe("reload");
      // Another reach: the follow socket closes first, so the reload and its content token never reach it.
      expect((await b.stub.commitVersion(member(AUTHOR), await nextOf(b, { reach: "data" }))).ok).toBe(true);
      expect((await d.next()).t).toBe("reload");
      expect(await f.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await f.idle()).toEqual([]);
      // No reach: the new version is closed to links, and a follow socket gets no reload and no ct for it.
      const g = await follow(b, claims);
      await g.hello();
      expect((await b.stub.commitVersion(member(AUTHOR), await nextOf(b, { reach: null }))).ok).toBe(true);
      expect((await d.next()).t).toBe("reload");
      expect(await g.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await g.idle()).toEqual([]);
      expect(await d.idle()).toEqual([]);
      d.close();
    });

    it("parses the claims header strictly: ASCII-escaped non-ASCII text, at most FOLLOW_CLAIMS_MAX characters", async () => {
      const b = await card({ reach: "view" });
      const a = await card({ links: [b.id] });
      const r = await a.stub.createLink(member(AUTHOR), { person: "Оля", level: "data", expiresAt: null });
      if (!r.ok) throw new Error(r.error);
      const claims = await vouched(a, linkClaims(r.link), b.id);
      expect(parseSocketClaims(asciiJson(claims))).toEqual(claims);
      expect(asciiJson(claims)).toMatch(/^[\x20-\x7e]+$/);
      const c = new Client(await b.stub.fetch(upgrade(asciiJson(claims))));
      expect((await c.hello()).person).toBe("Оля");
      c.close();
      expect(parseSocketClaims(JSON.stringify({ ...claims, person: "x".repeat(FOLLOW_CLAIMS_MAX) }))).toBeNull();
      expect(parseSocketClaims(JSON.stringify({ ...claims, extra: true }))).toBeNull();
      // The other kinds keep their 512-character cap.
      expect(parseSocketClaims(JSON.stringify({ kind: "link", linkId: r.link.id }) + " ".repeat(600))).toBeNull();
    });
  });

  describe("followCut (item 9)", () => {
    it("cut by root: bye revoked to that root's follow sockets and a 60 s refusal of it; others stay", async () => {
      const { a, b, link } = await pair("data");
      const other = await newLink(a, "data", "Other");
      const claims = await vouched(a, linkClaims(link), b.id);
      const otherClaims = await vouched(a, linkClaims(other), b.id);
      const hit = await follow(b, claims);
      const kept = await follow(b, otherClaims);
      await hit.hello();
      await kept.hello();
      await b.stub.followCut({ from: a.id, root: `l:${link.id}`, mode: "cut" });
      expect(await hit.next()).toEqual({ t: "bye", reason: "revoked" });
      expect(await kept.idle()).toEqual([]);
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect((await b.stub.dataJson(otherClaims)).ok).toBe(true);
      ArtifactDO.clock = () => Date.now() + FOLLOW_CUT_MS - 1_000;
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      ArtifactDO.clock = () => Date.now() + FOLLOW_CUT_MS + 1_000;
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      ArtifactDO.clock = () => Date.now();
      kept.close();
    });

    it("cut by card: every follow from A; recheck: close 4001 and no refusal after", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      const owner = await vouched(a, ownerClaims(a.author), b.id);
      const one = await follow(b, claims);
      const two = await follow(b, owner);
      await one.hello();
      await two.hello();
      await b.stub.followCut({ from: a.id, mode: "recheck" });
      expect(await one.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await two.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      const three = await follow(b, owner);
      await three.hello();
      await b.stub.followCut({ from: a.id, mode: "cut" });
      expect(await three.next()).toEqual({ t: "bye", reason: "revoked" });
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect(await b.stub.dataJson(owner)).toEqual({ ok: false, error: "not_found" });
    });

    it("ignores bad input, and changes nothing on a card that does not exist", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      for (const bad of [null, { from: "x", mode: "cut" }, { from: a.id, root: "x:1", mode: "cut" }, { from: a.id, mode: "other" }]) {
        await b.stub.followCut(bad as never);
      }
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      await artifactStub(env.ARTIFACT, newArtifactId()).followCut({ from: a.id, mode: "cut" });
    });
  });

  describe("the fan-out from A (item 9)", () => {
    it("revokeLink, trash, removeMember: a cut to every edge, in waitUntil, with one retry", async () => {
      const t1 = newArtifactId();
      const t2 = newArtifactId();
      const a = await card({ links: [t1, t2] });
      const link = await newLink(a, "data");
      const editor = await addEditor(a);

      let spy = await spyFanOut(a, 1);
      await a.stub.revokeLink(member(AUTHOR), link.id);
      await spy.done();
      const revoke = { from: a.id, root: `l:${link.id}`, mode: "cut" };
      // The first call failed once and was sent again.
      expect(spy.calls).toEqual([
        [t1, revoke],
        [t2, revoke],
        [t1, revoke],
      ]);

      spy = await spyFanOut(a);
      await a.stub.removeMember(member(AUTHOR), EDITOR);
      await spy.done();
      expect(spy.calls).toEqual([
        [t1, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
        [t2, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
      ]);

      spy = await spyFanOut(a);
      await a.stub.trash(member(AUTHOR));
      await spy.done();
      expect(spy.calls).toEqual([
        [t1, { from: a.id, mode: "cut" }],
        [t2, { from: a.id, mode: "cut" }],
      ]);
    });

    it("a repeat of trash or of a member removal sends the cut again, so it repairs a fan-out that failed", async () => {
      const [t1, t2, t3] = [newArtifactId(), newArtifactId(), newArtifactId()];
      const a = await card({ links: [t1, t2] });
      const editor = await addEditor(a);
      expect((await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [t1, t2, t3] }, member(EDITOR)))).ok).toBe(true);
      const cut = { from: a.id, mode: "cut" };
      const ofMid = { from: a.id, root: `m:${editor.mid}`, mode: "cut" };

      // Both attempts to every target fail: 3 targets, 2 attempts each.
      let spy = await spyFanOut(a, 6);
      expect(await a.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
      await spy.done();
      expect(spy.calls).toHaveLength(6);
      expect(spy.calls).toEqual(expect.arrayContaining([[t1, ofMid], [t2, ofMid], [t3, cut]]));
      // The author calls again: the cut goes again to the edge that the editor vouched for. The cut of the editor's
      // own root cannot go again, because its mid is gone.
      spy = await spyFanOut(a);
      expect(await a.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: false });
      await spy.done();
      expect(spy.calls).toEqual([[t3, cut]]);
      // An email that vouched for nothing: the removal sends nothing.
      spy = await spyFanOut(a);
      expect(await a.stub.removeMember(member(AUTHOR), "nobody@example.com")).toMatchObject({ ok: true, removed: false });
      await spy.done();
      expect(spy.calls).toEqual([]);

      spy = await spyFanOut(a, 6);
      await a.stub.trash(member(AUTHOR));
      await spy.done();
      expect(spy.calls).toHaveLength(6);
      // The idempotent second call keeps the first trashedAt and sends the cut to every edge again.
      spy = await spyFanOut(a);
      const again = await a.stub.trash(member(AUTHOR));
      await spy.done();
      expect(again.ok).toBe(true);
      expect(spy.calls).toEqual([
        [t1, cut],
        [t2, cut],
        [t3, cut],
      ]);
    });

    it("a commit cuts dropped edges only; removing a member cuts every follow on the edges it vouched for", async () => {
      const [t1, t2, t3, t4] = [newArtifactId(), newArtifactId(), newArtifactId(), newArtifactId()];
      const a = await card({ links: [t1, t2] });
      const editor = await addEditor(a);
      // The same publisher, one edge dropped and one added: a cut to the dropped one only.
      let spy = await spyFanOut(a);
      expect((await a.stub.commitVersion(member(AUTHOR), await nextOf(a, { links: [t2, t3] }))).ok).toBe(true);
      await spy.done();
      expect(spy.calls).toEqual([[t1, { from: a.id, mode: "cut" }]]);
      // Another member publishes the same edges and adds one: kept edges keep their voucher, so nothing is sent.
      spy = await spyFanOut(a);
      expect((await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [t2, t3, t4] }, member(EDITOR)))).ok).toBe(true);
      await spy.done();
      expect(spy.calls).toEqual([]);
      // The editor leaves: every follow ends on the edge it vouched for; on the others only its own root's follows.
      spy = await spyFanOut(a);
      await a.stub.removeMember(member(EDITOR), EDITOR);
      await spy.done();
      expect(spy.calls).toHaveLength(3);
      expect(spy.calls).toEqual(
        expect.arrayContaining([
          [t4, { from: a.id, mode: "cut" }],
          [t2, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
          [t3, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
        ]),
      );
      // A commit without a links key stores no edges: a cut to each old one.
      spy = await spyFanOut(a);
      expect((await a.stub.commitVersion(member(AUTHOR), await nextOf(a))).ok).toBe(true);
      await spy.done();
      expect(spy.calls).toEqual([
        [t2, { from: a.id, mode: "cut" }],
        [t3, { from: a.id, mode: "cut" }],
        [t4, { from: a.id, mode: "cut" }],
      ]);
      expect(await a.stub.vouch(ownerClaims(a.author) as never, t2)).toEqual({ ok: false, error: "not_found" });
    });

    it("end to end: a revoked link of A ends its follow socket on B and refuses a new follow (9.11 step 7)", async () => {
      const { a, b, link } = await pair("view");
      const claims = await vouched(a, linkClaims(link), b.id);
      const c = await follow(b, claims);
      await c.hello();
      await a.stub.revokeLink(member(AUTHOR), link.id);
      await settled(a);
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
      // Claims that A vouched for just before the revoke: B's cut entry refuses them.
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({ ok: false, error: "not_found" });
    });
  });
});

// Shared fixtures of the ArtifactDO tests (ARCHITECTURE 3.1, 5.2). One test file per RPC group, as in the
// src/do/artifact/ split: ArtifactRPC through artifactStub, the callers of each kind, and a socket client
// that talks to the DO directly with forwarded claims (the FORWARD rule: no Worker, no token). Everything runs on
// the real DocStore.
import type { WriteOp } from "@kartka/proto/data";
import { newArtifactId, newRevision, type ArtifactId } from "@kartka/proto/ids";
import { WS_CLOSE, type ServerMessage, type WelcomeMessage } from "@kartka/proto/ws";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach } from "vitest";
import { CLAIMS_HEADER, DO_WS_URL, UPGRADE_META_HEADER } from "../../../src/contracts/forward.ts";
import { artifactStub, spaceStub, type ArtifactStub } from "../../../src/contracts/stubs.ts";
import { assetContentType, type Manifest } from "../../../src/contracts/r2-keys.ts";
import { type LinkRow, type MemberCaller, type MemberRow } from "../../../src/contracts/artifact-rpc.ts";
import { type SpaceEntry } from "../../../src/contracts/space-rpc.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { type SocketClaims } from "../../../src/tokens/mac.ts";
import { whenSpaceSynced } from "../../support/sync.ts";

export const AUTHOR = "author@example.com";
export const EDITOR = "editor@example.com";
const SHA = "a".repeat(64);

/** For a file whose tests freeze or move `ArtifactDO.clock`: the real clock again after each test. */
export function restoreClockAfterEach(): void {
  afterEach(() => {
    ArtifactDO.clock = () => Date.now();
  });
}

export function entry(path: string, size = 10) {
  return { path, size, type: assetContentType(path), sha256: SHA };
}

export function manifest(...extra: string[]): Manifest {
  return ["index.html", ...extra].sort().map((p) => entry(p));
}

export const member = (email: string): MemberCaller => ({ kind: "member", email });
export const ownerClaims = (m: MemberRow, exp = nowSec() + 3600): SocketClaims => ({ kind: "owner", mid: m.mid, exp });
export const linkClaims = (l: LinkRow): SocketClaims => ({ kind: "link", linkId: l.id });
/** A chat card's view session as the shell host's routes forward it (4.7): ten minutes by default. */
export const viewLink = (l: LinkRow, exp = nowSec() + 600): SocketClaims => ({
  kind: "view",
  subject: "link",
  linkId: l.id,
  exp,
});
export const viewMember = (m: MemberRow, exp = nowSec() + 600): SocketClaims => ({
  kind: "view",
  subject: "member",
  mid: m.mid,
  exp,
});

export type Seeded = { id: ArtifactId; stub: ArtifactStub; raw: DurableObjectStub; author: MemberRow };

export async function seed(title = "Plan"): Promise<Seeded> {
  const id = newArtifactId();
  const stub = artifactStub(env.ARTIFACT, id);
  const r = await stub.create({ id, title, author: AUTHOR, rev: newRevision(1), manifest: manifest() });
  if (!r.ok) throw new Error(`seed: ${r.error}`);
  return { id, stub, raw: env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), author: r.member };
}

export async function newLink(
  s: Seeded,
  level: "view" | "data",
  person = "Alice",
  expiresAt: number | null = null,
): Promise<LinkRow> {
  const r = await s.stub.createLink(member(AUTHOR), { person, level, expiresAt });
  if (!r.ok) throw new Error(`link: ${r.error}`);
  return r.link;
}

export async function addEditor(s: Seeded, email = EDITOR): Promise<MemberRow> {
  const r = await s.stub.addMember(member(AUTHOR), email);
  if (!r.ok) throw new Error(`addMember: ${r.error}`);
  return r.member;
}

/** The artifact's row in someone's Space, if any, once its Space calls ran (whenSpaceSynced, decision 81). */
export async function spaceRow(s: Seeded, email: string): Promise<SpaceEntry | undefined> {
  await whenSpaceSynced(s.id);
  const space = spaceStub(env.SPACE, email);
  return [...(await space.list()), ...(await space.list({ trashed: true }))].find((e) => e.id === s.id);
}

// ---------------------------------------------------------------------------------------------------------
// WebSocket client

/**
 * The rids of idle()'s sentinels, far above any rid a test sends. A sentinel is a `sub` with one key too many: it
 * fails to parse but keeps its rid, so the DO answers it in the same turn with `docs` and `invalid` (proto guards.ts
 * parseClientMessage; do/artifact/sockets/protocol.ts message). It adds to no rate counter and writes nothing; like any
 * frame it opens the socket's rate window, or starts a new one when the old one is over (rateOf).
 */
const SENTINEL_RID_BASE = 2 ** 50;

export class Client {
  readonly ws: WebSocket;
  readonly res: Response;
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: ((m: ServerMessage) => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  /** A welcome came: from then on the DO answers a sentinel; before it, any frame closes the socket with 4400. */
  private welcomed = false;
  private ended = false;
  private sentinels = 0;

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
      if (m.t === "welcome") this.welcomed = true;
      const w = this.waiters.shift();
      if (w) w(m);
      else this.queue.push(m);
    });
    this.closed = new Promise((resolve) =>
      ws.addEventListener("close", (e) => {
        this.ended = true;
        resolve({ code: e.code, reason: e.reason });
      }),
    );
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

  /**
   * Every message the DO has sent this socket and the test has not taken yet, proven by a round trip, not waited
   * for. The DO starts on the frames of one socket in order and answers the sentinel in the same turn, so the
   * answer travels behind every message sent before that turn: the broadcast of a write whose ack the test took,
   * the push of an RPC that returned, the answer of any handler that never awaited. A handler that is still
   * waiting at an await (a `ct_req` or a `hello` minting its token) can answer after it: a test that must rule
   * such an answer out checks the work itself (the ct_req test of sockets/protocol.test.ts counts the signs).
   * Before the welcome, the DO's answer is the close 4400; after the close, the queue is already complete. The
   * sentinel itself never reaches the result. Throws when the socket closes instead of answering.
   */
  async idle(): Promise<ServerMessage[]> {
    if (this.ended) return this.queue.splice(0);
    const rid = SENTINEL_RID_BASE + this.sentinels++;
    this.send({ t: "sub", rid, collection: "sentinel", sentinel: true });
    if (!this.welcomed) {
      const close = await this.closed;
      if (close.code !== WS_CLOSE.invalid)
        throw new Error(`idle before hello: close ${JSON.stringify(close)}, not 4400`);
      return this.queue.splice(0);
    }
    const before: ServerMessage[] = [];
    for (;;) {
      const got = await Promise.race([this.next().then((m) => ({ m })), this.closed.then((close) => ({ close }))]);
      if ("close" in got)
        throw new Error(
          `idle: close ${JSON.stringify(got.close)} before the sentinel's answer, after ${JSON.stringify(before)}`,
        );
      const m = got.m;
      if (m.t === "docs" && m.rid === rid) {
        if (m.error !== "invalid") throw new Error(`idle: the sentinel's answer is ${JSON.stringify(m)}`);
        return before;
      }
      before.push(m);
    }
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

export function upgrade(claims: unknown, extra: Record<string, string> = {}): Request {
  return new Request(DO_WS_URL, {
    headers: {
      Upgrade: "websocket",
      [CLAIMS_HEADER]: typeof claims === "string" ? claims : JSON.stringify(claims),
      [UPGRADE_META_HEADER]: JSON.stringify({ country: "FR" }),
      ...extra,
    },
  });
}

export async function connect(s: Seeded, claims: SocketClaims): Promise<Client> {
  return new Client(await s.stub.fetch(upgrade(claims)));
}

/** Records the opens events of the live instance (the AE binding has no local implementation). */
export async function captureOpens(s: Seeded): Promise<AnalyticsEngineDataPoint[]> {
  const points: AnalyticsEngineDataPoint[] = [];
  await runInDurableObject(s.raw, (i: ArtifactDO) => {
    (i as unknown as { env: { OPENS: AnalyticsEngineDataset } }).env.OPENS = {
      writeDataPoint: (p) => void points.push(p ?? {}),
    };
  });
  return points;
}

export const setOp = (path: string, data: Record<string, unknown>, ifVersion?: number): WriteOp =>
  (ifVersion === undefined ? { op: "set", path, data } : { op: "set", path, data, ifVersion }) as WriteOp;

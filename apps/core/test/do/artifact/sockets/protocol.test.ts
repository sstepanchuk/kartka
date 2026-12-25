// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/sockets/protocol.ts: hello first,
// welcome, sub, write, ct, the broadcast, bye, the content token across a publish (4.3), the per-socket limits.
// Fixtures: ../support.ts.
import {
  OPS_PER_SECOND_MAX,
  OPS_PER_WRITE_MAX,
  SUBS_PER_SECOND_MAX,
  WRITES_PER_SECOND_MAX,
  type WriteOp,
} from "@kartka/proto/data";
import { newRevision, type Revision } from "@kartka/proto/ids";
import { CT_REQ_INTERVAL_MS, WS_CLOSE, type ServerMessage } from "@kartka/proto/ws";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { OPENS_LAYOUT } from "../../../../src/contracts/opens.ts";
import { SUB_FRAME_MAX_BYTES } from "../../../../src/contracts/artifact-rpc.ts";
import { ArtifactDO } from "../../../../src/do/artifact/index.ts";
import { verifyContentToken } from "../../../../src/tokens/mac.ts";
import {
  AUTHOR,
  captureOpens,
  Client,
  connect,
  linkClaims,
  manifest,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
  upgrade,
  type Seeded,
} from "../support.ts";

restoreClockAfterEach();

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
    expect(
      (await s.stub.dataGet(member(AUTHOR), "secret/s3")).ok && (await s.stub.dataGet(member(AUTHOR), "secret/s3")),
    ).toMatchObject({ doc: null });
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
    const by = await runInDurableObject(
      s.raw,
      (_i, st) => st.storage.sql.exec<{ by: string }>("SELECT by FROM docs").one().by,
    );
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
    const acks = (await c.idle()).filter((m) => m.t === "ack");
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

  it("trash ends every socket: bye deleted to the owner, bye revoked to a person's link (decision 119)", async () => {
    const s = await seed();
    const a = await connect(s, linkClaims(await newLink(s, "view")));
    const o = await connect(s, ownerClaims(s.author));
    await Promise.all([a.hello(), o.hello()]);
    await s.stub.trash(member(AUTHOR));
    for (const [c, reason] of [
      [a, "revoked"],
      [o, "deleted"],
    ] as const) {
      expect(await c.next()).toEqual({ t: "bye", reason });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
  });

  it("a link that expires while its socket is open gets bye revoked on the next message (decision 119)", async () => {
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "data", "Carol", Date.now() + 60_000)));
    await c.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    c.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await c.closed).code).toBe(WS_CLOSE.bye);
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
    expect(points).toEqual([
      ws,
      ws,
      ws,
      { indexes: [s.id], blobs: ["data.json", "member", s.author.mid, "author", "DE", ""], doubles: [1] },
    ]);
    expect(OPENS_LAYOUT.blobs).toEqual(["via", "subject", "id", "person", "country", "from"]);
    for (const x of [c, quiet, again]) x.close();
  });

  it("kartka.v1 is the only subprotocol echoed, never anything from the client", async () => {
    const s = await seed();
    const res = await s.stub.fetch(
      upgrade(ownerClaims(s.author), { "Sec-WebSocket-Protocol": "kartka.v1, secret-token" }),
    );
    expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
    new Client(res).close();
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("content token across a publish (4.3)", () => {
  /**
   * Sends `msg`, and while the DO mints its reply's content token (the next HMAC), commits v2 from inside the DO,
   * so the publish lands in the middle of that await. Returns the next two messages on the socket.
   */
  async function publishWhileMinting(
    s: Seeded,
    c: Client,
    msg: unknown,
  ): Promise<{ rev: Revision; reload: ServerMessage; reply: ServerMessage }> {
    const rev = newRevision(2);
    const instance = await runInDurableObject(s.raw, (i: ArtifactDO) => i);
    const real = crypto.subtle.sign.bind(crypto.subtle);
    let first = true;
    // The DO runs in this isolate and sees the same crypto.subtle; the mock runs in the DO's own context.
    const spy = vi
      .spyOn(crypto.subtle, "sign")
      .mockImplementation(async (...args: Parameters<SubtleCrypto["sign"]>) => {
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

describe("expiry on push", () => {
  it("an idle socket of an expired link gets bye revoked (decision 119) instead of the next changes or reload", async () => {
    const s = await seed();
    const exp = Date.now() + 60_000;
    const c = await connect(s, linkClaims(await newLink(s, "view", "Temp", exp)));
    const d = await connect(s, linkClaims(await newLink(s, "view", "Temp2", exp)));
    await Promise.all([c.hello(), d.hello()]);
    ArtifactDO.clock = () => exp + 3_600_000;
    await s.stub.dataWrite(member(AUTHOR), [setOp("secret/x", { salary: 100 })]);
    expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await c.closed).code).toBe(WS_CLOSE.bye);
    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error();
    await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: newRevision(2), manifest: manifest() });
    expect(await d.next()).toEqual({ t: "bye", reason: "revoked" });
  });
});

describe("per-socket limits", () => {
  it("writes carrying more than OPS_PER_SECOND_MAX ops in a second close with 4429", async () => {
    const s = await seed();
    const c = await connect(s, ownerClaims(s.author));
    await c.hello();
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const full = (k: number): WriteOp[] =>
      Array.from({ length: OPS_PER_WRITE_MAX }, (_, i) => setOp(`o/w${k}d${i}`, { i }));
    const writes = Math.floor(OPS_PER_SECOND_MAX / OPS_PER_WRITE_MAX);
    for (let k = 0; k <= writes; k++) c.send({ t: "write", rid: k, ops: full(k) });
    expect((await c.closed).code).toBe(WS_CLOSE.rateLimited);
    const acks = (await c.idle()).filter((m) => m.t === "ack");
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
    expect(replies[SUBS_PER_SECOND_MAX]).toEqual({
      t: "docs",
      rid: SUBS_PER_SECOND_MAX,
      collection: `c${SUBS_PER_SECOND_MAX}`,
      error: "rate_limited",
    });

    // An answered ct_req mints (one HMAC sign) after an await, so idle() could come back before such an answer:
    // the count of signs shows that the other four did no work.
    const sign = vi.spyOn(crypto.subtle, "sign");
    for (let i = 0; i < 5; i++) c.send({ t: "ct_req" });
    expect((await c.next()).t).toBe("ct");
    expect(await c.idle()).toEqual([]);
    expect(sign).toHaveBeenCalledTimes(1);
    sign.mockRestore();
    ArtifactDO.clock = () => t0 + CT_REQ_INTERVAL_MS;
    c.send({ t: "ct_req" });
    expect((await c.next()).t).toBe("ct");
    c.close();
  });
});

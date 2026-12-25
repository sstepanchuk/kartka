// Self-test of the DO socket client in ./support.ts: idle() must see what the DO sent, or every
// `expect(await c.idle()).toEqual([])` in test/do/artifact/ would pass for nothing.
import { describe, expect, it } from "vitest";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import {
  AUTHOR,
  connect,
  linkClaims,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
} from "./support.ts";

restoreClockAfterEach();

describe("support: the DO socket client", () => {
  it("idle() returns the broadcast of a write whose ack the writer took, each time, without the sentinel's answer", async () => {
    const s = await seed();
    const a = await connect(s, ownerClaims(s.author));
    const b = await connect(s, linkClaims(await newLink(s, "view")));
    await Promise.all([a.hello(), b.hello()]);
    const t0 = Date.now();
    for (let i = 0; i < 100; i++) {
      // One write per second of the DO's clock, so the per-socket write limit never trips.
      ArtifactDO.clock = () => t0 + i * 1000;
      a.send({ t: "write", rid: i, ops: [setOp(`t/d${i}`, { i })] });
      expect(await a.next(), `ack ${i}`).toMatchObject({ t: "ack", rid: i });
      // The DO sent b's frame before a's ack, but on another socket: it may still be on its way.
      expect(await b.idle(), `changes ${i}`).toMatchObject([{ t: "changes", docs: [{ path: `t/d${i}` }] }]);
    }
    expect(await b.idle()).toEqual([]);
    a.close();
    b.close();
  });

  it("idle() returns the push of an RPC that returned", async () => {
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "data")));
    await c.hello();
    expect((await s.stub.dataWrite(member(AUTHOR), [setOp("t/x", {})])).ok).toBe(true);
    expect(await c.idle()).toMatchObject([{ t: "changes", docs: [{ path: "t/x" }] }]);
    c.close();
  });

  it("idle() keeps the order of what it returns and leaves the socket served: a write after it gets its ack", async () => {
    const s = await seed();
    const a = await connect(s, ownerClaims(s.author));
    const b = await connect(s, linkClaims(await newLink(s, "view")));
    await Promise.all([a.hello(), b.hello()]);
    for (let i = 1; i <= 3; i++) {
      a.send({ t: "write", rid: i, ops: [setOp(`o/d${i}`, { i })] });
      expect(await a.next()).toMatchObject({ t: "ack", rid: i });
    }
    expect((await b.idle()).map((m) => m.t === "changes" && m.docs[0]?.path)).toEqual(["o/d1", "o/d2", "o/d3"]);
    a.send({ t: "write", rid: 4, ops: [setOp("o/d4", {})] });
    expect(await a.next()).toMatchObject({ t: "ack", rid: 4 });
    expect(await b.next()).toMatchObject({ t: "changes", docs: [{ path: "o/d4" }] });
    a.close();
    b.close();
  });

  it("idle() before hello: the DO's answer is the close 4400, and nothing came before it", async () => {
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "data")));
    expect(await c.idle()).toEqual([]);
    expect(await c.closed).toMatchObject({ code: 4400 });
    // After the close the queue is complete: idle() sends nothing and returns at once.
    expect(await c.idle()).toEqual([]);
  });
});

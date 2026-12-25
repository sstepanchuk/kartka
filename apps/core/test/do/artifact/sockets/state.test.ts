// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/sockets/state.ts: the upgrade by the
// FORWARD rules, and the attachment across hibernation. Fixtures: ../support.ts.
import { newArtifactId } from "@kartka/proto/ids";
import { WS_CLOSE } from "@kartka/proto/ws";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CLAIMS_HEADER, DO_WS_URL, parseSocketClaims } from "../../../../src/contracts/forward.ts";
import { artifactStub } from "../../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../../src/do/artifact/index.ts";
import { nowSec } from "../../../../src/lib/time.ts";
import {
  AUTHOR,
  Client,
  connect,
  linkClaims,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
  upgrade,
} from "../support.ts";

restoreClockAfterEach();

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
      upgrade({ kind: "view", k: "m", id: s.author.mid, exp: nowSec() + 60 }),
      upgrade({ kind: "view", subject: "member", mid: s.author.mid, exp: nowSec() + 60, linkId: "abcdefgh" }),
      upgrade({ kind: "view", subject: "link", linkId: "abcdefgh", exp: 0 }),
      upgrade({ kind: "content", exp: nowSec() + 60 }),
      upgrade([good]),
    ];
    for (const [i, req] of bad.entries()) {
      const res = await s.stub.fetch(req);
      expect(res.status, `case ${i}`).toBe(400);
      expect(res.webSocket).toBeNull();
      await res.body?.cancel();
    }
    // The stub transport sends every upgrade as a GET, so the method check is reached only directly.
    const post = new Request(DO_WS_URL, {
      method: "POST",
      headers: { Upgrade: "websocket", [CLAIMS_HEADER]: JSON.stringify(good) },
    });
    expect(await runInDurableObject(s.raw, async (i: ArtifactDO) => (await i.fetch(post)).status)).toBe(400);
  });

  it("parseSocketClaims is strict", () => {
    expect(parseSocketClaims(JSON.stringify({ kind: "link", linkId: "abcdefgh" }))).toEqual({
      kind: "link",
      linkId: "abcdefgh",
    });
    expect(parseSocketClaims(JSON.stringify({ kind: "owner", mid: "abcdefgh", exp: 5 }))).toEqual({
      kind: "owner",
      mid: "abcdefgh",
      exp: 5,
    });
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
    // No other key: a `member` mark on a link's session is refused, so every link session answers as the link.
    for (const member of [true, false, "true", 1, null]) {
      expect(
        parseSocketClaims(JSON.stringify({ kind: "view", subject: "link", linkId: "abcdefgh", exp: 5, member })),
        String(member),
      ).toBeNull();
    }
    expect(
      parseSocketClaims(JSON.stringify({ kind: "view", subject: "member", mid: "abcdefgh", exp: 5, member: true })),
    ).toBeNull();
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

    // A person's link hears `revoked` for every reason, a card that is not there too (decision 119); an owner token
    // hears why.
    const gone = artifactStub(env.ARTIFACT, newArtifactId());
    const d = new Client(await gone.fetch(upgrade(linkClaims(link))));
    expect(await d.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await d.closed).code).toBe(WS_CLOSE.bye);
    const o = new Client(await gone.fetch(upgrade(ownerClaims(s.author))));
    expect(await o.next()).toEqual({ t: "bye", reason: "deleted" });

    const e = await connect(s, ownerClaims(s.author, nowSec() - 5));
    expect(await e.next()).toEqual({ t: "bye", reason: "expired" });
    const late = await newLink(s, "view", "Late", Date.now() + 60_000);
    const live = await newLink(s, "view");
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    const g = await connect(s, linkClaims(live));
    expect(await g.next()).toEqual({ t: "bye", reason: "revoked" });
    const h = await connect(s, ownerClaims(s.author));
    expect(await h.next()).toEqual({ t: "bye", reason: "deleted" });
    ArtifactDO.clock = () => Date.now() + 120_000;
    const f = await connect(s, linkClaims(late));
    expect(await f.next()).toEqual({ t: "bye", reason: "revoked" });
  });
});

describe("socket attachments across hibernation", () => {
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
});

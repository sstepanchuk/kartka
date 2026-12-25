// Socket compat (CODEMAP 8; the SocketAttachment fields survive a deploy, CODEMAP rule 11): one socket of every kind is
// opened on the seeded cards (a person's link, an owner token, a link's and a member's view session, a follow with a
// link root and one with a member root, a refused one), and the attachment and tags the current code gives it are
// pinned. Then each attachment is overwritten with the frozen JSON the release serializes (compat-seed.json `sockets`),
// the DOs hibernate their sockets on eviction, and the current code wakes on those attachments: expiry, the new end of
// an extended link, the follow recheck, a second hello, a message before hello, the page rows a closing socket still
// held, and revoke, removeMember and followCut by tag. Golden: compat-golden/sockets.json.
import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { bites, goldenJson, goldens, sortKeys } from "./compat-golden.ts";
import { CARD, artifactDo, loadSeed, plant, row } from "./compat-seed.ts";
import {
  Client,
  DAY,
  HOUR,
  MIN,
  goldenDumpOf,
  installRandom,
  maskTokens,
  reseed,
  until,
  upgrade,
} from "./compat-support.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

const FILES = import.meta.glob("./compat-golden/*.json", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, "./compat-golden");
/** The mutation check of each golden of this file (compat-golden.ts bites). */
const bite = bites(FILES, "./compat-golden");

const L = "k";
const SEED = loadSeed(L);
const id = (k: keyof typeof CARD): ArtifactId => `${L}${CARD[k]}` as ArtifactId;
const key = (k: keyof typeof CARD): string => `artifact ${id(k)}`;
const AUTHOR = `author@${L}.seed.example`;
const EDITOR = `editor@${L}.seed.example`;
const { T0 } = SEED;
/** Sockets open at OPEN, while Carol's link still works; the woken code runs at R, after it ended. */
const OPEN = T0 + 10 * MIN;
const R = T0 + HOUR;
const EXP = Math.floor(R / 1000) + HOUR / 1000;

const linkId = (person: string): LinkId => row(SEED, key("A"), "links", (r) => r["person"] === person)["id"] as LinkId;
const midOf = (k: keyof typeof CARD, email: string): MemberId =>
  row(SEED, key(k), "members", (r) => r["email"] === email)["mid"] as MemberId;

function at(t: number, label: string): void {
  ArtifactDO.clock = () => t;
  reseed(label);
}

type Seen = { tags: string[]; att: unknown };

/** Every open socket of a DO: its tags and attachment, key-sorted, in tag order. */
async function sockets(stub: DurableObjectStub): Promise<Seen[]> {
  const got = await runInDurableObject(stub, (_i, st: DurableObjectState) =>
    st.getWebSockets().map((ws) => ({ tags: [...st.getTags(ws)].sort(), att: sortKeys(ws.deserializeAttachment()) })),
  );
  return got.sort((a, b) => (a.tags.join(" ") < b.tags.join(" ") ? -1 : 1));
}

/** Writes the frozen attachment over each socket whose tags hold its key, then evicts: the sockets hibernate. */
async function freeze(stub: DurableObjectStub, frozen: Record<string, unknown>): Promise<string[]> {
  const done = await runInDurableObject(stub, (_i, st: DurableObjectState) => {
    const hit: string[] = [];
    for (const ws of st.getWebSockets()) {
      const tag = st.getTags(ws).find((t) => t in frozen);
      if (tag === undefined) continue;
      ws.serializeAttachment(frozen[tag]);
      hit.push(tag);
    }
    return hit.sort();
  });
  await evictDurableObject(stub);
  return done;
}

async function open(stub: DurableObjectStub, claims: unknown, name: string): Promise<{ c: Client; first: unknown }> {
  reseed(`open ${name}`);
  const c = new Client(await stub.fetch(upgrade(claims)));
  c.send({ t: "hello" });
  return { c, first: maskTokens(await c.next()) };
}

/** The frames a socket got before it closed: read after the close, since every frame comes before it. */
async function afterClose(c: Client): Promise<{ messages: unknown[]; close: { code: number; reason: string } }> {
  const close = await c.closed;
  return { messages: (await c.idle(0)).map(maskTokens), close };
}

const frozenOf = (k: keyof typeof CARD): Record<string, unknown> => {
  const f = SEED.sockets[key(k)];
  if (f === undefined) throw new Error(`no frozen sockets for ${k}`);
  return f;
};

beforeAll(async () => {
  installRandom();
  await plant(SEED, [key("A"), key("B"), key("C")]);
});
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("socket compat: attachments of every kind across hibernation", () => {
  it("the current attachments and tags, then the frozen ones woken on the current code", async () => {
    const out: Record<string, unknown> = {};
    const A = artifactDo(id("A"));
    const B = artifactDo(id("B"));
    const C = artifactDo(id("C"));
    at(OPEN, "open");
    const s = {
      bob: await open(A, { kind: "link", linkId: linkId("Bob") }, "bob"),
      carol: await open(A, { kind: "link", linkId: linkId("Carol") }, "carol"),
      alice: await open(A, { kind: "link", linkId: linkId("Alice") }, "alice"),
      eve: await open(A, { kind: "view", subject: "link", linkId: linkId("Eve"), exp: EXP }, "eve"),
      author: await open(A, { kind: "owner", mid: midOf("A", AUTHOR), exp: EXP }, "author"),
      editor: await open(A, { kind: "view", subject: "member", mid: midOf("A", EDITOR), exp: EXP }, "editor"),
      dan: await open(A, { kind: "link", linkId: linkId("Dan") }, "dan"),
      fAlice: await open(
        B,
        {
          kind: "follow",
          from: id("A"),
          root: "link",
          rootId: linkId("Alice"),
          level: "view",
          person: "Alice",
          publisher: AUTHOR,
          member: null,
          until: null,
        },
        "follow alice",
      ),
      fAuthor: await open(
        B,
        {
          kind: "follow",
          from: id("A"),
          root: "member",
          rootId: midOf("A", AUTHOR),
          level: "owner",
          person: "author",
          publisher: AUTHOR,
          member: AUTHOR,
          until: null,
        },
        "follow author",
      ),
      fBob: await open(
        C,
        {
          kind: "follow",
          from: id("A"),
          root: "link",
          rootId: linkId("Bob"),
          level: "data",
          person: "Bob",
          publisher: EDITOR,
          member: null,
          until: 3820381200000,
        },
        "follow bob",
      ),
    };
    out["first message"] = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.first]));
    out["refused socket close"] = await s.dan.c.closed;
    out["current attachments and tags"] = { A: await sockets(A), B: await sockets(B), C: await sockets(C) };

    out["frozen written over"] = {
      A: await freeze(A, frozenOf("A")),
      B: await freeze(B, frozenOf("B")),
      C: await freeze(C, frozenOf("C")),
    };
    // Hibernation keeps the attachment byte for byte.
    const woke = { A: await sockets(A), B: await sockets(B), C: await sockets(C) };
    for (const [k, list] of Object.entries(woke)) {
      const f = frozenOf(k as keyof typeof CARD);
      for (const x of list) {
        const tag = x.tags.find((t) => t in f);
        if (tag !== undefined) expect(x.att, `${k} ${tag}`).toEqual(sortKeys(f[tag]));
      }
    }

    // 1. A write over MCP pushes to every socket that said hello; the ended link (Carol) hears bye on the push.
    at(R, "push");
    out["dataWrite"] = await artifactStub(env.ARTIFACT, id("A")).dataWrite({ kind: "member", email: AUTHOR }, [
      { op: "set", path: "items/zz", data: { n: 1 }, ifVersion: 0 },
    ] as never);
    // Awaited frame by frame where one is due; a closing socket is read after its close (frames come first); the
    // window only for the sockets that must hear nothing.
    const pushed: Record<string, unknown> = {};
    for (const k of ["bob", "eve", "author", "editor"] as const) pushed[k] = [maskTokens(await s[k].c.next())];
    const carolClose = await s.carol.c.closed;
    pushed["carol"] = await s.carol.c.idle(0);
    for (const k of ["alice", "fAlice", "fAuthor", "fBob"] as const) pushed[k] = await s[k].c.idle(30);
    out["pushed"] = Object.fromEntries(
      Object.keys(s)
        .filter((k) => k !== "dan")
        .map((k) => [k, pushed[k]]),
    );
    out["carol close"] = carolClose;

    // 2. extendLink rewrites `until` in the link's own sockets and has the follow sockets of that root rechecked.
    at(R + MIN, "extend");
    out["extendLink Bob"] = await artifactStub(env.ARTIFACT, id("A")).extendLink(
      { kind: "member", email: AUTHOR },
      linkId("Bob"),
      { by: 86_400, fromNow: false },
    );
    out["C follow Bob close (recheck by fan-out)"] = await s.fBob.c.closed;
    out["A attachments after the extend"] = await sockets(A);

    // 3. A second hello, and a message before hello.
    s.author.c.send({ t: "hello" });
    out["author second hello close"] = await s.author.c.closed;
    s.alice.c.send({ t: "write", rid: 1, ops: [{ op: "set", path: "x/y", data: {} }] });
    out["alice write before hello close"] = await s.alice.c.closed;

    // 4. The page rows a closing socket held (`pend`, `pd`) reach the page_rows meta row.
    const meta = async (k: string) => (await goldenDumpOf(A)).tables["meta"]?.find((r) => r["k"] === k)?.["v"] ?? null;
    out["page_rows before"] = await meta("page_rows");
    s.bob.c.send({ t: "write", rid: 1, wid: "tabBob.9", ops: [{ op: "set", path: "ticks/zz", data: { done: true } }] });
    out["bob write"] = await s.bob.c.next();
    out["page_rows after the write"] = await meta("page_rows");
    s.bob.c.close();
    out["page_rows after the close"] = await until(
      () => meta("page_rows"),
      (v) => v !== out["page_rows after the write"],
      "page_rows flush",
    );

    // 5. Revoke and removeMember reach their sockets by tag.
    at(R + 2 * MIN, "revoke");
    out["revokeLink Eve"] = await artifactStub(env.ARTIFACT, id("A")).revokeLink(
      { kind: "member", email: AUTHOR },
      linkId("Eve"),
    );
    out["eve"] = await afterClose(s.eve.c);
    out["removeMember editor"] = await artifactStub(env.ARTIFACT, id("A")).removeMember(
      { kind: "member", email: AUTHOR },
      EDITOR,
    );
    out["editor"] = await afterClose(s.editor.c);
    out["A attachments at the end"] = await sockets(A);

    // 6. On B: a follow past its recheckAt closes on its next message; followCut ends one root by tag.
    s.fAlice.c.send({ t: "sub", rid: 2, collection: "items" });
    out["B follow Alice close (recheckAt passed)"] = await s.fAlice.c.closed;
    await artifactStub(env.ARTIFACT, id("B")).followCut({
      from: id("A"),
      root: `m:${midOf("A", AUTHOR)}`,
      mode: "cut",
    });
    out["B follow author after followCut"] = await afterClose(s.fAuthor.c);
    out["B attachments at the end"] = await sockets(B);
    out["C attachments at the end"] = await sockets(C);
    for (const v of Object.values(s)) v.c.close();
    expect(DAY).toBe(86_400_000);
    await golden("sockets.json", goldenJson(out));
    bite("sockets.json", out);
  });
});

// Storage compat, read direction (CODEMAP 8; storage changes only by an approved migration, decision 124): the frozen
// seed (compat-seed.json, what the release writes plus states only production holds) goes in raw, the DOs are evicted,
// and the current code wakes on those rows alone. Every read path of ArtifactDO answers into
// compat-golden/reads-artifact.json; writes that read seeded rows (write marks, the day counters, the edges and their
// vouchers, the links' ends) into reads-writes.json; the trash alarm, restore, a half-done purge and a purged DO into
// reads-lifecycle.json.
import type { WriteOp } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { artifactStub, spaceStub, type ArtifactStub } from "../../src/contracts/stubs.ts";
import { LIST_FILES_LIMIT_MAX, type Caller } from "../../src/contracts/artifact-rpc.ts";
import { type SpaceEntry } from "../../src/contracts/space-rpc.ts";
import {
  artifactPrefixes,
  assetContentType,
  assetKey,
  assetPrefix,
  fileKey,
  STAGED_PREFIX,
  stagedKey,
} from "../../src/contracts/r2-keys.ts";
import { type UploadId } from "../../src/lib/upload-token.ts";
import { extractCacheKey } from "../../src/view/extract/cache.ts";
import { contentFileUrl, contentUrl } from "@kartka/site/address";
import { IMAGE_LIST_NAME } from "../../src/images/extract.ts";
import { readCacheKey } from "../../src/publish/read-cache.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { bites, goldenJson, goldens } from "./compat-golden.ts";
import { CARD, artifactDo, loadSeed, nameSpaceIds, plant, row, spaceDo } from "./compat-seed.ts";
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

const L = "r";
const SEED = loadSeed(L);
const id = (k: keyof typeof CARD): ArtifactId => `${L}${CARD[k]}` as ArtifactId;
const AUTHOR = `author@${L}.seed.example`;
const EDITOR = `editor@${L}.seed.example`;
const { T0 } = SEED;
/** The reader's now: an hour after the seed's last write. Bob's, Eve's, Fay's and Alice's links work; Carol's and Gus's ended. */
const R = T0 + HOUR;

const card = (k: keyof typeof CARD): ArtifactStub => artifactStub(env.ARTIFACT, id(k));
const key = (k: keyof typeof CARD): string => `artifact ${id(k)}`;
const linkId = (k: keyof typeof CARD, person: string): LinkId =>
  row(SEED, key(k), "links", (r) => r["person"] === person)["id"] as LinkId;
const midOf = (k: keyof typeof CARD, email: string): MemberId =>
  row(SEED, key(k), "members", (r) => r["email"] === email)["mid"] as MemberId;

const member = (email: string): Caller => ({ kind: "member", email });
const link = (k: keyof typeof CARD, person: string): Caller => ({ kind: "link", linkId: linkId(k, person) });
const owner = (mid: string, exp = Math.floor(R / 1000) + 3600): Caller => ({
  kind: "owner",
  mid: mid as MemberId,
  exp,
});
const viewLink = (l: LinkId, exp = Math.floor(R / 1000) + 600): Caller => ({
  kind: "view",
  subject: "link",
  linkId: l,
  exp,
});
const viewMember = (mid: string, exp = Math.floor(R / 1000) + 600): Caller => ({
  kind: "view",
  subject: "member",
  mid: mid as MemberId,
  exp,
});

/** FollowClaims as card A's vouch gives them, for the edge to `from`'s target (4.11 item 5). */
function followLink(
  from: ArtifactId,
  l: LinkId,
  level: "view" | "data",
  person: string,
  publisher: string,
  until: number | null = null,
): Caller {
  return { kind: "follow", from, root: "link", rootId: l, level, person, publisher, member: null, until } as Caller;
}
function followOwner(from: ArtifactId, mid: MemberId, email: string, publisher: string): Caller {
  return {
    kind: "follow",
    from,
    root: "member",
    rootId: mid,
    level: "owner",
    person: email.slice(0, email.indexOf("@")),
    publisher,
    member: email,
    until: null,
  } as Caller;
}

function at(t: number, label: string): void {
  ArtifactDO.clock = () => t;
  reseed(label);
}

type Out = Record<string, unknown>;
async function each(out: Out, cases: [string, () => Promise<unknown>][]): Promise<void> {
  for (const [name, f] of cases) {
    if (name in out) throw new Error(`case twice: ${name}`);
    out[name] = await f();
  }
}

async function spaceRows(email: string): Promise<SpaceEntry[]> {
  const s = spaceStub(env.SPACE, email);
  return [...(await s.list()), ...(await s.list({ trashed: true }))].sort((a, b) => (a.id < b.id ? -1 : 1));
}

function stagedPrefixOf(email: string): string {
  return `${STAGED_PREFIX}${env.SPACE.idFromName(email).toString()}/`;
}

async function r2Keys(prefix: string): Promise<string[]> {
  return (await env.BUCKET.list({ prefix })).objects.map((o) => o.key);
}

/** The R2 keys and the Space lists right after seeding, before a test writes (the DOs' Space syncs run in the background). */
let seededKeys: string[] = [];
const seededLists: Out = {};

beforeAll(async () => {
  installRandom();
  await plant(SEED);
  // Only this file's keys: its cards (ids with its letter) and its Spaces' staged prefix.
  const mine = [`/${L}`, stagedPrefixOf(AUTHOR)];
  seededKeys = (await env.BUCKET.list()).objects
    .map((o) => o.key)
    .filter((k) => mine.some((m) => k.includes(m)))
    .sort();
  const sp = spaceStub(env.SPACE, AUTHOR);
  await each(seededLists, [
    ["list", () => sp.list()],
    ["list trashed", () => sp.list({ trashed: true })],
    ["list query плану (Cyrillic, folded)", () => sp.list({ query: "плану" })],
    ["list query '  PLAN ' (trimmed, folded)", () => sp.list({ query: "  PLAN " })],
    ["list query % (no LIKE)", () => sp.list({ query: "%" })],
    ["list query blank", () => sp.list({ query: "   " })],
    ["list editor", () => spaceStub(env.SPACE, EDITOR).list()],
  ]);
});
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("storage compat: the current code reads what the release wrote", () => {
  it("every read path of the Artifact DO", async () => {
    at(R, "reads");
    const A = card("A");
    const authorMid = midOf("A", AUTHOR);
    const editorMid = midOf("A", EDITOR);
    const out: Out = {};
    const persons = ["Alice", "Bob", "Carol", "Dan", "Eve", "Fay", "Gus"];
    await each(out, [
      ["getMeta member author", () => A.getMeta(member(AUTHOR) as never)],
      ["getMeta member editor", () => A.getMeta(member(EDITOR) as never)],
      ["getMeta stranger", () => A.getMeta(member("stranger@example.com") as never)],
      ["getMeta owner token editor", () => A.getMeta(owner(editorMid))],
      ["getMeta view session link Alice", () => A.getMeta(viewLink(linkId("A", "Alice")))],
      ...persons.map((p): [string, () => Promise<unknown>] => [
        `resolveAccess link ${p}`,
        () => A.resolveAccess(link("A", p)),
      ]),
      ["resolveAccess link unknown", () => A.resolveAccess({ kind: "link", linkId: "ZZZZZZZZ" as LinkId })],
      ["resolveAccess member author", () => A.resolveAccess(member(AUTHOR))],
      ["resolveAccess member editor, case and spaces", () => A.resolveAccess(member(` ${EDITOR.toUpperCase()} `))],
      ["resolveAccess owner token author", () => A.resolveAccess(owner(authorMid))],
      ["resolveAccess owner token expired", () => A.resolveAccess(owner(authorMid, Math.floor(R / 1000) - 1))],
      ["resolveAccess owner token unknown mid", () => A.resolveAccess(owner("ZZZZZZZZ"))],
      ["resolveAccess view session member", () => A.resolveAccess(viewMember(editorMid))],
      ["resolveAccess view session link Carol (ended)", () => A.resolveAccess(viewLink(linkId("A", "Carol")))],
      [
        "resolveAccess follow (not a person route)",
        () => A.resolveAccess(followLink(id("B"), linkId("A", "Alice"), "view", "Alice", AUTHOR)),
      ],
      ["getMemberByEmail author", () => A.getMemberByEmail(AUTHOR)],
      ["getMemberByEmail editor, case and spaces", () => A.getMemberByEmail(` ${EDITOR.toUpperCase()} `)],
      ["getMemberByEmail stranger", () => A.getMemberByEmail("stranger@example.com")],
      ["listLinks member author", () => A.listLinks(member(AUTHOR) as never)],
      ["listLinks owner token (links only for the Access caller)", () => A.listLinks(owner(authorMid) as never)],
      ...[
        "items/bread",
        "items/milk",
        "misc/plain",
        "ticks/bread",
        "shared/note",
        "items/bread/notes/n1",
        "nope/x",
      ].map((p): [string, () => Promise<unknown>] => [`dataGet ${p}`, () => A.dataGet(member(AUTHOR), p as never)]),
      ["dataGet link Alice (view)", () => A.dataGet(link("A", "Alice"), "items/bread" as never)],
      ["dataQuery items", () => A.dataQuery(member(AUTHOR), { collection: "items" } as never)],
      [
        "dataQuery items orderBy n desc",
        () => A.dataQuery(member(AUTHOR), { collection: "items", orderBy: { field: "n", dir: "desc" } } as never),
      ],
      [
        "dataQuery items where n >= 2",
        () =>
          A.dataQuery(member(AUTHOR), { collection: "items", where: [{ field: "n", op: ">=", value: 2 }] } as never),
      ],
      [
        "dataQuery items in + orderBy name",
        () =>
          A.dataQuery(member(AUTHOR), {
            collection: "items",
            where: [{ field: "name", op: "in", value: ["Bread", "Eggs"] }],
            orderBy: { field: "name", dir: "asc" },
          } as never),
      ],
      [
        "dataQuery items since 0 (below seq_floor: reset)",
        () => A.dataQuery(member(AUTHOR), { collection: "items" } as never, { since: 0 }),
      ],
      [
        "dataQuery items since 2 (at seq_floor: a feed)",
        () => A.dataQuery(member(AUTHOR), { collection: "items" } as never, { since: 2 }),
      ],
      [
        "dataQuery misc since 13 (a feed with a tombstone)",
        () => A.dataQuery(member(AUTHOR), { collection: "misc" } as never, { since: 13 }),
      ],
      [
        "dataQuery items where n == 10 since 2 (a filtered feed)",
        () =>
          A.dataQuery(member(AUTHOR), { collection: "items", where: [{ field: "n", op: "==", value: 10 }] } as never, {
            since: 2,
          }),
      ],
      [
        "dataQuery items where n == 1 since 0 (a filtered reset)",
        () =>
          A.dataQuery(member(AUTHOR), { collection: "items", where: [{ field: "n", op: "==", value: 1 }] } as never, {
            since: 0,
          }),
      ],
      [
        "dataQuery big maxBytes 4096 (a stub)",
        () => A.dataQuery(member(AUTHOR), { collection: "big" } as never, { maxBytes: 4096 }),
      ],
      ["dataQuery items/bread/notes", () => A.dataQuery(member(AUTHOR), { collection: "items/bread/notes" } as never)],
      [
        "dataQuery items limit 1, then its cursor",
        async () => {
          const q = { collection: "items", limit: 1 } as never;
          const first = await A.dataQuery(member(AUTHOR), q);
          const next = first.ok ? first.next : undefined;
          return { first, second: next === undefined ? null : await A.dataQuery(member(AUTHOR), q, { cursor: next }) };
        },
      ],
      [
        "dataQuery items orderBy name limit 1, then its cursor",
        async () => {
          const q = { collection: "items", orderBy: { field: "name", dir: "desc" }, limit: 1 } as never;
          const first = await A.dataQuery(member(AUTHOR), q);
          const next = first.ok ? first.next : undefined;
          return { first, second: next === undefined ? null : await A.dataQuery(member(AUTHOR), q, { cursor: next }) };
        },
      ],
      ["dataCollections member", () => A.dataCollections(member(AUTHOR))],
      ["dataCollections link Alice", () => A.dataCollections(link("A", "Alice"))],
      ["dataJson link Bob", () => A.dataJson(link("A", "Bob") as never)],
      ["dataJson link Alice items", () => A.dataJson(link("A", "Alice") as never, { collection: "items" })],
      [
        "dataJson link Alice items after bread",
        () => A.dataJson(link("A", "Alice") as never, { collection: "items", after: "items/bread" as never }),
      ],
      ["dataJson owner token since 13", () => A.dataJson(owner(authorMid) as never, { since: 13 })],
      ["dataJson link Bob since 0 (reset)", () => A.dataJson(link("A", "Bob") as never, { since: 0 })],
      [
        "dataJson link Bob since 14 after ticks/bread",
        () => A.dataJson(link("A", "Bob") as never, { since: 14, after: "ticks/bread" as never }),
      ],
      ["dataJson link Carol (ended)", () => A.dataJson(link("A", "Carol") as never)],
      ["dataJson link Dan (revoked)", () => A.dataJson(link("A", "Dan") as never)],
      ["dataJson owner token expired", () => A.dataJson(owner(authorMid, Math.floor(R / 1000) - 1) as never)],
      ["dataJson view session (never)", () => A.dataJson(viewMember(authorMid) as never)],
      ["agentView link Bob", () => A.agentView(link("A", "Bob") as never)],
      ["agentView link Bob head", () => A.agentView(link("A", "Bob") as never, { head: true })],
      ["agentView link Bob preview head", () => A.agentView(link("A", "Bob") as never, { head: true, preview: true })],
      [
        "agentView link Bob after items/bread noOpen",
        () => A.agentView(link("A", "Bob") as never, { after: "items/bread" as never, noOpen: true }),
      ],
      ["agentView link Alice (view)", () => A.agentView(link("A", "Alice") as never)],
      ["agentView owner token", () => A.agentView(owner(authorMid) as never)],
      ["agentView member (the publish orphan check)", () => A.agentView(member(AUTHOR) as never)],
      [
        "agentView head with after (invalid)",
        () => A.agentView(link("A", "Bob") as never, { head: true, after: "items/bread" as never }),
      ],
      ["listFiles member", () => A.listFiles(member(AUTHOR), { limit: LIST_FILES_LIMIT_MAX })],
      ["listFiles link Alice", () => A.listFiles(link("A", "Alice"), { limit: LIST_FILES_LIMIT_MAX })],
      ["getFile link Bob f1", () => A.getFile(link("A", "Bob"), "f000000000000001" as FileId)],
      ["getFile forgotten f3", () => A.getFile(member(AUTHOR), "f000000000000003" as FileId)],
      ["canUpload link Bob", () => A.canUpload(link("A", "Bob"), 1000)],
      ["canUpload link Alice (view)", () => A.canUpload(link("A", "Alice"), 1000)],
      ["vouch link Alice to B", () => A.vouch(link("A", "Alice") as never, id("B"))],
      ["vouch owner token author to C (the editor's edge)", () => A.vouch(owner(authorMid) as never, id("C"))],
      ["vouch link Bob to C counted", () => A.vouch(link("A", "Bob") as never, id("C"), { count: true })],
      ["vouch link Alice to X (no edge)", () => A.vouch(link("A", "Alice") as never, id("X"))],
      ["vouch link Carol (ended) to B", () => A.vouch(link("A", "Carol") as never, id("B"))],
      ["vouch link Alice to A itself", () => A.vouch(link("A", "Alice") as never, id("A"))],
    ]);

    // Follows into B and C, as A's vouches gave them; X's edges, one without a voucher.
    const B = card("B");
    const C = card("C");
    const X = card("X");
    await each(out, [
      ["B getMeta member author", () => B.getMeta(member(AUTHOR) as never)],
      [
        "B dataJson follow link Alice",
        () => B.dataJson(followLink(id("A"), linkId("A", "Alice"), "view", "Alice", AUTHOR) as never),
      ],
      [
        "B agentView follow link Alice",
        () => B.agentView(followLink(id("A"), linkId("A", "Alice"), "view", "Alice", AUTHOR) as never),
      ],
      [
        "B dataJson follow owner root (a member of B)",
        () => B.dataJson(followOwner(id("A"), midOf("A", AUTHOR), AUTHOR, AUTHOR) as never),
      ],
      [
        "B dataJson follow, publisher not a member",
        () => B.dataJson(followLink(id("A"), linkId("A", "Alice"), "view", "Alice", EDITOR) as never),
      ],
      [
        "B dataJson follow from B itself",
        () => B.dataJson(followLink(id("B"), linkId("A", "Alice"), "view", "Alice", AUTHOR) as never),
      ],
      [
        "B dataJson follow root ended",
        () => B.dataJson(followLink(id("A"), linkId("A", "Bob"), "data", "Bob", AUTHOR, R - 1) as never),
      ],
      [
        "C dataJson follow link Bob (the editor's edge)",
        () => C.dataJson(followLink(id("A"), linkId("A", "Bob"), "data", "Bob", EDITOR, T0 + 8 * DAY) as never),
      ],
      [
        "C dataJson follow, publisher the author (not a member of C)",
        () => C.dataJson(followLink(id("A"), linkId("A", "Bob"), "data", "Bob", AUTHOR) as never),
      ],
      [
        "X vouch link Zoe to B (no voucher)",
        () => X.vouch({ kind: "link", linkId: "AAAAAAAA" as LinkId } as never, id("B")),
      ],
      ["X vouch link Zoe to C", () => X.vouch({ kind: "link", linkId: "AAAAAAAA" as LinkId } as never, id("C"))],
      [
        "X agentView link Zoe head",
        () => X.agentView({ kind: "link", linkId: "AAAAAAAA" as LinkId } as never, { head: true }),
      ],
      ["X dataGet notes/x", () => X.dataGet(member(AUTHOR), "notes/x" as never)],
    ]);

    // Reads write nothing: every seeded DO is still exactly its seed.
    for (const k of ["A", "B", "C", "X"] as const) {
      const now = await goldenDumpOf(artifactDo(id(k)));
      expect(now, `reads wrote to ${k}`).toEqual(SEED.dumps[key(k)]);
    }
    // A DO that never held a card answers not_found and writes nothing when it wakes: no table (item B10).
    const fresh = `${L}f0000000010` as ArtifactId;
    out["fresh DO resolveAccess"] = await artifactStub(env.ARTIFACT, fresh).resolveAccess(member(AUTHOR));
    out["fresh DO storage"] = await goldenDumpOf(artifactDo(fresh));
    await golden("reads-artifact.json", goldenJson(out));
    bite("reads-artifact.json", out);
  });

  it("sockets on the seeded rows: welcome, changes since, reset below seq_floor, and every refusal", async () => {
    at(R, "sockets");
    const A = card("A");
    const authorMid = midOf("A", AUTHOR);
    const out: Out = {};
    const open = async (name: string, claims: unknown, hello: unknown): Promise<void> => {
      reseed(name);
      const c = new Client(await A.fetch(upgrade(claims)));
      if (hello !== null) c.send(hello);
      const first = await c.next();
      out[name] = maskTokens(first);
      if (first.t === "bye") out[`${name}: close`] = await c.closed;
      c.close();
    };
    await open("link Bob hello", { kind: "link", linkId: linkId("A", "Bob") }, { t: "hello" });
    await open("link Bob hello since 13", { kind: "link", linkId: linkId("A", "Bob") }, { t: "hello", since: 13 });
    await open(
      "link Bob hello since 1 (below seq_floor)",
      { kind: "link", linkId: linkId("A", "Bob") },
      { t: "hello", since: 1 },
    );
    await open(
      "owner token hello since 16",
      { kind: "owner", mid: authorMid, exp: Math.floor(R / 1000) + 60 },
      { t: "hello", since: 16 },
    );
    await open(
      "view session member hello since 17",
      { kind: "view", subject: "member", mid: midOf("A", EDITOR), exp: Math.floor(R / 1000) + 60 },
      { t: "hello", since: 17 },
    );
    await open("link Carol (ended)", { kind: "link", linkId: linkId("A", "Carol") }, null);
    await open("link Dan (revoked)", { kind: "link", linkId: linkId("A", "Dan") }, null);
    await open("link unknown", { kind: "link", linkId: "ZZZZZZZZ" }, null);
    await open("owner token expired", { kind: "owner", mid: authorMid, exp: Math.floor(R / 1000) - 1 }, null);
    await open("owner token unknown mid", { kind: "owner", mid: "ZZZZZZZZ", exp: Math.floor(R / 1000) + 60 }, null);
    await open(
      "view session link Gus (ended)",
      { kind: "view", subject: "link", linkId: linkId("A", "Gus"), exp: Math.floor(R / 1000) + 60 },
      null,
    );
    // A sub of a seeded collection, in frames.
    const c = new Client(await A.fetch(upgrade({ kind: "link", linkId: linkId("A", "Alice") })));
    c.send({ t: "hello" });
    await c.next();
    c.send({ t: "sub", rid: 7, collection: "items" });
    out["link Alice sub items"] = await c.next();
    c.close();
    await golden("reads-sockets.json", goldenJson(out));
    bite("reads-sockets.json", out);
  });

  it("writes that read seeded rows: write marks, day counters, edges and vouchers, link ends", async () => {
    at(R, "writes");
    const A = card("A");
    const out: Out = {};
    const set = (path: string, data: Record<string, unknown>): WriteOp => ({ op: "set", path, data }) as WriteOp;
    const upd = (path: string, data: Record<string, unknown>, ifVersion: number): WriteOp =>
      ({ op: "update", path, data, ifVersion }) as WriteOp;

    // A page write replayed from the seeded mark tabBob:2, a new one, then the socket closes (page_rows 2 + 1).
    const c = new Client(await A.fetch(upgrade({ kind: "link", linkId: linkId("A", "Bob") })));
    c.send({ t: "hello", since: 17 });
    await c.next();
    c.send({ t: "write", rid: 1, wid: "tabBob.2", ops: [{ op: "update", path: "ticks/bread", data: { at: 3 } }] });
    out["socket write tabBob.2 (seeded mark: replayed)"] = await c.next();
    c.send({ t: "write", rid: 2, wid: "tabBob.3", ops: [set("ticks/milk", { done: false })] });
    out["socket write tabBob.3"] = await c.next();
    c.close();
    const meta = (k: string) => async () =>
      (await goldenDumpOf(artifactDo(id("A")))).tables["meta"]?.find((r) => r["k"] === k)?.["v"] ?? null;
    out["page_rows after the close"] = await until(meta("page_rows"), (v) => v !== '{"d":44209,"n":2}', "page_rows");

    await each(out, [
      [
        "dataWrite agent0008x.9 (seeded mark: replayed)",
        () => A.dataWrite(member(AUTHOR), [upd("shared/note", { n: 9 }, 9)], { writeId: "agent0008x.9" }),
      ],
      [
        "dataWrite agent0000x.1 (its mark dropped out: applied)",
        () => A.dataWrite(member(AUTHOR), [upd("shared/note", { n: 10 }, 9)], { writeId: "agent0000x.1" }),
      ],
      [
        "dataWrite agentAAAA.1 on items/bread (seeded mark: replayed)",
        () => A.dataWrite(member(AUTHOR), [upd("items/bread", { n: 5 }, 1)], { writeId: "agentAAAA.1" }),
      ],
      [
        "dataWrite set on a live document without ifVersion (conflict)",
        () => A.dataWrite(member(AUTHOR), [set("items/bread", { n: 6 })]),
      ],
      [
        "dataWrite set on the purged tombstone items/milk (ifVersion 0)",
        () =>
          A.dataWrite(member(AUTHOR), [
            { op: "set", path: "items/milk", data: { name: "Milk" }, ifVersion: 0 } as WriteOp,
          ]),
      ],
      [
        "dataWrite set on the tombstone misc/plain (ifVersion 2)",
        () =>
          A.dataWrite(member(AUTHOR), [
            { op: "set", path: "misc/plain", data: { back: true }, ifVersion: 2 } as WriteOp,
          ]),
      ],
      [
        "recordFile link Bob f4",
        () =>
          A.recordFile(link("A", "Bob"), {
            id: "f000000000000004" as FileId,
            name: "x.pdf",
            type: "application/pdf",
            size: 77,
          }),
      ],
      [
        "createLink Hal",
        () => A.createLink(member(AUTHOR) as never, { person: "Hal", level: "data", expiresAt: R + DAY }),
      ],
      ["revokeLink Dan again", () => A.revokeLink(member(AUTHOR) as never, linkId("A", "Dan"))],
      [
        "extendLink Carol (ended)",
        () => A.extendLink(member(AUTHOR) as never, linkId("A", "Carol"), { by: 86_400, fromNow: false }),
      ],
      [
        "extendLink Bob +1 day from his end",
        () => A.extendLink(member(AUTHOR) as never, linkId("A", "Bob"), { by: 86_400, fromNow: false }),
      ],
      [
        "extendLink Alice from now (no end yet)",
        () => A.extendLink(member(AUTHOR) as never, linkId("A", "Alice"), { by: 86_400, fromNow: true }),
      ],
      [
        "commitVersion v3 by the author: B kept, C dropped, D added",
        () =>
          A.commitVersion(member(AUTHOR), {
            baseVersion: 2,
            rev: "v3-aaaaaaaa" as Revision,
            manifest: [{ path: "index.html", size: 9, type: assetContentType("index.html"), sha256: "e".repeat(64) }],
            links: [id("B"), `${L}d0000000011` as ArtifactId],
            uploaded: { files: 1, bytes: 1 },
          }),
      ],
      [
        "commitVersion stale base (conflict)",
        () =>
          A.commitVersion(member(AUTHOR), {
            baseVersion: 2,
            rev: "v3-bbbbbbbb" as Revision,
            manifest: [{ path: "index.html", size: 9, type: assetContentType("index.html"), sha256: "e".repeat(64) }],
          }),
      ],
      ["removeMember editor by the author", () => A.removeMember(member(AUTHOR) as never, EDITOR)],
      ["addMember editor again", () => A.addMember(member(AUTHOR) as never, EDITOR)],
    ]);
    out["A storage after"] = await goldenDumpOf(artifactDo(id("A")));

    // X's page_rows and agent_uploads are of an older day: today's counters start at zero.
    at(R + MIN, "x writes");
    const X = card("X");
    const z = new Client(await X.fetch(upgrade({ kind: "link", linkId: "AAAAAAAA" })));
    z.send({ t: "hello" });
    await z.next();
    z.send({ t: "write", rid: 1, wid: "tab9.2", ops: [{ op: "update", path: "notes/x", data: { y: 1 } }] });
    out["X socket write tab9.2 (seeded mark: replayed)"] = await z.next();
    z.send({ t: "write", rid: 2, wid: "tab9.3", ops: [{ op: "update", path: "notes/x", data: { y: 2 } }] });
    out["X socket write tab9.3"] = await z.next();
    z.close();
    const xMeta = async () =>
      (await goldenDumpOf(artifactDo(id("X")))).tables["meta"]?.find((r) => r["k"] === "page_rows")?.["v"] ?? null;
    await until(
      xMeta,
      (v) => typeof v === "string" && !v.startsWith(`{"d":${Math.floor(SEED.S / DAY)},`),
      "X page_rows",
    );
    out["X dataWrite @l mark of the seed (MCP with a link ref: replayed)"] = await X.dataWrite(
      { kind: "link", linkId: "AAAAAAAA" as LinkId },
      [{ op: "update", path: "notes/x", data: { y: 3 }, ifVersion: 5 } as WriteOp],
      { writeId: "agentLink01.4" },
    );
    out["X commitVersion with uploads (agent_uploads of an older day: zero)"] = await X.commitVersion(member(AUTHOR), {
      baseVersion: 1,
      rev: "v2-cccccccc" as Revision,
      manifest: [{ path: "index.html", size: 9, type: assetContentType("index.html"), sha256: "e".repeat(64) }],
      links: [id("B")],
      reach: null,
      uploaded: { files: 1, bytes: 1 },
    });
    out["X storage after"] = await goldenDumpOf(artifactDo(id("X")));
    await golden("reads-writes.json", goldenJson(out));
    bite("reads-writes.json", out);
  });

  it("the trash alarm, restore, a half-done purge and a purged DO", async () => {
    const out: Out = {};
    const T = card("T");
    const tStub = artifactDo(id("T"));
    const trashedAt = Number(row(SEED, key("T"), "meta", (r) => r["k"] === "trashed_at")["v"]);
    const due = trashedAt + 30 * DAY;
    at(R, "trash reads");
    await each(out, [
      ["T getMeta author (trashed)", () => T.getMeta(member(AUTHOR) as never)],
      ["T resolveAccess author", () => T.resolveAccess(member(AUTHOR))],
      ["T dataJson owner token", () => T.dataJson(owner(midOf("T", AUTHOR)) as never)],
      [
        "T alarm before due (re-arms)",
        async () => ({ ran: await runDurableObjectAlarm(tStub), alarm: (await goldenDumpOf(tStub)).alarm, due }),
      ],
    ]);
    at(due, "purge T");
    out["T alarm when due"] = await runDurableObjectAlarm(tStub);
    out["T storage after the purge"] = await goldenDumpOf(tStub);
    out["R2 after the purge of T"] = {
      t: [...(await r2Keys(`a/${id("T")}/`)), ...(await r2Keys(`f/${id("T")}/`))],
      a: [...(await r2Keys(`a/${id("A")}/`)), ...(await r2Keys(`f/${id("A")}/`))],
    };
    out["T Space row of the author"] = (
      await until(
        () => spaceRows(AUTHOR),
        (v) => !v.some((e) => e.id === id("T")),
        "T removed",
      )
    ).some((e) => e.id === id("T"));
    out["T after: resolveAccess, create"] = {
      access: await T.resolveAccess(member(AUTHOR)),
      create: await T.create({
        id: id("T"),
        title: "Again",
        author: AUTHOR,
        rev: "v1-aaaaaaaa" as Revision,
        manifest: [{ path: "index.html", size: 1, type: assetContentType("index.html"), sha256: "a".repeat(64) }],
      }),
    };

    // U: restored before its alarm.
    at(R, "restore U");
    const U = card("U");
    out["U restore"] = await U.restore(member(AUTHOR) as never);
    out["U storage after"] = await goldenDumpOf(artifactDo(id("U")));
    out["U Space row"] = (
      await until(
        () => spaceRows(AUTHOR),
        (v) => v.some((e) => e.id === id("U") && e.trashedAt === null),
        "U restored",
      )
    ).find((e) => e.id === id("U"));

    // P: a purge that failed midway: restore stays refused; its armed retry finishes.
    const P = card("P");
    const pStub = artifactDo(id("P"));
    at(trashedAt + DAY, "P restore");
    out["P restore (purging marker)"] = await P.restore(member(AUTHOR) as never);
    at(due + HOUR, "P retry");
    out["P alarm retry"] = await runDurableObjectAlarm(pStub);
    out["P storage after"] = await goldenDumpOf(pStub);
    out["R2 of P after"] = [...(await r2Keys(`a/${id("P")}/`)), ...(await r2Keys(`f/${id("P")}/`))];

    // G: purged by the release; only `gone` stays, and nothing re-creates tables.
    at(R, "gone");
    const G = card("G");
    const gStub = artifactDo(id("G"));
    const sock = async (claims: unknown) => {
      const c = new Client(await G.fetch(upgrade(claims)));
      const m = await c.next();
      return { first: m, close: await c.closed };
    };
    await each(out, [
      ["G resolveAccess", () => G.resolveAccess(member(AUTHOR))],
      ["G getMeta", () => G.getMeta(member(AUTHOR) as never)],
      ["G getMemberByEmail", () => G.getMemberByEmail(AUTHOR)],
      ["G dataJson link", () => G.dataJson({ kind: "link", linkId: "abcdefgh" as LinkId } as never)],
      [
        "G agentView owner",
        () => G.agentView({ kind: "owner", mid: "abcdefgh" as MemberId, exp: Math.floor(R / 1000) + 60 } as never),
      ],
      ["G socket link", () => sock({ kind: "link", linkId: "abcdefgh" })],
      ["G socket owner", () => sock({ kind: "owner", mid: "abcdefgh", exp: Math.floor(R / 1000) + 60 })],
      [
        "G create",
        () =>
          G.create({
            id: id("G"),
            title: "Again",
            author: AUTHOR,
            rev: "v1-aaaaaaaa" as Revision,
            manifest: [{ path: "index.html", size: 1, type: assetContentType("index.html"), sha256: "a".repeat(64) }],
          }),
      ],
      ["G alarm", () => runDurableObjectAlarm(gStub)],
    ]);
    expect(await goldenDumpOf(gStub)).toEqual(SEED.dumps[key("G")]);
    await golden("reads-lifecycle.json", goldenJson(out));
    bite("reads-lifecycle.json", out);
  });
  it("the Space DO: lists, every upload path and refusal, the 24-hour purge, and Spaces of schema 1 and 2", async () => {
    at(R, "space");
    const out: Out = { ...seededLists };
    const sp = spaceStub(env.SPACE, AUTHOR);
    const up = (path: string) => row(SEED, `space ${AUTHOR}`, "uploads", (r) => r["path"] === path);
    const uid = (path: string) => up(path)["id"] as UploadId;
    const hash = (path: string) => up(path)["token_hash"] as string;
    const N = T0 + 5 * MIN;
    const A = id("A");
    await each(out, [
      ["uploadFind img/a.png", () => sp.uploadFind(uid("img/a.png"), hash("img/a.png"), N)],
      [
        "uploadFind img/a.png at its token_exp",
        () => sp.uploadFind(uid("img/a.png"), hash("img/a.png"), T0 + 15 * MIN),
      ],
      ["uploadFind img/a.png wrong hash", () => sp.uploadFind(uid("img/a.png"), "0".repeat(64), N)],
      ["uploadFind d.jpg (used)", () => sp.uploadFind(uid("d.jpg"), hash("d.jpg"), N)],
      ["uploadFind c.txt (stored, leased)", () => sp.uploadFind(uid("c.txt"), hash("c.txt"), N)],
      ["uploadsClaim img/a.png (pending)", () => sp.uploadsClaim([uid("img/a.png")], A, N, "v3-read0001")],
      [
        "uploadsClaim img/a.png (pending, token expired)",
        () => sp.uploadsClaim([uid("img/a.png")], A, T0 + 15 * MIN, "v3-read0001"),
      ],
      [
        "uploadsClaim old.png (older than 24 hours: purged by this call)",
        () => sp.uploadsClaim([uid("old.png")], A, N, "v3-read0001"),
      ],
      [
        "R2 staged keys after the purge",
        async () => nameSpaceIds(JSON.stringify(await r2Keys(stagedPrefixOf(AUTHOR))), [AUTHOR]),
      ],
      ["uploadsClaim e.webp twice", () => sp.uploadsClaim([uid("e.webp"), uid("e.webp")], A, N, "v3-read0001")],
      ["uploadsClaim d.jpg (used)", () => sp.uploadsClaim([uid("d.jpg")], A, N, "v3-read0001")],
      ["uploadsClaim e.webp for B (declared for A)", () => sp.uploadsClaim([uid("e.webp")], id("B"), N, "v3-read0001")],
      ["uploadsClaim c.txt (seeded lease running)", () => sp.uploadsClaim([uid("c.txt")], A, N, "v3-read0001")],
      [
        "uploadStored img/a.png",
        () =>
          sp.uploadStored(uid("img/a.png"), hash("img/a.png"), { size: 90, sha256: "a".repeat(64), cleaned: true }, N),
      ],
      [
        "uploadStored img/a.png again (keeps the first values)",
        () =>
          sp.uploadStored(uid("img/a.png"), hash("img/a.png"), { size: 91, sha256: "b".repeat(64), cleaned: false }, N),
      ],
      [
        "uploadStored d.jpg (used)",
        () => sp.uploadStored(uid("d.jpg"), hash("d.jpg"), { size: 1, sha256: "b".repeat(64), cleaned: false }, N),
      ],
      [
        "uploadsClaim e.webp, f.gif (no artifact), b.mp4, img/a.png for A",
        () => sp.uploadsClaim([uid("e.webp"), uid("f.gif"), uid("b.mp4"), uid("img/a.png")], A, N, "v3-read0001"),
      ],
      ["uploadsClaim e.webp again (just leased)", () => sp.uploadsClaim([uid("e.webp")], A, N + MIN, "v3-read0002")],
      [
        "uploadsClaim c.txt after the seeded lease ended",
        () => sp.uploadsClaim([uid("c.txt")], A, T0 + 9 * MIN, "v3-read0003"),
      ],
      [
        "uploadsRelease e.webp with another nonce (kept)",
        async () => (await sp.uploadsRelease([uid("e.webp")], "v3-other"), "done"),
      ],
      [
        "uploadsRelease of v3-read0001",
        async () => (
          await sp.uploadsRelease([uid("e.webp"), uid("f.gif"), uid("b.mp4"), uid("img/a.png")], "v3-read0001"), "done"
        ),
      ],
      [
        "uploadsUse e.webp, d.jpg (already used)",
        async () => (await sp.uploadsUse([uid("e.webp"), uid("d.jpg")]), "done"),
      ],
      [
        "R2 staged keys after the use",
        async () => nameSpaceIds(JSON.stringify(await r2Keys(stagedPrefixOf(AUTHOR))), [AUTHOR]),
      ],
      [
        "uploadsCreate one file (counts the seeded rows)",
        () => sp.uploadsCreate([{ path: "g.png", size: 5, sha256: "c".repeat(64), type: "image/png" }], A, N),
      ],
    ]);
    // The artifacts rows are left out: the other tests' Space syncs run in the background.
    const after = await goldenDumpOf(spaceDo(AUTHOR));
    out["author Space storage after (no artifacts rows)"] = {
      ...after,
      tables: { ...after.tables, artifacts: "<left out>" },
    };
    // Spaces left by releases before the uploads table (v1) and before its claim columns (v2): they migrate on wake.
    const v1 = `v1@${L}.seed.example`;
    const v2 = `v2@${L}.seed.example`;
    out["v1 list"] = await spaceStub(env.SPACE, v1).list();
    out["v1 storage after"] = await goldenDumpOf(spaceDo(v1));
    const f = row(SEED, `space ${v2}`, "uploads", () => true);
    out["v2 uploadFind f.gif"] = await spaceStub(env.SPACE, v2).uploadFind(
      f["id"] as UploadId,
      f["token_hash"] as string,
      T0 + 2 * MIN,
    );
    out["v2 uploadsClaim f.gif"] = await spaceStub(env.SPACE, v2).uploadsClaim(
      [f["id"] as UploadId],
      A,
      T0 + 2 * MIN,
      "v3-v2claim",
    );
    out["v2 storage after"] = await goldenDumpOf(spaceDo(v2));
    await golden("reads-space.json", nameSpaceIds(goldenJson(out), [AUTHOR, EDITOR, v1, v2]));
    bite("reads-space.json", out, (v) => nameSpaceIds(goldenJson(v), [AUTHOR, EDITOR, v1, v2]));
  });

  it("the R2 and cache key layout", async () => {
    const A = id("A");
    const rev = "v2-ffffffff" as Revision;
    const out = {
      assetPrefix: assetPrefix(A, rev),
      assetKey: assetKey(A, rev, "img/a.png" as never),
      fileKey: fileKey(A, "f000000000000001" as FileId),
      artifactPrefixes: artifactPrefixes(A),
      stagedKey: nameSpaceIds(
        stagedKey(env.SPACE.idFromName(AUTHOR).toString(), "0nw855XVTDJZtjnljZ9c5g" as UploadId),
        [AUTHOR],
      ),
      imageList: assetKey(A, rev, IMAGE_LIST_NAME as never),
      contentUrl: contentUrl(A, "<ct>", rev, "index.html" as never),
      contentFileUrl: contentFileUrl(A, "<ct>", rev, "f000000000000001" as FileId),
      extractCacheKey: extractCacheKey(A, rev),
      readCacheKey: readCacheKey(A, rev, "img/a b.png"),
      seeded: JSON.parse(nameSpaceIds(JSON.stringify(seededKeys), [AUTHOR])) as unknown,
    };
    await golden("r2-keys.json", goldenJson(out));
    bite("r2-keys.json", out);
  });
});

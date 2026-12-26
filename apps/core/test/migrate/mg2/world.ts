// MG2's seed world (decision 124 Q6; test/migrate/README.md, "MG2"): cards that the release before MG2 (Artifact
// schema 2, MG1's release) writes through its own paths, the reads of their day counters and ceilings that must answer
// the same after the migration, and the writes that count. One module serves both sides:
// - seed.make.ts runs it in a worktree of the base release and records seed.json (the dumps, the reads, the writes);
// - ../mg2.test.ts plants those dumps raw, wakes the current code on them, and runs the same reads and writes.
// `build` runs only in the base release. `readAll`, `actAll` and `oddAll` run in both, so they use only what both hold:
// the RPC surface, the sockets, the cloudflare:test helpers, test/do/compat-support.ts, the DO's clock seam, and the
// card's day reads of MetaRepo (`pageRows`, `agentUploads`, as DailyBudget reads them). No RPC answer shows a counter,
// so the reads take each counter where the budget takes it, and the ceilings show what the budget does with it.
//
// The cards (ids of this world only; D is the UTC day of T0):
//   E  empty: no counter was ever set
//   B  a target: reach data
//   F  full: members, share links (working, revoked, expiring), documents, a page write over a link's socket
//      (page_rows), a person's file, agent uploads in create and in a commit (agent_uploads), an edge to B and the
//      author's staged uploads
//   Y  yesterday's counters (day D - 1): a page write, a person's file and agent uploads, all of the day before
//   L  agent uploads at both ceilings: 10,000 files and 1 GiB today, in 100 commits
//   N  agent uploads one below both ceilings: 9,999 files and 1 GiB - 1 B
//   P  page rows at the ceiling (1,000,000): the release's own writer stores 999,997 (a million page writes take too
//      long for a seed), then three page writes over a socket and its close flush the last rows
import { ROWS_PER_DAY_MAX, type WriteOp } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId, Revision } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  LIST_FILES_LIMIT_MAX,
  type Caller,
  type LinkRow,
  type MemberCaller,
  type MemberRow,
} from "../../../src/contracts/artifact-rpc.ts";
import { assetContentType, type Manifest } from "../../../src/contracts/r2-keys.ts";
import { artifactStub, spaceStub } from "../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import type { RootClaims } from "../../../src/tokens/mac.ts";
import {
  Client,
  DAY,
  MIN,
  dumpOf,
  reseed,
  seedStorage,
  until,
  upgrade,
  type StorageDump,
} from "../../do/compat-support.ts";
import { whenSpaceSynced } from "../../support/sync.ts";

export const AUTHOR = "author@mg2.example";
export const EDITOR = "editor@mg2.example";
/** Far in the future, so no trash alarm and no link end comes due during a run. */
export const T0 = Date.UTC(2093, 4, 5, 10, 0, 0);
/** The UTC day of T0, as the budget numbers days. */
export const D = Math.floor(T0 / DAY);

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const ID = {
  E: "m2e000000001",
  B: "m2b000000002",
  F: "m2f000000003",
  Y: "m2y000000004",
  L: "m2l000000005",
  N: "m2n000000006",
  P: "m2p000000007",
} as const satisfies Record<string, string>;
type Card = keyof typeof ID;
const CARDS = Object.keys(ID) as Card[];
const id = (k: Card): ArtifactId => ID[k] as ArtifactId;

/** Every DO this world writes, as compat-support's dump keys name them. */
export const KEYS: readonly string[] = [...CARDS.map((k) => `artifact ${ID[k]}`), `space ${AUTHOR}`, `space ${EDITOR}`];

const member = (email: string): MemberCaller => ({ kind: "member", email });
const linkOf = (l: LinkRow): Caller => ({ kind: "link", linkId: l.id as LinkId }) as Caller;
/** One index.html; `c` is a hex digit, repeated as its sha256. */
const index = (c: string): Manifest => [
  { path: "index.html", size: 120, type: assetContentType("index.html"), sha256: c.repeat(64) },
];
const set = (path: string, data: Record<string, unknown>): WriteOp => ({ op: "set", path, data }) as WriteOp;
const stubOf = (k: Card) => artifactStub(env.ARTIFACT, id(k));
const rawOf = (name: string): DurableObjectStub => env.ARTIFACT.get(env.ARTIFACT.idFromName(name));
/** Version `v`'s rev of card `k`: the card's letter eight times. */
const revOf = (k: Card, v: number): Revision => `v${v}-${k.toLowerCase().repeat(8)}` as Revision;

/** One step: the DO clock stands at `t`, and the ids minted in it come from a PRNG seeded with `label`. */
export function at(t: number, label: string): void {
  ArtifactDO.clock = () => t;
  reseed(label);
}

function ok<T extends { ok: boolean }>(r: T, what: string): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

/** The ids and rows a read or a write of this world needs, all from the world's own answers. */
export type Handles = {
  authorOf: Record<Card, MemberRow>;
  links: Record<"alice" | "bob" | "carol" | "dan" | "yul" | "lou" | "nan" | "pat", LinkRow>;
};

/** The day reads of the card's MetaRepo, in both releases (meta.ts): what DailyBudget.load takes from storage. */
type DayReads = {
  pageRows(day: number): number;
  agentUploads(day: number): { d: number; n: number; b: number };
};
/** The release's own writer of `page_rows` (meta.ts setPageRows), which DailyBudget's flush calls. Base release only. */
type PageRowsWriter = { setPageRows(day: number, n: number): void };
const metaOf = (i: ArtifactDO): DayReads & PageRowsWriter =>
  (i as unknown as { card: { meta: DayReads & PageRowsWriter } }).card.meta;

/** The day counters of a card as the budget reads them: the day before D, D and the day after. */
async function countersOf(name: string): Promise<Record<string, unknown>> {
  return runInDurableObject(rawOf(name), (i: ArtifactDO) => {
    const m = metaOf(i);
    const out: Record<string, unknown> = {};
    for (const [label, day] of [
      ["D-1", D - 1],
      ["D", D],
      ["D+1", D + 1],
    ] as const)
      out[label] = { pageRows: m.pageRows(day), agentUploads: m.agentUploads(day) };
    return out;
  });
}

/** Today's page rows of a card: the flush after a socket's close has landed once this changes. */
const pageRowsOn = (name: string, day: number): Promise<number> =>
  runInDurableObject(rawOf(name), (i: ArtifactDO) => metaOf(i).pageRows(day));

/**
 * A page write over the socket of link `l` (each op one document row), then the close, whose handler stores the
 * rows the socket's attachment still held. Returns the write's ack; waits until the day's page rows are `expect`.
 */
async function pageWrite(
  k: Card,
  l: LinkRow,
  wid: string,
  ops: WriteOp[],
  day: number,
  expect: number,
): Promise<unknown> {
  const sock = new Client(await stubOf(k).fetch(upgrade({ kind: "link", linkId: l.id })));
  sock.send({ t: "hello" });
  await sock.next();
  sock.send({ t: "write", rid: 1, wid, ops });
  const ack = await sock.next();
  sock.close();
  await until(
    () => pageRowsOn(ID[k], day),
    (n) => n === expect,
    `page rows of ${k}`,
  );
  return ack;
}

/** Commits the next version of `k` by `who` with `uploaded` (as publish does after it copied agent uploads). */
async function commit(k: Card, who: string, base: number, uploaded?: { files: number; bytes: number }) {
  return stubOf(k).commitVersion(member(who), {
    baseVersion: base,
    rev: revOf(k, base + 1),
    manifest: index(((base + 1) % 10).toString()),
    ...(uploaded === undefined ? {} : { uploaded }),
  });
}

/** Makes every card through the release's own write paths. The clock and the PRNG are the caller's (installRandom). */
export async function build(): Promise<Handles> {
  const authorOf = {} as Record<Card, MemberRow>;
  const create = async (k: Card, t: number, extra: Record<string, unknown> = {}): Promise<void> => {
    at(t, `create ${k}`);
    const r = ok(
      await stubOf(k).create({
        id: id(k),
        title: `MG2 ${k}`,
        author: AUTHOR,
        rev: revOf(k, 1),
        manifest: index("1"),
        ...extra,
      }),
      `create ${k}`,
    );
    authorOf[k] = r.member;
  };
  const link = async (k: Card, t: number, person: string, level: "view" | "data", expiresAt: number | null) => {
    at(t, `link ${k} ${person}`);
    return ok(await stubOf(k).createLink(member(AUTHOR), { person, level, expiresAt }), `${k} ${person}`).link;
  };

  await create("E", T0);
  await create("B", T0, { reach: "data" });

  // F: full.
  await create("F", T0 + MIN, { links: [id("B")], reach: "view", uploaded: { files: 1, bytes: 120 } });
  at(T0 + 2 * MIN, "editor F");
  ok(await stubOf("F").addMember(member(AUTHOR), EDITOR), "editor F");
  at(T0 + 3 * MIN, "write F");
  ok(
    await stubOf("F").dataWrite(member(AUTHOR), [set("items/bread", { n: 1 }), set("items/milk", { n: 2 })], {
      writeId: "agentMG2A.1",
    }),
    "write F",
  );
  const alice = await link("F", T0 + 4 * MIN, "Alice", "view", null);
  const bob = await link("F", T0 + 5 * MIN, "Bob", "data", null);
  const carol = await link("F", T0 + 6 * MIN, "Carol", "data", T0 + DAY);
  const dan = await link("F", T0 + 7 * MIN, "Dan", "view", null);
  at(T0 + 8 * MIN, "revoke Dan");
  ok(await stubOf("F").revokeLink(member(AUTHOR), dan.id), "revoke Dan");
  at(T0 + 9 * MIN, "Bob writes F");
  await pageWrite("F", bob, "tabBob.1", [set("ticks/bread", { done: true })], D, 1);
  at(T0 + 10 * MIN, "file F");
  ok(
    await stubOf("F").recordFile(linkOf(bob), {
      id: "f0000000000mg201" as FileId,
      name: "receipt.jpg",
      type: "image/jpeg",
      size: 2048,
    }),
    "file F",
  );
  at(T0 + 11 * MIN, "commit F v2");
  ok(
    await stubOf("F").commitVersion(member(EDITOR), {
      baseVersion: 1,
      rev: revOf("F", 2),
      manifest: index("2"),
      links: [id("B")],
      uploaded: { files: 2, bytes: 50 },
    }),
    "commit F v2",
  );
  reseed("uploads");
  ok(
    await spaceStub(env.SPACE, AUTHOR).uploadsCreate(
      [
        { path: "img/a.png", size: 100, sha256: "1".repeat(64), type: assetContentType("img/a.png") },
        { path: "b.txt", size: 30, sha256: "2".repeat(64), type: assetContentType("b.txt") },
      ],
      id("F"),
      T0 + 12 * MIN,
    ),
    "uploads",
  );

  // Y: every counter of the day before.
  const y = T0 - DAY;
  await create("Y", y, { uploaded: { files: 3, bytes: 300 } });
  const yul = await link("Y", y + MIN, "Yul", "data", null);
  at(y + 2 * MIN, "Yul writes Y");
  await pageWrite("Y", yul, "tabYul.1", [set("notes/a", { a: 1 }), set("notes/b", { b: 2 })], D - 1, 2);
  at(y + 3 * MIN, "file Y");
  ok(
    await stubOf("Y").recordFile(linkOf(yul), {
      id: "f0000000000mg202" as FileId,
      name: "old.pdf",
      type: "application/pdf",
      size: 100,
    }),
    "file Y",
  );

  // L: both upload ceilings reached by commits (at most 100 files and 250 MiB each).
  const fill = async (k: Card, files: number, bytes: number): Promise<void> => {
    const per = 250 * MiB;
    let left = { files, bytes };
    for (let v = 1; left.files > 0 || left.bytes > 0; v++) {
      const step = { files: Math.min(100, left.files), bytes: Math.min(per, left.bytes) };
      at(T0 + 20 * MIN, `fill ${k} v${v + 1}`);
      ok(await commit(k, AUTHOR, v, step), `fill ${k} v${v + 1}`);
      left = { files: left.files - step.files, bytes: left.bytes - step.bytes };
    }
  };
  await create("L", T0 + 19 * MIN);
  const lou = await link("L", T0 + 19 * MIN, "Lou", "data", null);
  await fill("L", 10_000, GiB);
  // N: one file and one byte below them.
  await create("N", T0 + 19 * MIN);
  const nan = await link("N", T0 + 19 * MIN, "Nan", "data", null);
  await fill("N", 9_999, GiB - 1);

  // P: page rows at the ceiling. The release's own writer stores all but three; the close of the socket flushes them.
  await create("P", T0 + 21 * MIN);
  const pat = await link("P", T0 + 21 * MIN, "Pat", "data", null);
  await runInDurableObject(rawOf(ID.P), (i: ArtifactDO) => metaOf(i).setPageRows(D, ROWS_PER_DAY_MAX - 3));
  at(T0 + 22 * MIN, "Pat writes P");
  await pageWrite("P", pat, "tabPat.1", [set("rows/a", {}), set("rows/b", {}), set("rows/c", {})], D, ROWS_PER_DAY_MAX);

  await whenSpaceSynced(...Object.values(ID));
  return { authorOf, links: { alice, bob, carol, dan, yul, lou, nan, pat } };
}

/** Every DO of the world, raw. */
export async function dumpAll(): Promise<Record<string, StorageDump>> {
  const out: Record<string, StorageDump> = {};
  for (const key of KEYS) {
    const [kind, name = ""] = key.split(" ");
    out[key] = await dumpOf(kind === "artifact" ? rawOf(name) : env.SPACE.get(env.SPACE.idFromName(name)));
  }
  return out;
}

/** Answers that differ only by the order of an object's keys are the same answer. */
function plain(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v ?? null)) as unknown;
}

const owner = (m: MemberRow): RootClaims =>
  ({ kind: "owner", mid: m.mid, exp: Math.floor(T0 / 1000) + 3 * 86_400 }) as RootClaims;

/** The ceilings as the budget applies them now: one more upload of 1 B, 2 B and 25 MiB (a file's most). */
async function ceilings(k: Card): Promise<unknown> {
  const s = stubOf(k);
  const out: Record<string, unknown> = {};
  for (const size of [1, 2, 25 * MiB]) out[`canUpload ${size}`] = plain(await s.canUpload(member(AUTHOR), size));
  return out;
}

/**
 * The reads, at one clock step: each card's meta, view, links and files, its day counters, and its ceilings on the day
 * before, on D and on the day after; F's follow into B.
 */
export async function readAll(h: Handles): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  at(T0 + 30 * MIN, "reads");
  for (const k of CARDS) {
    const s = stubOf(k);
    out[`getMeta ${k}`] = plain(await s.getMeta(member(AUTHOR)));
    out[`agentView ${k}`] = plain(await s.agentView(member(AUTHOR)));
    out[`listLinks ${k}`] = plain(await s.listLinks(member(AUTHOR)));
    out[`listFiles ${k}`] = plain(await s.listFiles(member(AUTHOR), { limit: LIST_FILES_LIMIT_MAX }));
    out[`counters ${k}`] = await countersOf(ID[k]);
  }
  for (const [label, t] of [
    ["D-1", T0 - DAY + 30 * MIN],
    ["D", T0 + 30 * MIN],
    ["D+1", T0 + DAY + 30 * MIN],
  ] as const) {
    at(t, `ceilings ${label}`);
    for (const k of CARDS) out[`ceilings ${label} ${k}`] = await ceilings(k);
  }
  at(T0 + 30 * MIN, "follow reads");
  const v = await stubOf("F").vouch(owner(h.authorOf.F), id("B"));
  out["vouch F owner into B"] = plain(v);
  if (v.ok)
    out["follow F into B"] = plain(await stubOf("B").getMeta({ kind: "follow", from: id("F"), ...v.vouch } as Caller));
  return out;
}

/** The writes that count, at their clock steps: each answer, and the card's counters after it. */
export async function actAll(h: Handles): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const act = async (name: string, k: Card, t: number, run: () => Promise<unknown>): Promise<void> => {
    at(t, name);
    out[name] = { answer: plain(await run()), counters: await countersOf(ID[k]) };
  };
  const meta = async (k: Card): Promise<number> => {
    const m = await stubOf(k).getMeta(member(AUTHOR));
    if (!m.ok) throw new Error(`getMeta ${k}`);
    return m.meta.version;
  };
  const rows = async (k: Card, day: number): Promise<number> => pageRowsOn(ID[k], day);
  const t = T0 + 40 * MIN;

  // Y: the day turned. The first page write and the first commit of D replace the rows of D - 1.
  await act("Y page write on D (yesterday's row: zero)", "Y", t, async () =>
    pageWrite("Y", h.links.yul, "tabYul.2", [set("notes/c", { c: 3 })], D, 1),
  );
  await act("Y commit with uploads on D", "Y", t + MIN, async () =>
    commit("Y", AUTHOR, await meta("Y"), { files: 1, bytes: 5 }),
  );

  // F: its counters go on from the stored rows.
  const fRows = await rows("F", D);
  await act("F page write (two rows)", "F", t + 2 * MIN, async () =>
    pageWrite("F", h.links.bob, "tabBob.2", [set("ticks/milk", { done: false }), set("ticks/eggs", {})], D, fRows + 2),
  );
  await act("F commit with uploads", "F", t + 3 * MIN, async () =>
    commit("F", AUTHOR, await meta("F"), { files: 1, bytes: 10 }),
  );
  await act("F person's file", "F", t + 4 * MIN, () =>
    stubOf("F").recordFile(linkOf(h.links.bob), {
      id: "f0000000000mg203" as FileId,
      name: "two.png",
      type: "image/png",
      size: 512,
    }),
  );

  // E: no counter yet. A commit without uploads and one with zero uploads write none; the first uploads write one.
  await act("E commit without uploads", "E", t + 5 * MIN, async () => commit("E", AUTHOR, await meta("E")));
  await act("E commit with zero uploads", "E", t + 6 * MIN, async () =>
    commit("E", AUTHOR, await meta("E"), { files: 0, bytes: 0 }),
  );
  await act("E commit with uploads", "E", t + 7 * MIN, async () =>
    commit("E", AUTHOR, await meta("E"), { files: 2, bytes: 10 }),
  );

  // L at both ceilings: one more file or byte is refused, by a commit or by a person; a page write is not.
  await act("L commit one more file", "L", t + 8 * MIN, async () =>
    commit("L", AUTHOR, await meta("L"), { files: 1, bytes: 0 }),
  );
  await act("L commit one more byte", "L", t + 9 * MIN, async () =>
    commit("L", AUTHOR, await meta("L"), { files: 0, bytes: 1 }),
  );
  await act("L person's file", "L", t + 10 * MIN, () =>
    stubOf("L").recordFile(linkOf(h.links.lou), {
      id: "f0000000000mg204" as FileId,
      name: "x.txt",
      type: "text/plain",
      size: 1,
    }),
  );
  await act("L page write", "L", t + 11 * MIN, async () =>
    pageWrite("L", h.links.lou, "tabLou.1", [set("p/a", {})], D, 1),
  );
  await act("L commit on D+1 (a new day)", "L", t + DAY, async () =>
    commit("L", AUTHOR, await meta("L"), { files: 100, bytes: 250 * MiB }),
  );

  // N one below: exactly at the ceilings fits, one more does not.
  await act("N commit to the ceilings", "N", t + 12 * MIN, async () =>
    commit("N", AUTHOR, await meta("N"), { files: 1, bytes: 1 }),
  );
  await act("N commit past them", "N", t + 13 * MIN, async () =>
    commit("N", AUTHOR, await meta("N"), { files: 1, bytes: 0 }),
  );

  // P at the row ceiling: a page write and a person's file are refused; the agent's write is not limited.
  await act("P page write", "P", t + 14 * MIN, async () =>
    pageWrite("P", h.links.pat, "tabPat.2", [set("rows/d", {})], D, ROWS_PER_DAY_MAX),
  );
  await act("P person's file", "P", t + 15 * MIN, () =>
    stubOf("P").recordFile(linkOf(h.links.pat), {
      id: "f0000000000mg205" as FileId,
      name: "y.txt",
      type: "text/plain",
      size: 1,
    }),
  );
  await act("P agent write", "P", t + 16 * MIN, () =>
    stubOf("P").dataWrite(member(AUTHOR), [set("rows/agent", {})], { writeId: "agentMG2P.1" }),
  );
  await act("P page write on D+1 (a new day)", "P", t + DAY + MIN, async () =>
    pageWrite("P", h.links.pat, "tabPat.3", [set("rows/e", {})], D + 1, 1),
  );

  await whenSpaceSynced(...Object.values(ID));
  return out;
}

/**
 * Values of `page_rows` and `agent_uploads` that no writer of the release made (each card holds the same text in both
 * keys), planted raw on a copy of E's rows (`base`), and how the budget reads each one. The release read a value that
 * is no JSON object, of another day or with a field that is no safe non-negative integer as zero; JSON.parse takes the
 * last of two equal keys, and reads `2.0` or `1e3` as integers.
 */
export function oddValues(): string[] {
  return [
    "{",
    "",
    "null",
    "[]",
    '"x"',
    "7",
    "{}",
    `[${D},3]`,
    `{"d":${D}}`,
    '{"n":5,"b":5}',
    `{"d":"${D}","n":5,"b":5}`,
    `{"d":[${D}],"n":5,"b":5}`,
    `{"d":${D - 1},"n":5,"b":5}`,
    `{"d":${D}.5,"n":5,"b":5}`,
    `{"d":${D}.0,"n":4,"b":4}`,
    `{"d":${D}e0,"n":4,"b":4}`,
    `{"d":${D},"n":-1,"b":5}`,
    `{"d":${D},"n":-0,"b":-0}`,
    `{"d":${D},"n":0,"b":0}`,
    `{"d":${D},"n":1.5,"b":5}`,
    `{"d":${D},"n":"5","b":"5"}`,
    `{"d":${D},"n":true,"b":5}`,
    `{"d":${D},"n":null,"b":5}`,
    `{"d":${D},"n":{"a":1},"b":5}`,
    `{"d":${D},"n":2.0,"b":5e0}`,
    `{"d":${D},"n":1e3,"b":1E3}`,
    `{"d":${D},"n":1e-400,"b":7}`,
    `{"d":${D},"n":1e400,"b":7}`,
    `{"d":${D},"n":9007199254740991,"b":9007199254740991}`,
    `{"d":${D},"n":9007199254740992,"b":5}`,
    `{"d":${D},"n":9007199254740991.0,"b":5}`,
    `{"d":${D},"n":99999999999999999999,"b":5}`,
    `{"d":${D},"n":2}`,
    `{"d":${D},"n":2,"b":-1}`,
    `{"d":${D},"n":2,"b":1.5}`,
    `{"d":${D},"n":3,"b":4,"x":1}`,
    `{"b":4,"n":3,"d":${D}}`,
    ` {"d":${D},"n":3,"b":4} `,
    `{"d":${D},"n":3,"n":4,"b":1,"b":7}`,
    `{"d":${D - 1},"d":${D},"n":6,"b":6}`,
    `{"d":${D},"d":${D - 1},"n":6,"b":6}`,
    `{"\\u0064":${D},"n":3,"b":4}`,
    `{d:${D},n:3,b:4}`,
    `{"d":${D},"n":3,"b":4,}`,
    `{"d":${D},"n":0x10,"b":4}`,
    `{"d":${D},"n":NaN,"b":4}`,
    `{"d":${D},"n":3,"b":4}garbage`,
  ];
}

/** The id of odd value `i`: a card of this world only. */
export const oddId = (i: number): string => `m2z${String(i + 1).padStart(9, "0")}`;

/** Plants each odd value (oddValues) on a copy of `base` (E's rows) and reads it as the budget does on D. */
export async function oddAll(base: StorageDump): Promise<Record<string, unknown>> {
  at(T0 + 50 * MIN, "odd values");
  const out: Record<string, unknown> = {};
  const values = oddValues();
  for (const [i, text] of values.entries()) {
    const name = oddId(i);
    const meta = (base.tables["meta"] ?? []).filter((r) => r["k"] !== "page_rows" && r["k"] !== "agent_uploads");
    const rows = [
      ...meta.map((r) => (r["k"] === "id" ? { ...r, v: name } : r)),
      { k: "agent_uploads", v: text },
      { k: "page_rows", v: text },
    ].sort((a, b) => (String(a["k"]) < String(b["k"]) ? -1 : 1));
    await seedStorage(rawOf(name), { ...base, tables: { ...base.tables, meta: rows } });
    const c = (await countersOf(name)) as Record<string, unknown>;
    out[text] = c["D"];
  }
  return out;
}

// MG3's seed world (decision 124 Q6; test/migrate/README.md, "MG3"): cards that the release before MG3 (Artifact
// schema 3, MG2's release) writes through its own paths, the reads of their `files` rows that must answer the same
// after the migration, and the writes that use the rows. One module serves both sides:
// - seed.make.ts runs it in a worktree of the base release and records seed.json (the dumps, the reads, the writes);
// - ../mg3.test.ts plants those dumps raw, wakes the current code on them, and runs the same reads and writes.
// `build` runs only in the base release. `readAll`, `actAll` and `nullAll` run in both, so they use only what both
// hold: the RPC surface (listFiles with a page, as every release since R1 takes it), the sockets, the cloudflare:test
// helpers, test/do/compat-support.ts, the DO's clock seam, and the card's DailyBudget (`load`, the day scan of the
// `files` rows that the upload ceiling reads).
//
// The cards (ids of this world only; D is the UTC day of T0):
//   E  empty: no file was ever recorded (an empty `files` table)
//   B  a target with reach data: two files through follows from F (Bob's link root, the author's owner root)
//   F  full: members, share links (working, revoked, expiring), documents, a page write over a link's socket, files by
//      a link and by a member, one recorded and forgotten, agent uploads in create and in a commit, an edge to B, and
//      the author's staged uploads
//   M  many files: MANY rows by a link over three days (D - 2 to D), two at each `at`, more than one listFiles page
// And the rows no writer of any release made (nullAll): a NULL in each column but `id`, which SQLite refuses itself.
import type { WriteOp } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId, Revision } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  LIST_FILES_LIMIT_MAX,
  type Caller,
  type FileRow,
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

export const AUTHOR = "author@mg3.example";
export const EDITOR = "editor@mg3.example";
/** Far in the future, so no trash alarm and no link end comes due during a run. */
export const T0 = Date.UTC(2093, 6, 7, 10, 0, 0);
/** The UTC day of T0, as the budget numbers days. */
const D = Math.floor(T0 / DAY);
/** The rows of card M: more than one listFiles page (LIST_FILES_LIMIT_MAX). */
export const MANY = LIST_FILES_LIMIT_MAX + 50;

const MiB = 1024 * 1024;

export const ID = {
  E: "m3e000000001",
  B: "m3b000000002",
  F: "m3f000000003",
  M: "m3m000000004",
} as const satisfies Record<string, string>;
type Card = keyof typeof ID;
const CARDS = Object.keys(ID) as Card[];
const id = (k: Card): ArtifactId => ID[k] as ArtifactId;
/** The card of the rows that no writer made (nullAll): a copy of F's rows. */
export const NULL_ID = "m3z000000001";

/** Every DO this world writes, as compat-support's dump keys name them. */
export const KEYS: readonly string[] = [...CARDS.map((k) => `artifact ${ID[k]}`), `space ${AUTHOR}`, `space ${EDITOR}`];

const member = (email: string): MemberCaller => ({ kind: "member", email });
const linkOf = (l: LinkRow): Caller => ({ kind: "link", linkId: l.id as LinkId }) as Caller;
/** One index.html; `c` is a hex digit, repeated as its sha256. */
const index = (c: string): Manifest => [
  { path: "index.html", size: 120, type: assetContentType("index.html"), sha256: c.repeat(64) },
];
const set = (path: string, data: Record<string, unknown>): WriteOp => ({ op: "set", path, data }) as WriteOp;
const stubOf = (k: Card | typeof NULL_ID) =>
  artifactStub(env.ARTIFACT, (k.length === 1 ? ID[k as Card] : k) as ArtifactId);
const rawOf = (name: string): DurableObjectStub => env.ARTIFACT.get(env.ARTIFACT.idFromName(name));
/** Version `v`'s rev of card `k`: the card's letter eight times. */
const revOf = (k: Card, v: number): Revision => `v${v}-${k.toLowerCase().repeat(8)}` as Revision;
/** A file id of this world: `f` and the label, padded with zeros to 16 characters. */
const fid = (label: string): FileId => `f${label.padStart(15, "0")}` as FileId;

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
  links: Record<"alice" | "bob" | "carol" | "dan" | "mia", LinkRow>;
};

/** The day scan of the budget, in both releases (budget.ts DailyBudget.load): the `files` rows of one UTC day. */
type DayLoad = { load(day: number): { files: number; bytes: number } };
const budgetOf = (i: ArtifactDO): DayLoad => (i as unknown as { card: { budget: DayLoad } }).card.budget;

/**
 * The upload count of a card's day as the budget scans it: `files` and `bytes` of the rows with `at` in that UTC day,
 * plus the day's agent uploads (whose row MG3 does not touch). A fresh wake each time: the scan, not a cached day.
 */
async function dayCount(name: string, day: number): Promise<{ files: number; bytes: number }> {
  return runInDurableObject(rawOf(name), (i: ArtifactDO) => {
    const b = budgetOf(i).load(day);
    return { files: b.files, bytes: b.bytes };
  });
}

/** Answers that differ only by the order of an object's keys are the same answer. */
function plain(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v ?? null)) as unknown;
}

/**
 * Every listFiles page of a card at `limit` rows, each after the last row of the one before, as the files tool asks
 * them; the walk ends at a short page, or at an answer that is no page (that answer is the last entry).
 */
async function walk(k: Card | typeof NULL_ID, limit: number): Promise<unknown[]> {
  const out: unknown[] = [];
  let after: { at: number; id: string } | undefined;
  for (;;) {
    const r = await stubOf(k).listFiles(member(AUTHOR), after === undefined ? { limit } : { after, limit });
    out.push(plain(r));
    if (!r.ok || r.files.length < limit) return out;
    const last = r.files[r.files.length - 1] as FileRow;
    after = { at: last.at, id: last.id };
  }
}

/** A short, exact record of many pages: their count, the row count, the first and last id, and a SHA-256 of all. */
async function digest(pages: unknown[]): Promise<unknown> {
  const rows = pages.flatMap((p) => ((p as { files?: FileRow[] }).files ?? []) as FileRow[]);
  const bytes = new TextEncoder().encode(JSON.stringify(pages));
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { pages: pages.length, rows: rows.length, first: rows[0]?.id ?? null, last: rows.at(-1)?.id ?? null, hash };
}

/** Records the file `label` of `size` bytes by `caller` on card `k` at `t`. */
async function file(k: Card, caller: Caller, label: string, size: number, t: number, name = `${label}.png`) {
  at(t, `file ${k} ${label}`);
  return stubOf(k).recordFile(caller, { id: fid(label), name, type: "image/png", size });
}

/** The page rows of a card's `counters` row (MG2's table, in both releases), or 0. */
const pageRows = (k: Card): Promise<number> =>
  runInDurableObject(rawOf(ID[k]), (_i, st: DurableObjectState) => {
    const r = st.storage.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = 'page_rows'").toArray()[0];
    return r?.n ?? 0;
  });

/**
 * A page write over the socket of link `l` (each op one document row), then the close, whose handler stores the
 * rows the socket's attachment still held; waits until they are stored, so no later dump races the flush.
 */
async function pageWrite(k: Card, l: LinkRow, wid: string, ops: WriteOp[]): Promise<unknown> {
  const before = await pageRows(k);
  const sock = new Client(await stubOf(k).fetch(upgrade({ kind: "link", linkId: l.id })));
  sock.send({ t: "hello" });
  await sock.next();
  sock.send({ t: "write", rid: 1, wid, ops });
  const ack = await sock.next();
  sock.close();
  await until(
    () => pageRows(k),
    (n) => n === before + ops.length,
    `page rows of ${k}`,
  );
  return ack;
}

const owner = (m: MemberRow): RootClaims =>
  ({ kind: "owner", mid: m.mid, exp: Math.floor(T0 / 1000) + 3 * 86_400 }) as RootClaims;

/** The follow caller of `root` (a root of F) into B, as the shell host's routes build it after F vouched. */
async function followInto(root: RootClaims): Promise<Caller> {
  const v = ok(await stubOf("F").vouch(root, id("B")), "vouch F into B");
  return { kind: "follow", from: id("F"), ...v.vouch } as Caller;
}

/** Makes every card through the release's own write paths. The clock and the PRNG are the caller's (installRandom). */
export async function build(): Promise<Handles> {
  const authorOf = {} as Record<Card, MemberRow>;
  const create = async (k: Card, t: number, extra: Record<string, unknown> = {}): Promise<void> => {
    at(t, `create ${k}`);
    const r = ok(
      await stubOf(k).create({
        id: id(k),
        title: `MG3 ${k}`,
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
      writeId: "agentMG3A.1",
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
  await pageWrite("F", bob, "tabBob.1", [set("ticks/bread", { done: true })]);
  ok(await file("F", linkOf(bob), "bob1", 2048, T0 + 10 * MIN, "receipt.jpg"), "Bob's file");
  ok(await file("F", member(AUTHOR), "author1", 4096, T0 + 11 * MIN, "plan.pdf"), "the author's file");
  ok(await file("F", linkOf(carol), "carol1", 1, T0 + 12 * MIN, "a b ç.txt"), "Carol's file");
  // Recorded, then forgotten (its R2 put failed): no row is left of it.
  ok(await file("F", linkOf(bob), "bobgone", 300, T0 + 13 * MIN), "Bob's lost file");
  at(T0 + 13 * MIN, "forget bobgone");
  ok(await stubOf("F").forgetFile(linkOf(bob), fid("bobgone")), "forget bobgone");
  at(T0 + 14 * MIN, "commit F v2");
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
      T0 + 15 * MIN,
    ),
    "uploads",
  );

  // B: a file through each kind of follow root (`files.by`: the person, or the root member's own email).
  at(T0 + 16 * MIN, "follow Bob");
  const viaBob = await followInto({ kind: "link", linkId: bob.id } as RootClaims);
  ok(await file("B", viaBob, "viabob", 700, T0 + 16 * MIN), "Bob's file through F");
  at(T0 + 17 * MIN, "follow owner");
  const viaOwner = await followInto(owner(authorOf.F));
  ok(await file("B", viaOwner, "viaowner", 800, T0 + 17 * MIN), "the author's file through F");

  // M: many files by one link over three days, two at each `at`, so the order's second key (id) matters.
  await create("M", T0 - 2 * DAY);
  const mia = await link("M", T0 - 2 * DAY, "Mia", "data", null);
  for (let i = 0; i < MANY; i++) {
    const day = Math.floor((i * 3) / MANY) - 2;
    const t = T0 + day * DAY + MIN + Math.floor(i / 2) * 1000;
    // The odd one of each pair gets the smaller id, so the id, not the order of the writes, decides the tie.
    const label = `m${String(i % 2 === 0 ? 2 * i + 1 : 2 * i - 2).padStart(5, "0")}`;
    ok(await file("M", linkOf(mia), label, (i % 97) * 1000 + 1, t, `photo-${i}.webp`), `M file ${i}`);
  }

  await whenSpaceSynced(...Object.values(ID));
  return { authorOf, links: { alice, bob, carol, dan, mia } };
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

/** The ids of a card's rows, in the DO's order, from its first full walk. */
const idsOf = (pages: unknown[]): FileId[] =>
  pages.flatMap((p) => ((p as { files?: FileRow[] }).files ?? []).map((f) => f.id));

/** The upload counts of D - 2 to D + 1, and the ceilings of one more upload (1 B, 25 MiB: a file's most) on D. */
async function counts(k: Card | typeof NULL_ID, name: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const d of [-2, -1, 0, 1]) out[`day D${d === 0 ? "" : d > 0 ? `+${d}` : d}`] = await dayCount(name, D + d);
  for (const size of [1, 25 * MiB]) out[`canUpload ${size}`] = plain(await stubOf(k).canUpload(member(AUTHOR), size));
  return out;
}

/**
 * The reads, at one clock step: each card's files as the files tool pages them (LIST_FILES_LIMIT_MAX rows) and in
 * pages of 7 (so pages end inside the pairs of one `at`), each file by id (on M: the first, one in the middle, the
 * last), an unknown id, a link's view of the list, the day counts and the ceilings. Card M's pages are recorded as a
 * digest: its rows are in the dumps.
 */
export async function readAll(h: Handles): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  at(T0 + 30 * MIN, "reads");
  for (const k of CARDS) {
    const full = await walk(k, LIST_FILES_LIMIT_MAX);
    const small = await walk(k, 7);
    out[`files ${k}`] = k === "M" ? await digest(full) : full;
    out[`files by 7 ${k}`] = k === "M" ? await digest(small) : small;
    const ids = idsOf(full);
    const some = k === "M" ? [ids[0], ids[Math.floor(ids.length / 2)], ids.at(-1)] : ids;
    for (const f of some) out[`getFile ${k} ${f}`] = plain(await stubOf(k).getFile(member(AUTHOR), f as FileId));
    out[`getFile ${k} unknown`] = plain(await stubOf(k).getFile(member(AUTHOR), fid("unknown")));
    at(T0 + 30 * MIN, `counts ${k}`);
    out[`counts ${k}`] = await counts(k, ID[k]);
  }
  out["files F, Alice's view link"] = plain(
    await stubOf("F").listFiles(linkOf(h.links.alice), { limit: LIST_FILES_LIMIT_MAX }),
  );
  out["files F, Dan's revoked link"] = plain(await stubOf("F").listFiles(linkOf(h.links.dan), { limit: 1 }));
  return out;
}

/** The writes that use the rows, at their clock steps: each answer, and the card's day count of D after it. */
export async function actAll(h: Handles): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const act = async (name: string, k: Card, t: number, run: () => Promise<unknown>): Promise<void> => {
    at(t, name);
    out[name] = { answer: plain(await run()), day: await dayCount(ID[k], D) };
  };
  const t = T0 + 40 * MIN;
  const bob = linkOf(h.links.bob);
  const mia = linkOf(h.links.mia);

  // E: the first file of an empty table.
  await act("E first file", "E", t, () => file("E", member(AUTHOR), "efirst", 10, t));
  // F: one more, a repeated id (refused: never overwrite a row), forgetting it, and another person's row (no-op).
  await act("F Bob's second file", "F", t + MIN, () => file("F", bob, "bob2", 64, t + MIN));
  await act("F the same id again", "F", t + 2 * MIN, () => file("F", bob, "bob2", 65, t + 2 * MIN));
  await act("F Bob forgets his file", "F", t + 3 * MIN, () => stubOf("F").forgetFile(bob, fid("bob2")));
  await act("F Bob forgets the author's file", "F", t + 4 * MIN, () => stubOf("F").forgetFile(bob, fid("author1")));
  // M: counts on from the scan of its day; forgetting a row of an earlier day leaves D's count as it is.
  await act("M one more file", "M", t + 5 * MIN, () => file("M", mia, "mlast", 5, t + 5 * MIN));
  const head = await stubOf("M").listFiles(mia, { limit: 1 });
  const first = (head.ok ? head.files[0]?.id : undefined) as FileId;
  await act("M Mia forgets her first file (D - 2)", "M", t + 6 * MIN, () => stubOf("M").forgetFile(mia, first));
  await act("M a file on D+1 (a new day)", "M", t + DAY, () => file("M", mia, "mnext", 6, t + DAY));
  at(t + DAY, "after acts");
  out["files by 7 M after"] = await digest(await walk("M", 7));

  await whenSpaceSynced(...Object.values(ID));
  return out;
}

/**
 * Rows of `files` that no writer of any release made (recordFile binds strings and numbers it checked), each with a
 * NULL in one column, and one with NULL in all five that may hold it; between rows that a writer could make. `id` is
 * the primary key of a WITHOUT ROWID table, so SQLite itself refuses a NULL there (nullAll records the refusal).
 */
export function nullRows(): Record<string, unknown>[] {
  const row = (label: string, over: Record<string, unknown>) => ({
    id: fid(label),
    name: `${label}.png`,
    type: "image/png",
    size: 100,
    by: "Bob",
    at: T0 + 5 * MIN,
    ...over,
  });
  return [
    row("zname", { name: null }),
    row("ztype", { type: null }),
    row("zsize", { size: null }),
    row("zby", { by: null }),
    row("zat", { at: null }),
    row("zall", { name: null, type: null, size: null, by: null, at: null }),
    row("zbob", { at: T0 + 6 * MIN, size: 10 }),
    row("zearly", { at: T0 - DAY, size: 7 }),
  ];
}

/** Text order of SQLite's BINARY collation (the ids are ASCII): the order of a dump's rows. */
const byId = (a: Record<string, unknown>, b: Record<string, unknown>): number =>
  String(a["id"]) < String(b["id"]) ? -1 : 1;

/**
 * Plants nullRows on a copy of `base` (F's rows, under the id NULL_ID) and reads and writes it as readAll and actAll
 * do: both walks, each file by id, the day counts (D and day 0, where a NULL `at` is in no day), the ceilings, and
 * Bob's forgetting of the row whose `by` is NULL (no person's) and of his own. Last, a raw insert with a NULL id.
 */
export async function nullAll(base: StorageDump): Promise<Record<string, unknown>> {
  const name = NULL_ID;
  const meta = (base.tables["meta"] ?? []).map((r) => (r["k"] === "id" ? { ...r, v: name } : r));
  const files = nullRows().sort(byId) as StorageDump["tables"][string];
  await seedStorage(rawOf(name), { ...base, tables: { ...base.tables, meta, files } });
  const out: Record<string, unknown> = {};
  at(T0 + 50 * MIN, "null reads");
  out["files"] = await walk(name, LIST_FILES_LIMIT_MAX);
  out["files by 2"] = await walk(name, 2);
  for (const r of nullRows())
    out[`getFile ${r["id"]}`] = plain(await stubOf(name).getFile(member(AUTHOR), r["id"] as FileId));
  out["counts"] = await counts(name, name);
  out["day 0"] = await dayCount(name, 0);
  const bobLink = (base.tables["links"] ?? []).find((l) => l["person"] === "Bob");
  const bob = { kind: "link", linkId: bobLink?.["id"] } as Caller;
  at(T0 + 51 * MIN, "null forget zby");
  out["Bob forgets the row with no by"] = plain(await stubOf(name).forgetFile(bob, fid("zby")));
  at(T0 + 52 * MIN, "null forget zbob");
  out["Bob forgets his row"] = plain(await stubOf(name).forgetFile(bob, fid("zbob")));
  out["day D after"] = await dayCount(name, D);
  out["files after"] = await walk(name, LIST_FILES_LIMIT_MAX);
  out["insert with a NULL id"] = await runInDurableObject(rawOf(name), (_i, st: DurableObjectState) => {
    try {
      st.storage.sql.exec("INSERT INTO files (id, name, type, size, by, at) VALUES (NULL, 'n', 't', 1, 'b', 1)");
      return "stored";
    } catch (e) {
      return String(e instanceof Error ? e.message : e);
    }
  });
  return out;
}

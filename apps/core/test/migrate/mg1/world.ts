// MG1's seed world (decision 124 Q6; test/migrate/README.md, "MG1"): cards that the release before MG1 writes through
// its own RPC paths, the reads that must answer the same after the migration, and the follow writes (the fan-out and
// the cut) whose calls must stay the same. One module serves both sides:
// - seed.make.ts runs it in a worktree of the base release and records seed.json (the dumps, the reads, the writes);
// - ../mg1.test.ts plants those dumps raw, wakes the current code on them, and runs the same reads and writes.
// So it uses only what both releases hold: the RPC surface, the cloudflare:test helpers, the DO's clock seam, its
// `env` and `fanning` fields (as test/do/artifact/follow.test.ts), and test/do/compat-support.ts.
//
// The cards (ids of this world only):
//   E  empty: no edge, no reach
//   B  a target: reach data, the editor a member too
//   R  reach view and no edge
//   T  a target that goes to the trash after F and H link to it
//   F  full: members, share links (working, revoked, expiring), documents, a page write (page_rows), a person's file,
//      agent uploads (agent_uploads), edges with the author and the editor as vouchers, and the author's staged uploads
//   H  100 edges (the cap): to B, T, R, F, E and 95 cards that were never created; v2 by the editor drops one and adds
//      one, so the new edge has no voucher (the old list was full)
import { type ArtifactId, type FileId, type LinkId, type Revision } from "@kartka/proto/ids";
import type { WriteOp } from "@kartka/proto/data";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  LIST_FILES_LIMIT_MAX,
  type Caller,
  type FollowClaims,
  type FollowCut,
  type LinkRow,
  type MemberCaller,
  type MemberRow,
} from "../../../src/contracts/artifact-rpc.ts";
import { assetContentType, type Manifest } from "../../../src/contracts/r2-keys.ts";
import { artifactStub, spaceStub } from "../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import type { RootClaims } from "../../../src/tokens/mac.ts";
import { Client, DAY, MIN, dumpOf, reseed, until, upgrade, type StorageDump } from "../../do/compat-support.ts";
import { whenSpaceSynced } from "../../support/sync.ts";

export const AUTHOR = "author@mg1.example";
export const EDITOR = "editor@mg1.example";
/** Far in the future, so the trash alarm of T never comes due during a run. */
export const T0 = Date.UTC(2092, 2, 3, 9, 0, 0);

export const ID = {
  E: "m1e000000001",
  B: "m1b000000002",
  R: "m1r000000003",
  T: "m1t000000004",
  F: "m1f000000005",
  H: "m1h000000006",
} as const satisfies Record<string, string>;
type Card = keyof typeof ID;
const id = (k: Card): ArtifactId => ID[k] as ArtifactId;
/** The n-th card that was never created (1 to 97). */
const never = (n: number): ArtifactId => `m1n${String(n).padStart(9, "0")}` as ArtifactId;

/** H's edges at v1: 100 ids, the cap. */
const H_V1: ArtifactId[] = [
  id("B"),
  id("T"),
  id("R"),
  id("F"),
  id("E"),
  ...Array.from({ length: 95 }, (_, i) => never(i + 1)),
];
/** H's edges at v2: the last one goes, a new one comes first. */
const H_V2: ArtifactId[] = [never(97), ...H_V1.slice(0, 99)];

/** Every DO this world writes, as compat-support's dump keys name them. */
export const KEYS: readonly string[] = [
  ...(Object.keys(ID) as Card[]).map((k) => `artifact ${ID[k]}`),
  `space ${AUTHOR}`,
  `space ${EDITOR}`,
];

const member = (email: string): MemberCaller => ({ kind: "member", email });
const entry = (path: string, size: number, c: string) => ({
  path,
  size,
  type: assetContentType(path),
  sha256: c.repeat(64),
});
/** One index.html; `c` is a hex digit, repeated as its sha256. */
const index = (c: string): Manifest => [entry("index.html", 120, c)];
const set = (path: string, data: Record<string, unknown>): WriteOp => ({ op: "set", path, data }) as WriteOp;
const stubOf = (k: Card) => artifactStub(env.ARTIFACT, id(k));
const rawOf = (name: string): DurableObjectStub => env.ARTIFACT.get(env.ARTIFACT.idFromName(name));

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
  links: Record<"alice" | "bob" | "carol" | "dan" | "hal", LinkRow>;
};

/** Makes every card through the release's own write paths. The clock and the PRNG are the caller's (installRandom). */
export async function build(): Promise<Handles> {
  const authorOf = {} as Record<Card, MemberRow>;
  /** `c`: the rev's letter; the manifest's hash is the card's hex digit. */
  const create = async (k: Card, c: string, hex: string, extra: Record<string, unknown> = {}): Promise<void> => {
    at(T0, `create ${k}`);
    const r = ok(
      await stubOf(k).create({
        id: id(k),
        title: `MG1 ${k}`,
        author: AUTHOR,
        rev: `v1-${c.repeat(8)}` as Revision,
        manifest: index(hex),
        ...extra,
      }),
      `create ${k}`,
    );
    authorOf[k] = r.member;
  };
  await create("E", "e", "e");
  await create("B", "b", "b", { reach: "data" });
  await create("R", "r", "c", { reach: "view" });
  await create("T", "t", "d", { reach: "data" });
  await create("F", "f", "f", { links: [id("B"), id("T")], reach: "view", uploaded: { files: 1, bytes: 120 } });
  await create("H", "h", "a", { links: H_V1, reach: "view" });
  for (const k of ["B", "F", "H"] as const) {
    at(T0 + MIN, `editor ${k}`);
    ok(await stubOf(k).addMember(member(AUTHOR), EDITOR), `editor ${k}`);
  }

  // F's documents, its share links, a page write over Bob's socket and a file through Bob's link.
  const F = stubOf("F");
  at(T0 + 2 * MIN, "write F");
  ok(
    await F.dataWrite(member(AUTHOR), [set("items/bread", { n: 1 }), set("items/milk", { n: 2 })], {
      writeId: "agentMG1A.1",
    }),
    "write F",
  );
  const link = async (step: number, person: string, level: "view" | "data", expiresAt: number | null) => {
    at(T0 + step * MIN, `link ${person}`);
    return ok(await F.createLink(member(AUTHOR), { person, level, expiresAt }), person).link;
  };
  const alice = await link(3, "Alice", "view", null);
  const bob = await link(4, "Bob", "data", null);
  const carol = await link(5, "Carol", "data", T0 + DAY);
  const dan = await link(6, "Dan", "view", null);
  at(T0 + 7 * MIN, "revoke Dan");
  ok(await F.revokeLink(member(AUTHOR), dan.id), "revoke Dan");
  at(T0 + 8 * MIN, "Bob socket");
  const bobClaims = { kind: "link", linkId: bob.id as LinkId };
  const sock = new Client(await F.fetch(upgrade(bobClaims)));
  sock.send({ t: "hello" });
  await sock.next();
  sock.send({ t: "write", rid: 1, wid: "tabBob.1", ops: [set("ticks/bread", { done: true })] });
  await sock.next();
  sock.close();
  await until(
    () => dumpOf(rawOf(ID.F)),
    (d) => d.tables["meta"]?.some((r) => r["k"] === "page_rows") === true,
    "page_rows of F",
  );
  at(T0 + 9 * MIN, "file F");
  ok(
    await F.recordFile(bobClaims as never, {
      id: "f0000000000mg101" as FileId,
      name: "receipt.jpg",
      type: "image/jpeg",
      size: 2048,
    }),
    "file F",
  );
  // F v2 by the editor: B and T keep the author as voucher, R and a card that was never created get the editor.
  at(T0 + 10 * MIN, "commit F v2");
  ok(
    await F.commitVersion(member(EDITOR), {
      baseVersion: 1,
      rev: "v2-ffffffff" as Revision,
      manifest: index("1"),
      links: [id("B"), id("R"), id("T"), never(98)],
      reach: "data",
      uploaded: { files: 1, bytes: 50 },
    }),
    "commit F v2",
  );
  // H v2 by the editor: the old list was full, so the added edge gets no voucher.
  at(T0 + 11 * MIN, "commit H v2");
  ok(
    await stubOf("H").commitVersion(member(EDITOR), {
      baseVersion: 1,
      rev: "v2-hhhhhhhi" as Revision,
      manifest: index("2"),
      links: H_V2,
    }),
    "commit H v2",
  );
  at(T0 + 12 * MIN, "link Hal");
  const hal = ok(
    await stubOf("H").createLink(member(AUTHOR), { person: "Hal", level: "data", expiresAt: null }),
    "Hal",
  ).link;
  // The author's staged uploads: one stored, one still pending.
  const sp = spaceStub(env.SPACE, AUTHOR);
  reseed("uploads");
  ok(
    await sp.uploadsCreate(
      [
        { path: "img/a.png", size: 100, sha256: "1".repeat(64), type: assetContentType("img/a.png") },
        { path: "b.txt", size: 30, sha256: "2".repeat(64), type: assetContentType("b.txt") },
      ],
      id("F"),
      T0 + 13 * MIN,
    ),
    "uploads",
  );
  // T goes to the trash last: F and H keep their edges to it.
  at(T0 + 14 * MIN, "trash T");
  ok(await stubOf("T").trash(member(AUTHOR)), "trash T");
  await whenSpaceSynced(...Object.values(ID));
  return { authorOf, links: { alice, bob, carol, dan, hal } };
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
  ({ kind: "owner", mid: m.mid, exp: Math.floor(T0 / 1000) + 3600 }) as RootClaims;
const linkRoot = (l: LinkRow): RootClaims => ({ kind: "link", linkId: l.id }) as RootClaims;

/**
 * The reads, at one clock step. Every edge is read through vouch (a link root and an owner root), every listed id
 * through the view's links, every target through a follow; also ids that are no edge (the card itself, a card it
 * does not link to, a card it dropped).
 */
export async function readAll(h: Handles): Promise<Record<string, unknown>> {
  at(T0 + 20 * MIN, "reads");
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(ID) as Card[]) {
    const s = stubOf(k);
    const meta = await s.getMeta(member(AUTHOR));
    out[`getMeta ${k}`] = plain(meta);
    out[`agentView ${k}`] = plain(await s.agentView(member(AUTHOR)));
    out[`listLinks ${k}`] = plain(await s.listLinks(member(AUTHOR)));
    out[`listFiles ${k}`] = plain(await s.listFiles(member(AUTHOR), { limit: LIST_FILES_LIMIT_MAX }));
  }
  const roots: [Card, string, RootClaims][] = [
    ["F", "owner", owner(h.authorOf.F)],
    ["F", "link Bob", linkRoot(h.links.bob)],
    ["F", "link Carol", linkRoot(h.links.carol)],
    ["F", "link Dan (revoked)", linkRoot(h.links.dan)],
    ["H", "owner", owner(h.authorOf.H)],
    ["H", "link Hal", linkRoot(h.links.hal)],
    ["E", "owner", owner(h.authorOf.E)],
    ["R", "owner", owner(h.authorOf.R)],
  ];
  const targets: ArtifactId[] = [...Object.values(ID), ...H_V1, never(97), never(98), never(99)].filter(
    (v, i, all) => all.indexOf(v as ArtifactId) === i,
  ) as ArtifactId[];
  for (const [from, name, root] of roots) {
    const answers: Record<string, unknown> = {};
    for (const to of targets) {
      const v = await stubOf(from).vouch(root, to);
      answers[to] = plain(v);
      // A follow into the target with what A vouched: the level that B's reach gives.
      if (v.ok && (Object.values(ID) as string[]).includes(to)) {
        const claims: FollowClaims = { kind: "follow", from: id(from), ...v.vouch };
        out[`follow ${from} ${name} into ${to}`] = plain(
          await artifactStub(env.ARTIFACT, to).getMeta(claims as Caller),
        );
      }
    }
    out[`vouch ${from} ${name}`] = answers;
  }
  return out;
}

/** Replaces the ARTIFACT namespace of `name`'s instance, so its fan-out calls are recorded instead of sent. */
async function spyFanOut(name: string): Promise<{ calls: [string, FollowCut][]; done: () => Promise<void> }> {
  const calls: [string, FollowCut][] = [];
  let restore = (): void => {};
  // The namespace object may be the one this isolate's env shares: the stub is taken before the swap.
  const raw = rawOf(name);
  await runInDurableObject(raw, (i: ArtifactDO) => {
    const e = (i as unknown as { env: { ARTIFACT: unknown } }).env;
    const real = e.ARTIFACT;
    e.ARTIFACT = {
      idFromName: (n: string) => ({ name: n }),
      get: (to: { name: string }) => ({
        followCut: async (cut: FollowCut) => {
          calls.push([to.name, plain(cut) as FollowCut]);
        },
      }),
    };
    restore = () => {
      e.ARTIFACT = real;
    };
  });
  const done = async (): Promise<void> => {
    await runInDurableObject(raw, async (i: ArtifactDO) => {
      await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
    });
    restore();
  };
  return { calls, done };
}

/** The follow writes: each answer, and the fan-out calls it made (target, cut), in call order. */
export async function actAll(h: Handles): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const act = async (name: string, card: Card, t: number, run: () => Promise<unknown>): Promise<void> => {
    at(t, name);
    const spy = await spyFanOut(ID[card]);
    const answer = plain(await run());
    await spy.done();
    out[name] = { answer, fanOut: spy.calls };
  };
  // Stubs are taken before any swap of the namespace (spyFanOut).
  const F = stubOf("F");
  const H = stubOf("H");
  const E = stubOf("E");
  await act("revokeLink F Alice", "F", T0 + 30 * MIN, () => F.revokeLink(member(AUTHOR), h.links.alice.id));
  await act("extendLink F Carol", "F", T0 + 31 * MIN, () =>
    F.extendLink(member(AUTHOR), h.links.carol.id, { by: 86_400, fromNow: false }),
  );
  await act("removeMember F editor", "F", T0 + 32 * MIN, () => F.removeMember(member(AUTHOR), EDITOR));
  // The author keeps the first 50 of H's edges: the other 50 are cut; a kept edge keeps its voucher.
  await act("commitVersion H v3", "H", T0 + 33 * MIN, () =>
    H.commitVersion(member(AUTHOR), {
      baseVersion: 2,
      rev: "v3-hhhhhhhj" as Revision,
      manifest: index("3"),
      links: H_V2.slice(0, 50),
    }),
  );
  await act("commitVersion H v4, the same edges", "H", T0 + 34 * MIN, () =>
    H.commitVersion(member(AUTHOR), {
      baseVersion: 3,
      rev: "v4-hhhhhhhk" as Revision,
      manifest: index("4"),
      links: H_V2.slice(0, 50),
      reach: null,
    }),
  );
  await act("trash H", "H", T0 + 35 * MIN, () => H.trash(member(AUTHOR)));
  await act("trash E", "E", T0 + 36 * MIN, () => E.trash(member(AUTHOR)));
  await whenSpaceSynced(...Object.values(ID));
  const after = await readAll(h);
  for (const k of ["vouch H owner", "vouch F owner", "vouch F link Bob", "getMeta H", "agentView H"])
    out[`after: ${k}`] = after[k];
  return out;
}

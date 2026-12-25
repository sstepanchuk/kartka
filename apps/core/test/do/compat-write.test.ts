// Storage compat, write direction (CODEMAP 8; storage changes only by an approved migration, decision 124): one fixed
// scenario through the real write paths of ArtifactDO and SpaceDO, with a fixed clock per step and seeded ids, then a
// dump of every table, the DDL, the alarm and the KV keys of each DO. compat-golden/written.json holds what the release
// code writes; compat-seed.json (frozen, never rewritten) is that dump plus states only production can hold, and
// compat-read.test.ts wakes the current code on it.
import type { WriteOp } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId, Revision } from "@kartka/proto/ids";
import type { ServerMessage } from "@kartka/proto/ws";
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { artifactStub, spaceStub } from "../../src/contracts/stubs.ts";
import { type LinkRow, type MemberCaller } from "../../src/contracts/artifact-rpc.ts";
import { type SpaceEntry } from "../../src/contracts/space-rpc.ts";
import { assetContentType, type Manifest } from "../../src/contracts/r2-keys.ts";
import { uploadKeyOf, type UploadId } from "../../src/lib/upload-token.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { bites, goldenJson, goldens } from "./compat-golden.ts";
import {
  Client,
  DAY,
  MIN,
  goldenDumpOf,
  installRandom,
  maskTokens,
  reseed,
  until,
  upgrade,
  type StorageDump,
} from "./compat-support.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

const FILES = import.meta.glob("./compat-golden/*.json", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, "./compat-golden");
/** The mutation check of each golden of this file (compat-golden.ts bites). */
const bite = bites(FILES, "./compat-golden");

/** Artifact ids of this file only (other files use random ids, schema.test.ts and compat.test.ts abc123def456). */
const W = { A: "wa0000000001", B: "wb0000000002", C: "wc0000000003", T: "wt0000000004", G: "wg0000000005" } as const;
const AUTHOR = "author@write.example";
const EDITOR = "editor@write.example";
/** Far in the future, so an armed trash alarm never comes due by itself during the run. */
const T0 = Date.UTC(2091, 0, 15, 9, 0, 0);
const S = T0 - 40 * DAY;

const member = (email: string): MemberCaller => ({ kind: "member", email });
const entry = (path: string, size: number, c: string) => ({
  path,
  size,
  type: assetContentType(path),
  sha256: c.repeat(64),
});
const index = (c: string): Manifest => [entry("index.html", 120, c)];
const set = (path: string, data: Record<string, unknown>): WriteOp => ({ op: "set", path, data }) as WriteOp;

/** One step: the DO clock stands at `t`, and the ids minted in it come from a PRNG seeded with `label`. */
function at(t: number, label: string): void {
  ArtifactDO.clock = () => t;
  reseed(label);
}

const answers: [string, unknown][] = [];
function rec<T>(step: string, v: T): T {
  answers.push([step, v]);
  return v;
}

function ok<T extends { ok: boolean }>(r: T, what: string): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

async function spaceRows(email: string): Promise<SpaceEntry[]> {
  const s = spaceStub(env.SPACE, email);
  return [...(await s.list()), ...(await s.list({ trashed: true }))].sort((a, b) => (a.id < b.id ? -1 : 1));
}

beforeAll(() => installRandom());
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("storage compat: what the release code writes", () => {
  it("the seeded PRNG reaches the DO's own code", async () => {
    const { newMemberId } = await import("@kartka/proto/ids");
    reseed("probe");
    const want = newMemberId();
    at(S, "probe");
    const id = "wp0000000000" as ArtifactId;
    const r = ok(
      await artifactStub(env.ARTIFACT, id).create({
        id,
        title: "Probe",
        author: AUTHOR,
        rev: "v1-pppppppp" as Revision,
        manifest: index("0"),
      }),
      "probe",
    );
    expect(r.member.mid).toBe(want);
  });

  it("one scenario through every write path, then every table of every DO", async () => {
    const A = artifactStub(env.ARTIFACT, W.A as ArtifactId);
    const stubOf = (id: string) => env.ARTIFACT.get(env.ARTIFACT.idFromName(id));

    // Cards. A links to B (vouched by the author at create) and, from v2, to C (vouched by the editor who commits).
    at(S, "create A");
    const a1 = ok(
      rec(
        "create A",
        await A.create({
          id: W.A as ArtifactId,
          title: "Plan",
          author: AUTHOR,
          rev: "v1-aaaaaaaa" as Revision,
          manifest: index("a"),
          uploaded: { files: 1, bytes: 120 },
          links: [W.B as ArtifactId],
          reach: "view",
        }),
      ),
      "create A",
    );
    const cards: [keyof typeof W, string, string, string, Record<string, unknown>][] = [
      ["B", "Recipes", AUTHOR, "b", { reach: "view" }],
      ["C", "Trip", EDITOR, "c", { reach: "data" }],
      ["T", "Old notes", AUTHOR, "d", {}],
      ["G", "Gone", AUTHOR, "e", {}],
    ];
    for (const [k, title, author, c, extra] of cards) {
      at(S, `create ${k}`);
      ok(
        rec(
          `create ${k}`,
          await artifactStub(env.ARTIFACT, W[k] as ArtifactId).create({
            id: W[k] as ArtifactId,
            title,
            author,
            rev: `v1-${c.repeat(8)}` as Revision,
            manifest: index(c),
            ...extra,
          }),
        ),
        k,
      );
    }
    at(S + MIN, "add editor");
    rec("addMember editor", await A.addMember(member(AUTHOR), EDITOR));

    // Documents: a nested document, a delete (its tombstone is purged at T0), one document nine clients wrote (the
    // least recent mark drops out), a write without a write id, a body larger than the smallest read page.
    at(S + 2 * MIN, "write 1");
    rec(
      "dataWrite 1",
      await A.dataWrite(
        member(AUTHOR),
        [
          set("items/bread", { name: "Bread", n: 1 }),
          set("items/milk", { name: "Milk", n: 2 }),
          set("items/bread/notes/n1", { text: "fresh" }),
        ],
        { writeId: "agentAAAA.1" },
      ),
    );
    at(S + DAY, "delete milk");
    rec(
      "dataWrite delete",
      await A.dataWrite(member(AUTHOR), [{ op: "delete", path: "items/milk", ifVersion: 1 } as WriteOp]),
    );
    for (let i = 0; i < 9; i++) {
      at(S + DAY + (i + 1) * MIN, `shared ${i}`);
      const op = (
        i === 0
          ? { op: "set", path: "shared/note", data: { n: i } }
          : { op: "update", path: "shared/note", data: { n: i }, ifVersion: i }
      ) as WriteOp;
      ok(
        await A.dataWrite(member(AUTHOR), [op], { writeId: `agent${String(i).padStart(4, "0")}x.${i + 1}` }),
        `shared ${i}`,
      );
    }
    at(S + DAY + 20 * MIN, "plain");
    rec(
      "dataWrite plain",
      await A.dataWrite(member(AUTHOR), [
        set("misc/plain", { a: true, b: null, c: [1, 2.5, "x"], d: { e: "f" }, u: "Žluťoučký кіт 🐈" }),
      ]),
    );
    at(S + DAY + 21 * MIN, "big");
    ok(await A.dataWrite(member(AUTHOR), [set("big/one", { text: "x".repeat(5_000) })]), "big");

    // Share links, a day before T0: working, ended (revoked, expired) and extended each way.
    const L = T0 - DAY;
    const link = async (
      step: number,
      person: string,
      level: "view" | "data",
      expiresAt: number | null,
    ): Promise<LinkRow> => {
      at(L + step * MIN, `link ${person}`);
      return ok(
        rec(`createLink ${person.trim()}`, await A.createLink(member(AUTHOR), { person, level, expiresAt })),
        person,
      ).link;
    };
    const alice = await link(0, "Alice", "view", null);
    const bob = await link(1, " Bob ", "data", T0 + DAY);
    await link(2, "Carol", "view", T0 + 30 * MIN);
    const dan = await link(3, "Dan", "data", null);
    at(L + 4 * MIN, "revoke dan");
    rec("revokeLink Dan", await A.revokeLink(member(AUTHOR), dan.id));
    const eve = await link(5, "Eve", "view", T0 + 2 * DAY);
    const fay = await link(6, "Fay", "data", T0 + DAY);
    const gus = await link(7, "Gus", "view", null);
    const extend = async (step: number, l: LinkRow, by: number | null, fromNow: boolean) => {
      at(L + step * MIN, `extend ${l.person}`);
      rec(`extendLink ${l.person}`, await A.extendLink(member(AUTHOR), l.id, { by, fromNow }));
    };
    await extend(8, bob, 604_800, false);
    await extend(9, eve, null, false);
    await extend(10, fay, 86_400, false);
    await extend(11, gus, 86_400, true);
    void alice;

    // At T0: two page writes over Bob's socket (the page_rows counter is flushed when the socket closes).
    at(T0, "bob socket");
    const bobClaims = { kind: "link", linkId: bob.id as LinkId };
    const c = new Client(await A.fetch(upgrade(bobClaims)));
    c.send({ t: "hello" });
    const welcome = (await c.next()) as ServerMessage & { docs: { path: string }[] };
    rec("socket welcome", { ...(maskTokens(welcome) as object), docs: welcome.docs.map((d) => d.path) });
    c.send({ t: "write", rid: 1, wid: "tabBob.1", ops: [set("ticks/bread", { done: true })] });
    rec("socket ack 1", await c.next());
    c.send({ t: "write", rid: 2, wid: "tabBob.2", ops: [{ op: "update", path: "ticks/bread", data: { at: 3 } }] });
    rec("socket ack 2", await c.next());
    c.close();
    await until(
      () => goldenDumpOf(stubOf(W.A)),
      (d) => d.tables["meta"]?.some((r) => r["k"] === "page_rows") === true,
      "page_rows",
    );

    // Files: one through Bob's link, one through the author's owner token, one recorded then forgotten.
    at(T0 + MIN, "file 1");
    rec(
      "recordFile link",
      await A.recordFile(bobClaims as never, {
        id: "f000000000000001" as FileId,
        name: "receipt.jpg",
        type: "image/jpeg",
        size: 2048,
      }),
    );
    at(T0 + 2 * MIN, "file 2");
    const owner = { kind: "owner", mid: a1.member.mid, exp: Math.floor(T0 / 1000) + 3600 };
    rec(
      "recordFile owner",
      await A.recordFile(owner as never, {
        id: "f000000000000002" as FileId,
        name: "notes.txt",
        type: "application/octet-stream",
        size: 10,
      }),
    );
    at(T0 + 3 * MIN, "file 3");
    ok(
      await A.recordFile(bobClaims as never, {
        id: "f000000000000003" as FileId,
        name: "lost.png",
        type: "image/png",
        size: 5,
      }),
      "file 3",
    );
    rec("forgetFile", await A.forgetFile(bobClaims as never, "f000000000000003" as FileId));

    // v2 by the editor: a new title and manifest, edges B (kept, the author's) and C (added, the editor's), reach data.
    at(T0 + 4 * MIN, "commit v2");
    rec(
      "commitVersion v2",
      await A.commitVersion(member(EDITOR), {
        baseVersion: 1,
        rev: "v2-ffffffff" as Revision,
        manifest: [entry("app.js", 300, "b"), entry("index.html", 140, "c")],
        title: "Plan v2",
        links: [W.B as ArtifactId, W.C as ArtifactId],
        reach: "data",
        uploaded: { files: 2, bytes: 300 },
      }),
    );
    // The first write a day after the last purge purges: the tombstone of items/milk is past 30 days (seq_floor).
    at(T0 + 5 * MIN, "write eggs");
    rec("dataWrite eggs", await A.dataWrite(member(AUTHOR), [set("items/eggs", { name: "Eggs", n: 10 })]));
    at(T0 + 6 * MIN, "delete plain");
    rec(
      "dataWrite delete plain",
      await A.dataWrite(member(AUTHOR), [{ op: "delete", path: "misc/plain", ifVersion: 1 } as WriteOp]),
    );

    // T in the trash (its alarm armed); G trashed and purged by its alarm: only the `gone` marker stays.
    at(T0 - 2 * DAY, "trash T");
    rec("trash T", await artifactStub(env.ARTIFACT, W.T as ArtifactId).trash(member(AUTHOR)));
    at(S + 2 * MIN, "trash G");
    const gt = ok(await artifactStub(env.ARTIFACT, W.G as ArtifactId).trash(member(AUTHOR)), "trash G");
    at(gt.trashedAt + 30 * DAY + 1, "purge G");
    expect(await runDurableObjectAlarm(stubOf(W.G))).toBe(true);

    // The author's staged uploads in every state; one declared two days before the rest.
    const sp = spaceStub(env.SPACE, AUTHOR);
    const declare = (path: string, size: number, c: string) => ({
      path,
      size,
      sha256: c.repeat(64),
      type: assetContentType(path),
    });
    reseed("uploads 1");
    const t1 = ok(
      rec(
        "uploadsCreate 1",
        await sp.uploadsCreate(
          [
            declare("img/a.png", 100, "1"),
            declare("b.mp4", 200, "2"),
            declare("c.txt", 30, "3"),
            declare("d.jpg", 40, "4"),
            declare("e.webp", 50, "5"),
          ],
          W.A as ArtifactId,
          T0,
        ),
      ),
      "uploads 1",
    );
    reseed("uploads 2");
    const t2 = ok(
      rec("uploadsCreate 2", await sp.uploadsCreate([declare("f.gif", 60, "6")], null, T0 + MIN)),
      "uploads 2",
    );
    const keys = await Promise.all(
      [...t1.tickets, ...t2.tickets].map(async (t) => ({ ...t, key: await uploadKeyOf(t.secret) })),
    );
    const hash = (i: number): [UploadId, string] => {
      const k = keys[i]?.key;
      if (!k) throw new Error("no key");
      return [k.id, k.tokenHash];
    };
    const stored = (i: number, size: number, c: string, cleaned: boolean, t: number) =>
      sp.uploadStored(...hash(i), { size, sha256: c.repeat(64), cleaned }, t);
    rec("uploadStored b", await stored(1, 190, "9", true, T0 + 2 * MIN));
    rec("uploadStored c", await stored(2, 30, "3", false, T0 + 2 * MIN));
    rec("uploadsClaim c", await sp.uploadsClaim([hash(2)[0]], W.A as ArtifactId, T0 + 3 * MIN, "v3-claim001"));
    await stored(3, 40, "4", false, T0 + 2 * MIN);
    await sp.uploadsClaim([hash(3)[0]], W.A as ArtifactId, T0 + 4 * MIN, "v3-claim002");
    await sp.uploadsUse([hash(3)[0]]);
    await stored(4, 50, "5", false, T0 + 2 * MIN);
    await sp.uploadsClaim([hash(4)[0]], W.A as ArtifactId, T0 + 4 * MIN, "v3-claim003");
    await sp.uploadsRelease([hash(4)[0]], "v3-claim003");
    await stored(5, 60, "6", false, T0 + 2 * MIN);
    reseed("uploads old");
    rec("uploadsCreate old", await sp.uploadsCreate([declare("old.png", 70, "7")], null, T0 - 2 * DAY));

    // The background Space calls of every card have landed.
    const space = (id: string, title: string, role: string, updatedAt: number, trashedAt: number | null) => ({
      id,
      title,
      role,
      updatedAt,
      trashedAt,
    });
    const want: Record<string, SpaceEntry[]> = {
      [AUTHOR]: [
        space(W.A, "Plan v2", "author", T0 + 4 * MIN, null),
        space(W.B, "Recipes", "author", S, null),
        space(W.T, "Old notes", "author", S, T0 - 2 * DAY),
        space("wp0000000000", "Probe", "author", S, null),
      ] as SpaceEntry[],
      [EDITOR]: [
        space(W.A, "Plan v2", "editor", T0 + 4 * MIN, null),
        space(W.C, "Trip", "author", S, null),
      ] as SpaceEntry[],
    };
    for (const [email, rows] of Object.entries(want)) {
      const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
      await until(
        () => spaceRows(email),
        (v) => JSON.stringify(v) === JSON.stringify(sorted),
        `the Space of ${email}`,
      );
    }

    const dumps: Record<string, StorageDump> = {};
    for (const k of ["A", "B", "C", "T", "G"] as const)
      dumps[`artifact ${k} ${W[k]}`] = await goldenDumpOf(stubOf(W[k]));
    for (const email of [AUTHOR, EDITOR])
      dumps[`space ${email}`] = await goldenDumpOf(env.SPACE.get(env.SPACE.idFromName(email)));
    // The Space DO's hex id (in staged keys) depends on the test namespace: named, not frozen.
    const render = (v: unknown): string => {
      let text = goldenJson(v);
      for (const email of [AUTHOR, EDITOR])
        text = text.replaceAll(env.SPACE.idFromName(email).toString(), `<space:${email}>`);
      return text;
    };
    const value = { T0, S, answers: Object.fromEntries(answers), dumps };
    await golden("written.json", render(value));
    bite("written.json", value, render);
  });
});

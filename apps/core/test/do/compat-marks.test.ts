// Storage goldens (CODEMAP 8): the write marks (`docs.w`) and `docs.by` that each caller kind
// leaves, on the frozen seed (compat-seed.json) woken by the current code. compat-golden/marks.json holds them:
// - MCP writes (dataWrite with a writeId) as a member, a person's link, an owner token, a link's and a member's view
//   session, and a follow (refused: dataWrite takes no follow, so no `@f` mark is ever written); each sent twice (the
//   second is a replay) and the same writeId by another caller kind (not a replay: the prefix keeps them apart);
// - socket writes (`wid`) through a person's link, an owner token, a link's and a member's view session, and a follow
//   with data reach; each sent twice;
// - then the rows those writes left: path, v, by and w, in path order.
import type { WriteOp } from "@kartka/proto/data";
import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { type Caller } from "../../src/contracts/artifact-rpc.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { guardConsole } from "../support/console-guard.ts";
import { bites, goldenJson, goldens } from "./compat-golden.ts";
import { CARD, artifactDo, loadSeed, plant, row } from "./compat-seed.ts";
import { Client, HOUR, goldenDumpOf, installRandom, maskTokens, reseed, upgrade } from "./compat-support.ts";

guardConsole();

const FILES = import.meta.glob("./compat-golden/*.json", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, "./compat-golden");
const bite = bites(FILES, "./compat-golden");

const L = "m";
const SEED = loadSeed(L);
const id = (k: keyof typeof CARD): ArtifactId => `${L}${CARD[k]}` as ArtifactId;
const key = (k: keyof typeof CARD): string => `artifact ${id(k)}`;
const AUTHOR = `author@${L}.seed.example`;
const EDITOR = `editor@${L}.seed.example`;
const { T0 } = SEED;
/** An hour after the seed's last write: Bob's link (data) still works. */
const R = T0 + HOUR;
const EXP = Math.floor(R / 1000) + HOUR / 1000;

const linkId = (person: string): LinkId => row(SEED, key("A"), "links", (r) => r["person"] === person)["id"] as LinkId;
const midOf = (k: keyof typeof CARD, email: string): MemberId =>
  row(SEED, key(k), "members", (r) => r["email"] === email)["mid"] as MemberId;

function at(t: number, label: string): void {
  ArtifactDO.clock = () => t;
  reseed(label);
}

const set = (path: string, data: Record<string, unknown>): WriteOp => ({ op: "set", path, data }) as WriteOp;

beforeAll(async () => {
  installRandom();
  await plant(SEED, [key("A"), key("B"), key("C")]);
});

afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("storage goldens: the write marks of each caller kind", () => {
  it("MCP and socket writes of every kind, twice each, then the rows they left", async () => {
    const out: Record<string, unknown> = {};
    at(R, "marks");
    const A = artifactStub(env.ARTIFACT, id("A"));
    const C = artifactStub(env.ARTIFACT, id("C"));
    const bob = linkId("Bob");
    const callers: [string, Caller][] = [
      ["member", { kind: "member", email: AUTHOR }],
      ["link (Bob, data)", { kind: "link", linkId: bob }],
      ["owner token", { kind: "owner", mid: midOf("A", AUTHOR), exp: EXP }],
      ["view session of a link (Bob)", { kind: "view", subject: "link", linkId: bob, exp: EXP }],
      ["view session of a member (the editor)", { kind: "view", subject: "member", mid: midOf("A", EDITOR), exp: EXP }],
    ];
    const mcp: Record<string, unknown> = {};
    for (const [i, [name, caller]] of callers.entries()) {
      const path = `marks/mcp${i}`;
      mcp[`${name}: first`] = await A.dataWrite(caller, [set(path, { by: name })], { writeId: "markclient.1" });
      mcp[`${name}: the same writeId again (a replay)`] = await A.dataWrite(
        caller,
        [set(path, { by: name, again: true })],
        { writeId: "markclient.1" },
      );
    }
    const me: Caller = { kind: "member", email: AUTHOR };
    mcp["member: a larger n, a new path"] = await A.dataWrite(me, [set("marks/mcp5", { n: 2 })], {
      writeId: "markclient.2",
    });
    mcp["member: n 1 again, on another new path (exact marks)"] = await A.dataWrite(me, [set("marks/mcp6", { n: 1 })], {
      writeId: "markclient.1",
    });
    mcp["member: a tab's wid as writeId (MCP marks have their own prefix)"] = await A.dataWrite(
      me,
      [set("marks/mcp7", { n: 1 })],
      { writeId: "tabmarks0.1" },
    );
    mcp["follow with data reach (refused)"] = await C.dataWrite(
      {
        kind: "follow",
        from: id("A"),
        root: "link",
        rootId: bob,
        level: "data",
        person: "Bob",
        publisher: EDITOR,
        member: null,
        until: null,
      } as Caller,
      [set("marks/follow", { by: "follow" })],
      { writeId: "markclient.1" },
    );
    out["MCP writes"] = mcp;

    // Sockets: hello, then a write with a wid, then the same wid again.
    const socket = async (target: DurableObjectStub, claims: unknown, path: string, wid: string) => {
      reseed(`socket ${path}`);
      const c = new Client(await target.fetch(upgrade(claims)));
      c.send({ t: "hello" });
      const welcome = maskTokens(await c.next()) as { t?: string };
      c.send({ t: "write", rid: 1, wid, ops: [set(path, { wid })] });
      const first = await c.next();
      c.send({ t: "write", rid: 2, wid, ops: [set(path, { wid, again: true })] });
      const again = await c.next();
      c.close();
      return { welcome: welcome.t, first, again };
    };
    const a = artifactDo(id("A"));
    out["socket writes"] = {
      "link (Bob, data)": await socket(a, { kind: "link", linkId: bob }, "marks/ws0", "tabmarks0.1"),
      "owner token": await socket(a, { kind: "owner", mid: midOf("A", AUTHOR), exp: EXP }, "marks/ws1", "tabmarks1.1"),
      "view session of a link (Bob)": await socket(
        a,
        { kind: "view", subject: "link", linkId: bob, exp: EXP },
        "marks/ws2",
        "tabmarks2.1",
      ),
      "view session of a member (the editor)": await socket(
        a,
        { kind: "view", subject: "member", mid: midOf("A", EDITOR), exp: EXP },
        "marks/ws3",
        "tabmarks3.1",
      ),
      "the same wid on another socket of the same link (a replay)": await socket(
        a,
        { kind: "link", linkId: bob },
        "marks/ws0",
        "tabmarks0.1",
      ),
      "the same wid through another link (Fay), another path": await socket(
        a,
        { kind: "link", linkId: linkId("Fay") },
        "marks/ws5",
        "tabmarks0.1",
      ),
      "follow with data reach (on C)": await socket(
        artifactDo(id("C")),
        {
          kind: "follow",
          from: id("A"),
          root: "link",
          rootId: bob,
          level: "data",
          person: "Bob",
          publisher: EDITOR,
          member: null,
          until: null,
        },
        "marks/ws4",
        "tabmarks4.1",
      ),
    };

    const rows = async (stub: DurableObjectStub) =>
      ((await goldenDumpOf(stub)).tables["docs"] ?? [])
        .filter((r) => String(r["path"]).startsWith("marks/"))
        .map((r) => ({ path: r["path"], v: r["v"], by: r["by"], w: r["w"], data: r["data"] }))
        .sort((x, y) => (String(x.path) < String(y.path) ? -1 : 1));
    out["rows of A"] = await rows(a);
    out["rows of C"] = await rows(artifactDo(id("C")));

    await golden("marks.json", goldenJson(out));
    bite("marks.json", out);
  });
});

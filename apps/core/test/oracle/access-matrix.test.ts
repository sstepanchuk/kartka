// The access matrix (CODEMAP 8, the oracles): caller kind x row state x trash x surface, recorded through the Artifact
// DO's RPCs on today's code. `access()` is a private DO method that reads SQL, so it is recorded, not copied. U1 (the
// Caller model, the named surface policies, `disclose()`) must keep every cell; golden/access-matrix.json pins them.
//
// One fresh card per cell, so no cell sees another's writes: the surfaces run in a fixed order (reads, then writes,
// trash and restore last), each against its own target rows (a link to extend, a link to revoke, an editor to remove).
// The DO clock is frozen: rows are made at T0, every call runs at T1 = T0 + 2 h. The surfaces cover every call of
// `access`/`require` in artifact.ts (allowTrashed, person, level) and the socket (the bye reason and the close code).
// Ids that the DO makes are never printed: a cell holds codes, levels and kinds only.
//
// Rewrite: cd apps/core && VITE_KARTKA_GOLDEN_WRITE=1 npx vitest run test/oracle/access-matrix.test.ts

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LIST_FILES_LIMIT_MAX, type FollowClaims, type MemberCaller } from "../../src/contracts/artifact-rpc.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { buildUpgradeRequest } from "../../src/contracts/forward.ts";
import { goldenJson, goldens } from "../do/compat-golden.ts";
import { guardConsole } from "../support/console-guard.ts";
import { seedCard, type SeededCard } from "../support/seed.ts";
import { seededIds } from "../support/ids.ts";
import { TestSocket } from "../support/socket.ts";

const golden = goldens(import.meta.glob("./golden/*", { query: "?raw", import: "default", eager: true }), "./golden");

guardConsole();

const T0 = Date.UTC(2035, 0, 1, 12);
const T1 = T0 + 2 * 3600_000;
const AUTHOR = "author@example.com";
const EDITOR = "editor@example.com";
const VICTIM = "victim@example.com";
const OUTSIDER = "outsider@example.com";
/** Card A of the follows: only its id matters to B (A's own checks ran in the Worker). */
const A = "aaaaaaaaaaaa";
const A_LINK = "AlinkA01";
const A_MID = "AmidA001";

type State = "live" | "revoked" | "expired" | "removed" | "token-exp";
const STATES: readonly State[] = ["live", "revoked", "expired", "removed", "token-exp"];

/** The caller kinds and the states each one has; any other state of a kind is `n/a`. */
const KINDS = {
  "link-view": ["live", "revoked", "expired", "removed"],
  "link-data": ["live", "revoked", "expired", "removed"],
  "owner-author": ["live", "token-exp"],
  "owner-editor": ["live", "removed", "token-exp"],
  "member-author": ["live"],
  "member-editor": ["live", "removed"],
  "view-link": ["live", "revoked", "expired", "removed", "token-exp"],
  "view-member-author": ["live", "token-exp"],
  "view-member-editor": ["live", "removed", "token-exp"],
  "follow-link": ["live", "revoked", "expired", "removed"],
  "follow-member-in": ["live", "revoked", "removed"],
  "follow-member-out": ["live", "revoked", "removed"],
} as const satisfies Record<string, readonly State[]>;
type Kind = keyof typeof KINDS;

const NA: Record<string, string> = {
  revoked: "only a link row (or a follow's cut) is revoked",
  expired: "only a link row expires",
  removed: "the author cannot be removed",
  "token-exp": "the token carries no exp",
};

type Cell = Record<string, string>;

const member = (email: string): MemberCaller => ({ kind: "member", email });

/** One outcome as a short code: `ok` with what access gave, or `err:<code>`. */
function code(r: unknown): string {
  if (r === null || typeof r !== "object") return `? ${String(r)}`;
  const o = r as Record<string, unknown>;
  if (o["ok"] === true) {
    const extra: string[] = [];
    const access = (o["access"] ?? o) as Record<string, unknown>;
    if (typeof access["level"] === "string") extra.push(String(access["level"]));
    const s = access["subject"] as Record<string, unknown> | undefined;
    if (s !== undefined)
      extra.push(
        `${String(s["kind"])}${s["kind"] === "member" ? `/${String(s["role"])}` : s["kind"] === "follow" ? `/${String(s["root"])}` : ""}`,
        `person=${String(s["person"])}`,
      );
    const body = o["body"] as Record<string, unknown> | undefined;
    if (body !== undefined && typeof body["level"] === "string") extra.push(String(body["level"]));
    return extra.length === 0 ? "ok" : `ok ${extra.join(" ")}`;
  }
  const field = o["field"] === undefined ? "" : ` field=${String(o["field"])}`;
  return `err:${String(o["error"])}${field}`;
}

async function socket(card: SeededCard, claims: Parameters<typeof buildUpgradeRequest>[0]): Promise<string> {
  const res = await card.stub.fetch(buildUpgradeRequest(claims, { country: null }));
  if (res.status !== 101 || res.webSocket === null) return `http:${res.status}`;
  const sock = new TestSocket(res.webSocket);
  try {
    await sock.wait(50);
    const bye = sock.queue.find((m) => m["t"] === "bye");
    if (bye !== undefined || sock.closed !== null) {
      const closed = await sock.waitClosed();
      return `bye:${String(bye?.["reason"])} close:${closed.code}`;
    }
    const w = await sock.welcome();
    return `welcome ${String(w["level"])} person=${String(w["person"])}`;
  } finally {
    sock.close();
  }
}

type Setup = {
  card: SeededCard;
  links: Record<"view" | "data" | "extend" | "revoke" | "victimLink", string>;
  mids: Record<"author" | "editor", string>;
  fileId: string;
};

let cardNo = 0;

/** A fresh card B for one cell: its rows in `state` for the kind, and in the trash when `trashed`. */
async function setup(kind: Kind, state: State, trashed: boolean): Promise<Setup> {
  ArtifactDO.clock = () => T0;
  const ids = seededIds(`access-matrix/${++cardNo}`);
  const card = await seedCard({ ids, title: "Matrix", author: AUTHOR, editors: [EDITOR, VICTIM], reach: "data" });
  const author = member(AUTHOR);
  const mk = async (level: "view" | "data", expiresAt: number | null): Promise<string> => {
    const r = await card.stub.createLink(author, { person: `P-${level}`, level, expiresAt });
    if (!r.ok) throw new Error(`createLink: ${r.error}`);
    return r.link.id;
  };
  const linkExpiry = state === "expired" ? T0 + 3600_000 : null;
  const links = {
    view: await mk("view", linkExpiry),
    data: await mk("data", linkExpiry),
    extend: await mk("view", T0 + 86_400_000),
    revoke: await mk("view", null),
    victimLink: await mk("view", null),
  };
  // A link kind's own row: the link (or the link of a view session).
  const byLink = kind === "link-view" || kind === "link-data" || kind === "view-link";
  if (state === "revoked" && byLink) {
    await card.stub.revokeLink(author, links.view as never);
    await card.stub.revokeLink(author, links.data as never);
  }
  if (state === "removed" && byLink) {
    // A link id that no row holds.
    links.view = "zzzzzzzz";
    links.data = "zzzzzzzz";
  }
  const file = await card.stub.recordFile(author, { id: ids.file(), name: "a.txt", type: "text/plain", size: 1 });
  if (!file.ok) throw new Error(`recordFile: ${file.error}`);
  const editorMid = card.editors[0]!.mid;
  // Every other kind's row is the editor's (a follow's voucher is the editor too).
  if (state === "removed" && !byLink) {
    const r = await card.stub.removeMember(author, EDITOR);
    if (!r.ok) throw new Error(`removeMember: ${r.error}`);
  }
  if (trashed) {
    const r = await card.stub.trash(author);
    if (!r.ok) throw new Error(`trash: ${r.error}`);
  }
  ArtifactDO.clock = () => T1;
  // A follow's revocation is A's cut: in memory for FOLLOW_CUT_MS from now, so it is made at T1.
  if (state === "revoked" && kind === "follow-link")
    await card.stub.followCut({ from: A as never, root: `l:${A_LINK}`, mode: "cut" });
  if (state === "revoked" && kind.startsWith("follow-member"))
    await card.stub.followCut({ from: A as never, root: `m:${A_MID}`, mode: "cut" });
  return { card, links, mids: { author: card.author.mid, editor: editorMid }, fileId: file.file.id };
}

/** The caller of `kind` in `state` (the rows were set by `setup`). */
function callerOf(kind: Kind, state: State, s: Setup): unknown {
  const exp = state === "token-exp" ? T1 / 1000 - 1 : T1 / 1000 + 3600;
  const until = state === "expired" ? T0 + 3600_000 : null;
  switch (kind) {
    case "link-view":
      return { kind: "link", linkId: s.links.view };
    case "link-data":
      return { kind: "link", linkId: s.links.data };
    case "owner-author":
      return { kind: "owner", mid: s.mids.author, exp };
    case "owner-editor":
      return { kind: "owner", mid: s.mids.editor, exp };
    case "member-author":
      return member(AUTHOR);
    case "member-editor":
      return member(EDITOR);
    case "view-link":
      return { kind: "view", subject: "link", linkId: s.links.data, exp };
    case "view-member-author":
      return { kind: "view", subject: "member", mid: s.mids.author, exp };
    case "view-member-editor":
      return { kind: "view", subject: "member", mid: s.mids.editor, exp };
    case "follow-link":
      return {
        kind: "follow",
        from: A,
        root: "link",
        rootId: A_LINK,
        level: "data",
        person: "Fiona",
        publisher: EDITOR,
        member: null,
        until,
      } satisfies Record<keyof FollowClaims, unknown>;
    case "follow-member-in":
      return {
        kind: "follow",
        from: A,
        root: "member",
        rootId: A_MID,
        level: "owner",
        person: "editor",
        publisher: EDITOR,
        member: EDITOR,
        until: null,
      };
    case "follow-member-out":
      return {
        kind: "follow",
        from: A,
        root: "member",
        rootId: A_MID,
        level: "owner",
        person: "outsider",
        publisher: EDITOR,
        member: OUTSIDER,
        until: null,
      };
  }
}

/** Every surface, in a fixed order: reads, the socket, then writes, trash and restore last. */
async function surfaces(s: Setup, caller: unknown): Promise<Cell> {
  const stub = s.card.stub as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const cell: Cell = {};
  const run = async (name: string, f: () => Promise<unknown>): Promise<void> => {
    try {
      cell[name] = code(await f());
    } catch (e) {
      cell[name] = `throws ${e instanceof Error ? e.message.slice(0, 80) : String(e)}`;
    }
  };
  await run("resolveAccess", () => stub["resolveAccess"]!(caller));
  await run("getMeta", () => stub["getMeta"]!(caller));
  await run("dataGet", () => stub["dataGet"]!(caller, "tasks/t1"));
  await run("dataQuery", () => stub["dataQuery"]!(caller, { collection: "tasks" }));
  await run("dataCollections", () => stub["dataCollections"]!(caller));
  await run("dataJson", () => stub["dataJson"]!(caller));
  await run("agentView", () => stub["agentView"]!(caller, { noOpen: true }));
  await run("agentView head", () => stub["agentView"]!(caller, { head: true }));
  await run("agentView preview", () => stub["agentView"]!(caller, { head: true, preview: true }));
  await run("listFiles", () => stub["listFiles"]!(caller, { limit: LIST_FILES_LIMIT_MAX }));
  await run("getFile", () => stub["getFile"]!(caller, s.fileId));
  await run("canUpload", () => stub["canUpload"]!(caller, 10));
  try {
    cell["socket"] = await socket(s.card, caller as never);
  } catch (e) {
    cell["socket"] = `throws ${e instanceof Error ? e.message.slice(0, 80) : String(e)}`;
  }
  await run("listLinks", () => stub["listLinks"]!(caller));
  await run("dataWrite", () => stub["dataWrite"]!(caller, [{ op: "set", path: "tasks/w", data: { a: 1 } }]));
  const fid = "f".repeat(16);
  await run("recordFile", () => stub["recordFile"]!(caller, { id: fid, name: "b.txt", type: "text/plain", size: 1 }));
  await run("forgetFile", () => stub["forgetFile"]!(caller, fid));
  const meta = await s.card.stub.getMeta(member(AUTHOR));
  const version = meta.ok ? meta.meta.version : 1;
  await run("commitVersion", () =>
    stub["commitVersion"]!(caller, {
      baseVersion: version,
      rev: `v${version + 1}-matrix00`,
      manifest: s.card.manifest,
    }),
  );
  await run("createLink", () => stub["createLink"]!(caller, { person: "New", level: "view", expiresAt: null }));
  await run("extendLink", () => stub["extendLink"]!(caller, s.links.extend, { by: 3600, fromNow: false }));
  await run("revokeLink", () => stub["revokeLink"]!(caller, s.links.revoke));
  await run("addMember", () => stub["addMember"]!(caller, "new@example.com"));
  await run("removeMember", () => stub["removeMember"]!(caller, VICTIM));
  await run("trash", () => stub["trash"]!(caller));
  await run("restore", () => stub["restore"]!(caller));
  return cell;
}

describe("the access matrix", () => {
  beforeAll(() => {
    ArtifactDO.clock = () => T0;
  });
  afterAll(() => {
    ArtifactDO.clock = () => Date.now();
  });

  it("caller kind x row state x trash x surface, through the RPCs", async () => {
    const grid: Record<string, Cell | string> = {};
    let cells = 0;
    for (const kind of Object.keys(KINDS) as Kind[]) {
      for (const state of STATES) {
        for (const trashed of [false, true]) {
          const key = `${kind} ${state}${trashed ? " trashed" : ""}`;
          if (!(KINDS[kind] as readonly State[]).includes(state)) {
            grid[key] = `n/a: ${NA[state]}`;
            continue;
          }
          const s = await setup(kind, state, trashed);
          grid[key] = await surfaces(s, callerOf(kind, state, s));
          cells++;
        }
      }
    }
    expect(cells).toBeGreaterThan(60);
    await golden("access-matrix.json", goldenJson(grid));
  });
});

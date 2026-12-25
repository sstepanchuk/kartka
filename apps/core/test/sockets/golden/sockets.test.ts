// Socket transcripts per caller kind (CODEMAP 8; the harness and the update command: transcript.ts).
// Each test is the life of one caller kind's sockets through the real Worker and DOs, written to ./files/<kind>.txt:
//   link          a person's link (data)
//   owner         an owner token (an editor of the card)
//   view-link     a chat view session of a person's link (view)
//   view-member   a chat view session of a member (the editor)
//   follow-link   card B opened through card A with a person's link of A (`<A>~<link token>`)
//   follow-owner  card B opened through card A with an owner token of A (`<A>~<owner token>`)
// Every kind: open, hello and welcome, sub and docs, write and ack (another socket hears changes), an agent's write
// as changes, ct_req and ct (a second one within CT_REQ_INTERVAL_MS ignored), a reconnect with `since`, the reload on
// publish, and a write burst over SOCKET_RATE (4429). Then the ends that the kind can have: an exp or expiry, an
// extend, a revoke, removeMember, the trash, the follow recheck (12 h, A's extend, B's reach) and A's fan-out cuts,
// each on a fresh socket, each followed by the next open with the same token.

import type { ArtifactId, LinkId, Revision } from "@kartka/proto/ids";
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest";
import type { MemberRow, Reach } from "../../../src/contracts/artifact-rpc.ts";
import type { LinkLevel } from "@kartka/proto/share";
import { followToken, ownerTokenFor, seedCard, seedLink, viewTokenFor, type SeededCard, type SeededLink } from "../../support/seed.ts";
import { guardConsole } from "../../support/console-guard.ts";
import { whenSpaceSynced } from "../../support/sync.ts";
import { inReleaseLayout } from "../../migrate/replant.ts";
import { captureOpens, DAY, freezeClock, golden, GOLDEN_WRITE, HOUR, MIN, SEC, stillCaptured, T0, thawClock, Transcript, type Sock } from "./transcript.ts";

const files = import.meta.glob("./files/*.txt", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

guardConsole();

const KINDS = ["link", "owner", "view-link", "view-member", "follow-link", "follow-owner"] as const;
type Kind = (typeof KINDS)[number];

const AUTHOR = "author@example.com";
const EDITOR = "editor@example.com";
const asMember = (email: string) => ({ kind: "member", email }) as const;

beforeAll(() => freezeClock());
afterAll(() => thawClock());

// ---------------------------------------------------------------------------------------------------------
// The world of one test: card A (a list, editor added, one edge to B) and card B (a recipe, reach `data`, the same
// editor), each with seeded documents.

type World = {
  t: Transcript;
  A: SeededCard;
  B: SeededCard;
  editorA: MemberRow;
  editorB: MemberRow;
  /** The seq of each card after its seeded documents. */
  seqA: number;
  seqB: number;
  revs: { A: Revision[]; B: Revision[] };
};

/**
 * `layout: "release"` (MG1, decision 125): A and B go back to the rows of the release before MG1 after their seed
 * writes, so the follow runs on cards that MG1 migrates at their next wake. The transcript must not change.
 */
async function world(kind: Kind, letter: string, layout: "current" | "release" = "current"): Promise<World> {
  // Every test starts at T0 on its own cards, so it reads the same alone (`-t`) as in the whole file.
  vi.setSystemTime(T0);
  const t = new Transcript(`socket transcript: ${kind} (refactor P0.6; apps/core/test/sockets/golden/transcript.ts says how to read and rewrite it)`);
  // On a failure the transcript so far goes to the console (it holds no token: every token is a placeholder).
  onTestFailed(() => console.log(t.lines.join("\n")));
  const idA = `p6${letter}a00000000` as ArtifactId;
  const idB = `p6${letter}b00000000` as ArtifactId;
  const revs = {
    A: ["v1-aaaaaaaa", "v2-aaaaaaab", "v3-aaaaaaac", "v4-aaaaaaad"] as Revision[],
    B: ["v1-bbbbbbbb", "v2-bbbbbbbc", "v3-bbbbbbbd", "v4-bbbbbbbe"] as Revision[],
  };
  const B = await seedCard({ id: idB, rev: revs.B[0], title: "Pasta", reach: "data", editors: [EDITOR] });
  const A = await seedCard({ id: idA, rev: revs.A[0], title: "Shopping", links: [idB], editors: [EDITOR] });
  const wa = await A.stub.dataWrite(asMember(AUTHOR), [
    { op: "set", path: "items/milk", data: { n: 1 } },
    { op: "set", path: "items/bread", data: { n: 2 } },
  ] as never);
  const wb = await B.stub.dataWrite(asMember(AUTHOR), [{ op: "set", path: "steps/boil", data: { text: "Boil water" } }] as never);
  if (!wa.ok || !wb.ok) throw new Error("seed writes failed");
  if (layout === "release") await inReleaseLayout(idA, idB);
  await captureOpens(idA, idB);
  t.scrub.add(idA, "<A>");
  t.scrub.add(idB, "<B>");
  t.scrub.add(A.author.mid, "<A.mid:author>");
  t.scrub.add(A.editors[0]!.mid, "<A.mid:editor>");
  t.scrub.add(B.author.mid, "<B.mid:author>");
  t.scrub.add(B.editors[0]!.mid, "<B.mid:editor>");
  for (const r of revs.A) t.scrub.rev(idA, "A", r);
  for (const r of revs.B) t.scrub.rev(idB, "B", r);
  t.lines.push(
    "# A: Shopping (author, editor; items/milk, items/bread; one edge to B, vouched by the author)",
    "# B: Pasta (author, editor; reach data; steps/boil)",
  );
  return { t, A, B, editorA: A.editors[0]!, editorB: B.editors[0]!, seqA: wa.seq, seqB: wb.seq, revs };
}

/** A person's link of A, named `<A.link:<person>>` in the transcript. */
async function linkOf(w: World, person: string, level: LinkLevel, expiresAt: number | null = null): Promise<SeededLink> {
  const l = await w.t.rpc(`A createLink ${person} (${level}${expiresAt === null ? "" : `, ends ${expiresAt - Date.now()} ms from now`})`, () =>
    seedLink(w.A, { person, level, expiresAt }),
  );
  w.t.scrub.add(l.linkId, `<A.link:${person}>`);
  return l;
}

const ownerTok = async (card: SeededCard, m: MemberRow): Promise<string> => (await ownerTokenFor(card, { mid: m.mid })).token;
const viewLinkTok = async (card: SeededCard, linkId: LinkId): Promise<string> => (await viewTokenFor(card, { subject: { kind: "link", linkId } })).token;
const viewMemberTok = async (card: SeededCard, m: MemberRow): Promise<string> => (await viewTokenFor(card, { subject: { kind: "member", mid: m.mid } })).token;

async function publish(w: World, card: "A" | "B", version: number, reach?: Reach | null): Promise<void> {
  const c = card === "A" ? w.A : w.B;
  const revs = card === "A" ? w.revs.A : w.revs.B;
  const input = {
    baseVersion: version - 1,
    rev: revs[version - 1]!,
    manifest: c.manifest,
    // A keeps its edge to B; B has none.
    ...(card === "A" ? { links: [w.B.id] } : {}),
    ...(reach !== undefined ? { reach } : {}),
  };
  await w.t.rpc(`${card} commitVersion v${version} by the author${reach !== undefined ? ` (reach ${reach})` : ""}`, () => c.stub.commitVersion(asMember(AUTHOR), input));
}

/** Opens a socket that must upgrade, and says hello. */
async function live(w: World, name: string, id: ArtifactId, token: string, tokenName: string): Promise<Sock> {
  const s = await w.t.open(name, id, token, tokenName);
  if (s === null) throw new Error(`${name}: no socket`);
  await w.t.say(s, { t: "hello" });
  return s;
}

/** Opens and waits for the server's end (a refusal answered as `bye`), or writes the HTTP refusal. */
async function refused(w: World, name: string, id: ArtifactId, token: string, tokenName: string): Promise<void> {
  const s = await w.t.open(name, id, token, tokenName);
  if (s !== null) await w.t.ends(s);
}

function hangUp(w: World, ...socks: Sock[]): void {
  for (const s of socks) {
    s.hangUp();
    w.t.lines.push(`${s.name} hangs up`);
    w.t.socks.splice(w.t.socks.indexOf(s), 1);
  }
}

type Main = {
  card: "A" | "B";
  token: () => Promise<string>;
  tokenName: string;
  canWrite: boolean;
};

/** Steps 1 to 8, the same for every kind; the main socket `s` ends with the 4429. */
async function mainFlow(w: World, m: Main): Promise<void> {
  const { t } = w;
  const card = m.card === "A" ? w.A : w.B;
  const collection = m.card === "A" ? "items" : "steps";
  const first = m.card === "A" ? "items/milk" : "steps/boil";
  const seq = m.card === "A" ? w.seqA : w.seqB;
  const token = await m.token();

  t.note("1. open, hello and welcome");
  const s = await t.open("s", card.id, token, m.tokenName);
  if (s === null) throw new Error("s: no socket");
  await t.say(s, { t: "hello" });

  t.note("2. sub and docs");
  await t.say(s, { t: "sub", rid: s.rid++, collection });

  t.note(`3. write and ack; ${m.canWrite ? "another socket hears changes, the writer only its ack" : "the level refuses it, nobody hears changes"}`);
  t.advance(SEC);
  const peer = await live(w, "peer", card.id, await ownerTok(card, card.author), `owner author of ${m.card}`);
  const rid = s.rid++;
  await t.say(s, { t: "write", rid, wid: `tabS.${rid}`, ops: [{ op: "set", path: `${collection}/eggs`, data: { n: 3 } }] });
  if (m.canWrite) await t.frames(peer);
  await t.quiet(s);
  await t.quiet(peer);

  t.note("4. a write by an agent reaches both as changes");
  t.advance(SEC);
  await t.rpc(`${m.card} dataWrite by the author: update ${first}`, () => card.stub.dataWrite(asMember(AUTHOR), [{ op: "update", path: first, data: { n: 5 }, ifVersion: 1 }] as never));
  await t.frames(s);
  await t.frames(peer);

  t.note("5. ct_req and ct; a second ct_req within 60 s is ignored");
  t.advance(SEC);
  await t.say(s, { t: "ct_req" });
  t.advance(SEC);
  await t.send(s, { t: "ct_req" });
  await t.quiet(s);

  t.note("6. a reconnect: hello with since (the seq after the seeded documents)");
  const s2 = await t.open("s2", card.id, token, m.tokenName);
  if (s2 === null) throw new Error("s2: no socket");
  await t.say(s2, { t: "hello", since: seq });

  t.note("7. a publish: reload on every socket that said hello");
  t.advance(SEC);
  await publish(w, m.card, 2);
  await t.frames(s);
  await t.frames(s2);
  await t.frames(peer);
  hangUp(w, s2, peer);

  t.note("8. 21 writes in one window (SOCKET_RATE.write.messages is 20): 20 acks, then 4429");
  t.advance(SEC);
  for (let i = 0; i < 21; i++) {
    const r = s.rid++;
    await t.send(s, { t: "write", rid: r, ops: [] });
  }
  await t.ends(s);
}

async function finish(w: World, kind: Kind): Promise<void> {
  const text = await w.t.finish();
  expect(await stillCaptured(w.A.id, w.B.id), "the DOs still write opens to the recorder").toBe(true);
  await whenSpaceSynced(w.A.id, w.B.id);
  await golden(files, `${kind}.txt`, text);
}

// ---------------------------------------------------------------------------------------------------------

describe("socket transcripts per caller kind (P0.6)", () => {
  it("link: a person's link", async () => {
    const w = await world("link", "l");
    const { t, A } = w;
    const bob = await linkOf(w, "Bob", "data");
    await mainFlow(w, { card: "A", token: async () => bob.token, tokenName: "link Bob", canWrite: true });

    t.note("9. a second hello, and a message before hello: 4400");
    t.advance(SEC);
    const x = await live(w, "x", A.id, bob.token, "link Bob");
    await t.send(x, { t: "hello" });
    await t.ends(x);
    const y = await t.open("y", A.id, bob.token, "link Bob");
    if (y === null) throw new Error("y: no socket");
    await t.send(y, { t: "sub", rid: 1, collection: "items" });
    await t.ends(y);

    t.note("10. extend: Carol's link (ends in 10 min) gets +1 day, Dan's (the same end) does not");
    t.advance(SEC);
    const carol = await linkOf(w, "Carol", "data", Date.now() + 10 * MIN);
    const dan = await linkOf(w, "Dan", "view", Date.now() + 10 * MIN);
    const c = await live(w, "carol", A.id, carol.token, "link Carol");
    const d = await live(w, "dan", A.id, dan.token, "link Dan");
    await t.rpc("A extendLink Carol by 86400 s (from its end)", () => A.stub.extendLink(asMember(AUTHOR), carol.linkId, { by: 86_400, fromNow: false }));
    t.advance(11 * MIN);
    await t.quiet(c);
    await t.quiet(d);
    t.advance(DAY);
    await t.quiet(c);
    await refused(w, "carol2", A.id, carol.token, "link Carol");

    t.note("11. revoke: bye on the link's socket; the next open is refused");
    t.advance(SEC);
    const b2 = await live(w, "bob2", A.id, bob.token, "link Bob");
    await t.rpc("A revokeLink Bob", () => A.stub.revokeLink(asMember(AUTHOR), bob.linkId));
    await t.ends(b2);
    await refused(w, "bob3", A.id, bob.token, "link Bob");

    t.note("12. trash: bye on the card's sockets; the next open is refused");
    t.advance(SEC);
    const alice = await linkOf(w, "Alice", "data");
    const al = await live(w, "alice", A.id, alice.token, "link Alice");
    await t.rpc("A trash by the author", () => A.stub.trash(asMember(AUTHOR)));
    await t.ends(al);
    await refused(w, "alice2", A.id, alice.token, "link Alice");
    await finish(w, "link");
  });

  it("owner: an editor's owner token", async () => {
    const w = await world("owner", "o");
    const { t, A, editorA } = w;
    await mainFlow(w, { card: "A", token: () => ownerTok(A, editorA), tokenName: "owner editor", canWrite: true });

    t.note("9. the token's exp passes (12 h): the open socket is still served; the next open with it hears expired");
    t.advance(SEC);
    const tok = await ownerTok(A, editorA);
    const e = await live(w, "e", A.id, tok, "owner editor");
    t.advance(12 * HOUR + SEC);
    await t.quiet(e);
    await refused(w, "e2", A.id, tok, "owner editor, past its exp");
    hangUp(w, e);

    t.note("10. trash: an owner token hears deleted; the next open too; then the author restores");
    t.advance(SEC);
    const tr = await ownerTok(A, editorA);
    const s = await live(w, "trash", A.id, tr, "owner editor");
    await t.rpc("A trash by the author", () => A.stub.trash(asMember(AUTHOR)));
    await t.ends(s);
    await refused(w, "trash2", A.id, tr, "owner editor");
    await t.rpc("A restore by the author", () => A.stub.restore(asMember(AUTHOR)));

    t.note("11. removeMember: the member's socket hears revoked; the next open too");
    t.advance(SEC);
    const rm = await ownerTok(A, editorA);
    const r = await live(w, "removed", A.id, rm, "owner editor");
    await t.rpc("A removeMember editor by the author", () => A.stub.removeMember(asMember(AUTHOR), EDITOR));
    await t.ends(r);
    await refused(w, "removed2", A.id, rm, "owner editor");
    await finish(w, "owner");
  });

  it("view-link: a chat view session of a person's link", async () => {
    const w = await world("view-link", "v");
    const { t, A } = w;
    const eve = await linkOf(w, "Eve", "view");
    await mainFlow(w, { card: "A", token: () => viewLinkTok(A, eve.linkId), tokenName: "view session of link Eve", canWrite: false });

    t.note("9. the session's exp passes (10 min): the open socket is still served; the next open with it: 401");
    t.advance(SEC);
    const tok = await viewLinkTok(A, eve.linkId);
    const v = await live(w, "v", A.id, tok, "view session of link Eve");
    t.advance(10 * MIN + SEC);
    await t.quiet(v);
    await refused(w, "v2", A.id, tok, "view session of link Eve, past its exp");
    hangUp(w, v);

    t.note("10. extend: Frank's link (ends in 10 min) gets +1 day; his session's socket keeps up with it");
    t.advance(SEC);
    const frank = await linkOf(w, "Frank", "view", Date.now() + 10 * MIN);
    const f = await live(w, "frank", A.id, await viewLinkTok(A, frank.linkId), "view session of link Frank");
    await t.rpc("A extendLink Frank by 86400 s (from its end)", () => A.stub.extendLink(asMember(AUTHOR), frank.linkId, { by: 86_400, fromNow: false }));
    t.advance(11 * MIN);
    await t.quiet(f);
    t.advance(DAY);
    await t.quiet(f);

    t.note("11. revoke: bye on the session's socket; a new session of that link is refused");
    t.advance(SEC);
    const r = await live(w, "eve2", A.id, await viewLinkTok(A, eve.linkId), "view session of link Eve");
    await t.rpc("A revokeLink Eve", () => A.stub.revokeLink(asMember(AUTHOR), eve.linkId));
    await t.ends(r);
    await refused(w, "eve3", A.id, await viewLinkTok(A, eve.linkId), "a new view session of link Eve");

    t.note("12. trash: bye on the session's socket; a new session is refused");
    t.advance(SEC);
    const gil = await linkOf(w, "Gil", "data");
    const g = await live(w, "gil", A.id, await viewLinkTok(A, gil.linkId), "view session of link Gil");
    await t.rpc("A trash by the author", () => A.stub.trash(asMember(AUTHOR)));
    await t.ends(g);
    await refused(w, "gil2", A.id, await viewLinkTok(A, gil.linkId), "a new view session of link Gil");
    await finish(w, "view-link");
  });

  it("view-member: a chat view session of a member", async () => {
    const w = await world("view-member", "w");
    const { t, A, editorA } = w;
    await mainFlow(w, { card: "A", token: () => viewMemberTok(A, editorA), tokenName: "view session of member editor", canWrite: true });

    t.note("9. the session's exp passes (10 min): the open socket is still served; the next open with it: 401");
    t.advance(SEC);
    const tok = await viewMemberTok(A, editorA);
    const v = await live(w, "v", A.id, tok, "view session of member editor");
    t.advance(10 * MIN + SEC);
    await t.quiet(v);
    await refused(w, "v2", A.id, tok, "view session of member editor, past its exp");
    hangUp(w, v);

    t.note("10. trash: a member's session hears deleted; a new session too; then the author restores");
    t.advance(SEC);
    const s = await live(w, "trash", A.id, await viewMemberTok(A, editorA), "view session of member editor");
    await t.rpc("A trash by the author", () => A.stub.trash(asMember(AUTHOR)));
    await t.ends(s);
    await refused(w, "trash2", A.id, await viewMemberTok(A, editorA), "a new view session of member editor");
    await t.rpc("A restore by the author", () => A.stub.restore(asMember(AUTHOR)));

    t.note("11. removeMember: the member's session hears revoked; a new session of that member too");
    t.advance(SEC);
    const r = await live(w, "removed", A.id, await viewMemberTok(A, editorA), "view session of member editor");
    await t.rpc("A removeMember editor by the author", () => A.stub.removeMember(asMember(AUTHOR), EDITOR));
    await t.ends(r);
    await refused(w, "removed2", A.id, await viewMemberTok(A, editorA), "a new view session of the removed editor");
    await finish(w, "view-member");
  });

  for (const [layout, links, owners] of [["current", "f", "g"], ["release", "m", "n"]] as const) {
  const on = layout === "current" ? "" : " (MG1: A and B planted in the release's rows, migrated at their wake)";
  it(`follow-link: card B through card A with a person's link of A${on}`, async () => {
    const w = await world("follow-link", links, layout);
    const { t, A, B } = w;
    const bob = await linkOf(w, "Bob", "data");
    const viaBob = followToken(A.id, bob.token);
    await mainFlow(w, { card: "B", token: async () => viaBob, tokenName: "follow A~link Bob", canWrite: true });

    t.note("9. 12 h pass: the next message closes 4001 recheck, no bye; the next open is served");
    t.advance(SEC);
    const r = await live(w, "f", B.id, viaBob, "follow A~link Bob");
    t.advance(12 * HOUR + SEC);
    await t.quiet(r);
    const r2 = await live(w, "f2", B.id, viaBob, "follow A~link Bob");
    hangUp(w, r2);

    t.note("10. A extends the root link (an end from now): A's fan-out closes the follow 4001; the next open is served");
    t.advance(SEC);
    const x = await live(w, "ext", B.id, viaBob, "follow A~link Bob");
    await t.rpc("A extendLink Bob by 86400 s (from now)", () => A.stub.extendLink(asMember(AUTHOR), bob.linkId, { by: 86_400, fromNow: true }));
    await t.ends(x);
    const x2 = await live(w, "ext2", B.id, viaBob, "follow A~link Bob");
    hangUp(w, x2);

    t.note("11. B publishes with a new reach (view): its follows close 4001 and get no reload; the owner socket gets it");
    t.advance(SEC);
    const p = await live(w, "reach", B.id, viaBob, "follow A~link Bob");
    const o = await live(w, "owner", B.id, await ownerTok(B, B.author), "owner author of B");
    await publish(w, "B", 3, "view");
    await t.ends(p);
    await t.frames(o);
    const p2 = await live(w, "reach2", B.id, viaBob, "follow A~link Bob");
    hangUp(w, p2, o);

    t.note("12. A revokes the root link: A's fan-out cut, bye; the next open is refused by the Worker");
    t.advance(SEC);
    const v = await live(w, "revoke", B.id, viaBob, "follow A~link Bob");
    await t.rpc("A revokeLink Bob", () => A.stub.revokeLink(asMember(AUTHOR), bob.linkId));
    await t.ends(v);
    await refused(w, "revoke2", B.id, viaBob, "follow A~link Bob");

    t.note("13. A is trashed: A's fan-out cut, bye; the next open is refused; then the author restores A");
    t.advance(SEC);
    const alice = await linkOf(w, "Alice", "data");
    const viaAlice = followToken(A.id, alice.token);
    const a = await live(w, "trashA", B.id, viaAlice, "follow A~link Alice");
    await t.rpc("A trash by the author", () => A.stub.trash(asMember(AUTHOR)));
    await t.ends(a);
    await refused(w, "trashA2", B.id, viaAlice, "follow A~link Alice");
    await t.rpc("A restore by the author", () => A.stub.restore(asMember(AUTHOR)));

    t.note("14. B is trashed: the follow hears revoked, B's owner socket deleted; the next open is refused by B");
    t.advance(MIN + SEC);
    const b = await live(w, "trashB", B.id, viaAlice, "follow A~link Alice");
    const bo = await live(w, "ownerB", B.id, await ownerTok(B, B.author), "owner author of B");
    await t.rpc("B trash by the author", () => B.stub.trash(asMember(AUTHOR)));
    await t.ends(b);
    await t.ends(bo);
    await refused(w, "trashB2", B.id, viaAlice, "follow A~link Alice");
    await finish(w, "follow-link");
  });

  it(`follow-owner: card B through card A with an owner token of A${on}`, async () => {
    const w = await world("follow-owner", owners, layout);
    const { t, A, B, editorA } = w;
    const via = async (): Promise<string> => followToken(A.id, await ownerTok(A, editorA));
    await mainFlow(w, { card: "B", token: via, tokenName: "follow A~owner editor", canWrite: true });

    t.note("9. 12 h pass: the next message closes 4001 recheck; the root token's exp passed too, so the next open hears expired");
    t.advance(SEC);
    const old = await via();
    const r = await live(w, "f", B.id, old, "follow A~owner editor");
    t.advance(12 * HOUR + SEC);
    await t.quiet(r);
    await refused(w, "f2", B.id, old, "follow A~owner editor, past the root's exp");

    t.note("10. B publishes with a new reach (view): every follow closes 4001, no reload");
    t.advance(SEC);
    const p = await live(w, "reach", B.id, await via(), "follow A~owner editor");
    await publish(w, "B", 3, "view");
    await t.ends(p);

    t.note("11. A is trashed: A's fan-out cut, bye; the next open is refused; then the author restores A");
    t.advance(SEC);
    const tok = await via();
    const a = await live(w, "trashA", B.id, tok, "follow A~owner editor");
    await t.rpc("A trash by the author", () => A.stub.trash(asMember(AUTHOR)));
    await t.ends(a);
    await refused(w, "trashA2", B.id, tok, "follow A~owner editor");
    await t.rpc("A restore by the author", () => A.stub.restore(asMember(AUTHOR)));

    t.note("12. B removes the editor: the follow it carried hears bye (B's own m: tag); the next open comes at B's reach");
    t.advance(MIN + SEC);
    const b = await live(w, "removeB", B.id, await via(), "follow A~owner editor");
    await t.rpc("B removeMember editor by the author", () => B.stub.removeMember(asMember(AUTHOR), EDITOR));
    await t.ends(b);
    const b2 = await live(w, "removeB2", B.id, await via(), "follow A~owner editor");

    t.note("13. A removes the editor: A's fan-out cut of that root, bye; the next open is refused by the Worker");
    t.advance(SEC);
    const tok2 = await via();
    hangUp(w, b2);
    const c = await live(w, "removeA", B.id, tok2, "follow A~owner editor");
    await t.rpc("A removeMember editor by the author", () => A.stub.removeMember(asMember(AUTHOR), EDITOR));
    await t.ends(c);
    await refused(w, "removeA2", B.id, tok2, "follow A~owner editor");
    await finish(w, "follow-owner");
  });
  }

  it("every transcript file belongs to a caller kind", () => {
    if (GOLDEN_WRITE) return;
    expect(Object.keys(files).sort()).toEqual(KINDS.map((k) => `./files/${k}.txt`).sort());
  });
});


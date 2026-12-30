// The cards and tokens that the people-route goldens share (route × token kind × failure). One world per test file:
//   A  "Shopping": links to B, C and D's id; links A.view, A.data, A.revoked, A.expired; members author and editor
//      (and a removed member), with data documents.
//   B  "Pasta": reach data, the target of every follow through A.
//   C  "Old": in the trash; A links to it, so a follow to C is refused by C.
//   D  "Private": no reach; A links to it, so a follow to D is refused by D.
//   E  "Island": A does not link to it, so a follow to E is refused by A.
//   F  "Gone": in the trash and links to B, so a follow from F is refused by F.
// Every token kind is minted per table (`kinds`), at the table's clock: view sessions live 10 minutes.

import { FOLLOW_SEP } from "@kartka/proto/address";
import { advance, type Scrub } from "./harness.ts";
import {
  addEditor,
  card,
  contentToken,
  link,
  ownerToken,
  removeMember,
  revoke,
  trash,
  viewToken,
  type Card,
  type Ids,
  type Link,
} from "./seed.ts";

export type World = {
  a: Card;
  b: Card;
  c: Card;
  d: Card;
  e: Card;
  f: Card;
  links: {
    view: Link;
    data: Link;
    revoked: Link;
    expired: Link;
    bView: Link;
    cView: Link;
    fView: Link;
    rate: Link;
    rateB: Link;
  };
  mids: { author: string; editor: string; removed: string };
  scrub: Scrub;
};

export async function makeWorld(ids: Ids, scrub: Scrub): Promise<World> {
  const b = await card(ids, scrub, "B", { title: "Pasta", reach: "data" });
  const c = await card(ids, scrub, "C", { title: "Old", reach: "data" });
  const d = await card(ids, scrub, "D", { title: "Private", reach: null });
  const e = await card(ids, scrub, "E", { title: "Island", reach: "data" });
  const a = await card(ids, scrub, "A", { title: "Shopping", links: [b.id, c.id, d.id] });
  const f = await card(ids, scrub, "F", { title: "Gone", links: [b.id] });
  const view = await link(a, scrub, "view", "view");
  const data = await link(a, scrub, "data", "data");
  const revoked = await link(a, scrub, "revoked", "data");
  const expired = await link(a, scrub, "expired", "data", { expiresAt: Date.now() + 60_000 });
  const rate = await link(a, scrub, "rate", "data");
  const rateB = await link(b, scrub, "rate", "data");
  const bView = await link(b, scrub, "view", "view");
  const cView = await link(c, scrub, "view", "data");
  const fView = await link(f, scrub, "view", "data");
  await revoke(a, revoked);
  const editor = await addEditor(a, scrub);
  const removed = await addEditor(a, scrub, "removed@example.com");
  await removeMember(a, "removed@example.com");
  await trash(c);
  await trash(f);
  // Past A.expired's end.
  advance(61_000);
  return {
    a,
    b,
    c,
    d,
    e,
    f,
    links: { view, data, revoked, expired, bView, cView, fView, rate, rateB },
    mids: { author: a.author.mid, editor: editor.mid, removed: removed.mid },
    scrub,
  };
}

export type Kind = {
  name: string;
  card: Card;
  token: string;
  /** A token that fails on the path routes before any slot or DO. */
  bad: boolean;
  /**
   * Bad in a path, but a real token on /ws and /api: a view session (4.7), and an owner token or an owner root
   * (item B2: an owner token never stands in an address, decision 118; /open mints it for the socket only).
   */
  socket?: true;
};

const follow = (from: Card, root: string): string => `${from.id}${FOLLOW_SEP}${root}`;

/**
 * Every token kind on the path routes, at the current clock. `bad`: it must take no slot and reach no DO (the order
 * rule: id, MAC, slot, DO).
 */
export async function kinds(w: World): Promise<Kind[]> {
  const { a, b, c, d, e, f, scrub } = w;
  const L = w.links;
  const owner = await ownerToken(a, scrub, w.mids.author, "owner");
  const editor = await ownerToken(a, scrub, w.mids.editor, "owner:editor");
  const removed = await ownerToken(a, scrub, w.mids.removed, "owner:removed");
  const old = await ownerToken(a, scrub, w.mids.author, "owner:old", 13 * 3600);
  const cOwner = await ownerToken(c, scrub, c.author.mid, "owner");
  const vl = await viewToken(a, scrub, { kind: "link", linkId: L.view.id }, "session:link");
  const vm = await viewToken(a, scrub, { kind: "member", mid: w.mids.author }, "session:member");
  const ct = await contentToken(a);
  const forged = `${L.view.id}.AAAAAAAAAAAAAAAAAAAAAA`;
  return [
    { name: "link (view)", card: a, token: L.view.token, bad: false },
    { name: "link (data)", card: a, token: L.data.token, bad: false },
    { name: "owner (author)", card: a, token: owner, bad: true, socket: true },
    { name: "owner (editor)", card: a, token: editor, bad: true, socket: true },
    { name: "follow-link A~A.view on B", card: b, token: follow(a, L.view.token), bad: false },
    { name: "follow-link A~A.data on B", card: b, token: follow(a, L.data.token), bad: false },
    { name: "follow-owner A~A.owner on B", card: b, token: follow(a, owner), bad: true, socket: true },
    { name: "view session (link) on A", card: a, token: vl, bad: true, socket: true },
    { name: "view session (member) on A", card: a, token: vm, bad: true, socket: true },
    { name: "content token of A", card: a, token: ct, bad: true },
    { name: "bad: forged MAC", card: a, token: forged, bad: true },
    { name: "bad: no token shape", card: a, token: "not-a-token.AAAAAAAAAAAAAAAA", bad: true },
    { name: "bad: B's link on A", card: a, token: L.bView.token, bad: true },
    { name: "bad: owner token past its exp", card: a, token: old, bad: true },
    { name: "bad: follow to its own card A~A.view on A", card: a, token: follow(a, L.view.token), bad: true },
    { name: "bad: follow with a forged root", card: b, token: follow(a, forged), bad: true },
    {
      name: "bad: follow nested C~A~A.view on B",
      card: b,
      token: `${c.id}${FOLLOW_SEP}${follow(a, L.view.token)}`,
      bad: true,
    },
    { name: "bad: follow with an expired owner root", card: b, token: follow(a, old), bad: true },
    { name: "refused: link revoked", card: a, token: L.revoked.token, bad: false },
    { name: "refused: link expired", card: a, token: L.expired.token, bad: false },
    { name: "refused: owner token of a removed member", card: a, token: removed, bad: true, socket: true },
    { name: "refused: link of a trashed card", card: c, token: L.cView.token, bad: false },
    { name: "refused: owner token of a trashed card", card: c, token: cOwner, bad: true, socket: true },
    { name: "refused: follow A~A.view to E (no edge)", card: e, token: follow(a, L.view.token), bad: false },
    { name: "refused: follow A~A.view to C (trashed)", card: c, token: follow(a, L.view.token), bad: false },
    { name: "refused: follow A~A.view to D (no reach)", card: d, token: follow(a, L.view.token), bad: false },
    { name: "refused: follow F~F.view to B (F trashed)", card: b, token: follow(f, L.fView.token), bad: false },
    { name: "refused: follow A~A.revoked on B", card: b, token: follow(a, L.revoked.token), bad: false },
  ];
}

/** The kind every other bad kind must answer as on a path route (decision 119; item B2 for owner tokens). */
export const FORGED = "bad: forged MAC";

/** The answer of a case: its status, headers and body lines, without its title, request, DO and slot lines. */
export function answerOf(lines: readonly string[]): string[] {
  return lines.filter((l) => l.startsWith("<"));
}

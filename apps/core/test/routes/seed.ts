// Cards, links, members and tokens for the route goldens, made on the real DOs and R2 (not through the recording
// env, so seeding never shows in a record). Ids and revisions are fixed per file; the DO's random ids (link ids,
// member ids) are named in the Scrub as soon as they exist.

import type { WriteOp } from "@kartka/proto/data";
import type { ArtifactId, LinkId, Revision } from "@kartka/proto/ids";
import { artifactStub, type ArtifactStub } from "../../src/contracts/stubs.ts";
import { type MemberRow, type Reach } from "../../src/contracts/artifact-rpc.ts";
import { ASSET_ENTRY, assetContentType, assetKey } from "../../src/contracts/r2-keys.ts";
import { mintContentToken, mintLinkToken, mintOwnerToken, mintViewToken } from "../../src/tokens/mac.ts";
import { advance, env, nowS, type Scrub } from "./harness.ts";

export const AUTHOR = "author@example.com";
export const EDITOR = "editor@example.com";
export const STRANGER = "stranger@example.com";

const member = (email: string) => ({ kind: "member", email }) as const;

/** Fixed ids for one test file: `<prefix><n>` padded to 12, and revisions `v<k>-<prefix><n>` padded to 8. */
export class Ids {
  private n = 0;
  private readonly prefix: string;

  constructor(prefix: string) {
    if (!/^[a-z]{2,4}$/.test(prefix)) throw new Error("prefix: 2 to 4 lowercase letters");
    this.prefix = prefix;
  }

  next(): { id: ArtifactId; rev: Revision } {
    this.n++;
    const id = `rt${this.prefix}${String(this.n).padStart(10 - this.prefix.length, "0")}` as ArtifactId;
    const rev = `v1-${this.prefix}${String(this.n).padStart(8 - this.prefix.length, "0")}` as Revision;
    return { id, rev };
  }
}

export type Card = { label: string; id: ArtifactId; rev: Revision; stub: ArtifactStub; author: MemberRow };

const PAGE_HTML = (title: string, reach: Reach | null): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${reach === null ? "" : `<meta name="kartka-reach" content="${reach}">`}</head>` +
  `<body><h1>${title}</h1><p>Boil water. Add salt.</p><ul><li>Milk</li><li>Bread</li></ul></body></html>`;

/** A published card at rev 1 (index.html in R2, the author's member row), with a few documents of data. */
export async function card(
  ids: Ids,
  scrub: Scrub,
  label: string,
  opts: {
    title?: string;
    links?: ArtifactId[];
    reach?: Reach | null;
    author?: string;
    html?: string;
    docs?: boolean;
  } = {},
): Promise<Card> {
  const { id, rev } = ids.next();
  scrub.add(id, `<${label}>`);
  scrub.add(rev, `<${label}.rev>`);
  const title = opts.title ?? label;
  const reach = opts.reach ?? null;
  const html = opts.html ?? PAGE_HTML(title, reach);
  await env.BUCKET.put(assetKey(id, rev, ASSET_ENTRY), html, {
    httpMetadata: { contentType: assetContentType(ASSET_ENTRY) },
  });
  const stub = artifactStub(env.ARTIFACT, id);
  const r = await stub.create({
    id,
    title,
    author: opts.author ?? AUTHOR,
    rev,
    manifest: [
      {
        path: ASSET_ENTRY,
        size: new TextEncoder().encode(html).byteLength,
        type: assetContentType(ASSET_ENTRY),
        sha256: "0".repeat(64),
      },
    ],
    ...(opts.links !== undefined ? { links: opts.links } : {}),
    ...(opts.reach !== undefined ? { reach: opts.reach } : {}),
  });
  if (!r.ok) throw new Error(`card ${label}: ${r.error}`);
  scrub.add(r.member.mid, `<${label}.mid:author>`);
  if (opts.docs !== false) {
    const ops: WriteOp[] = [
      { op: "set", path: "items/bread", data: { name: "Bread", qty: 1, done: false } },
      { op: "set", path: "items/milk", data: { name: "Milk", qty: 2, done: true } },
      { op: "set", path: "notes/n1", data: { text: "Buy before 6 pm" } },
    ];
    const w = await stub.dataWrite(member(opts.author ?? AUTHOR), ops);
    if (!("ok" in w) || w.ok !== true) throw new Error(`docs ${label}: ${JSON.stringify(w)}`);
  }
  advance(1000);
  return { label, id, rev, stub, author: r.member };
}

export type Link = { label: string; id: LinkId; token: string };

/** A link of `c`, named `<C.name>` (token) and `<C.name#id>` (link id). The clock moves 1 s after it. */
export async function link(
  c: Card,
  scrub: Scrub,
  name: string,
  level: "view" | "data",
  opts: { expiresAt?: number | null; person?: string } = {},
): Promise<Link> {
  const r = await c.stub.createLink(member(AUTHOR), {
    person: opts.person ?? `Person ${name}`,
    level,
    expiresAt: opts.expiresAt ?? null,
  });
  if (!r.ok) throw new Error(`link ${c.label}.${name}: ${r.error}`);
  const token = await mintLinkToken(env.K_LINK, c.id, r.link.id);
  scrub.add(token, `<${c.label}.${name}>`);
  scrub.add(r.link.id, `<${c.label}.${name}#id>`);
  advance(1000);
  return { label: `${c.label}.${name}`, id: r.link.id, token };
}

export async function revoke(c: Card, l: Link): Promise<void> {
  const r = await c.stub.revokeLink(member(AUTHOR), l.id);
  if (!r.ok) throw new Error(`revoke: ${r.error}`);
}

export async function trash(c: Card): Promise<void> {
  const r = await c.stub.trash(member(AUTHOR));
  if (!r.ok) throw new Error(`trash: ${r.error}`);
}

/** An editor of `c` (a member with the owner level), named `<C.mid:editor>`. */
export async function addEditor(c: Card, scrub: Scrub, email = EDITOR): Promise<MemberRow> {
  const r = await c.stub.addMember(member(AUTHOR), email);
  if (!r.ok) throw new Error(`addMember: ${r.error}`);
  scrub.add(r.member.mid, `<${c.label}.mid:${email.split("@")[0]}>`);
  return r.member;
}

export async function removeMember(c: Card, email: string): Promise<void> {
  const r = await c.stub.removeMember(member(AUTHOR), email);
  if (!r.ok) throw new Error(`removeMember: ${r.error}`);
}

/** An owner token of `mid` on `c`, minted at the frozen clock (12 hours), or `ageS` seconds earlier. */
export async function ownerToken(c: Card, scrub: Scrub, mid: string, name: string, ageS = 0): Promise<string> {
  const { token } = await mintOwnerToken(env.K_LINK, c.id, mid as MemberRow["mid"], nowS() - ageS);
  return scrub.add(token, `<${c.label}.${name}>`);
}

/** A view session (the chat viewer, 4.7) of a link or a member of `c`. */
export async function viewToken(
  c: Card,
  scrub: Scrub,
  subject: { kind: "link"; linkId: LinkId } | { kind: "member"; mid: string },
  name: string,
  ageS = 0,
): Promise<string> {
  const s = subject.kind === "link" ? subject : { kind: "member" as const, mid: subject.mid as MemberRow["mid"] };
  const { token } = await mintViewToken(env.K_VIEW, c.id, s, nowS() - ageS);
  return scrub.add(token, `<${c.label}.${name}>`);
}

/** A content token of `c`'s rev 1 at the frozen clock. Deterministic, so it is not named. */
export async function contentToken(c: { id: ArtifactId; rev: Revision }, ageS = 0): Promise<string> {
  return (await mintContentToken(env.K_CONTENT, c.id, c.rev, nowS() - ageS)).token;
}

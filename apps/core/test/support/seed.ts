// Shared test support (CODEMAP 8): a card seeder. It writes a published card the way a first publish leaves it
// (publish/write.ts writeVersion, then ArtifactDO.create): each file in R2 under `a/<id>/<rev>/<path>` with its served
// type, its sha256 and the `cleaned` mark, a sorted manifest, then the DO's meta, the author's row, the edges and
// the reach opt-in. No MCP, no media cleaner, no extract: fast, for route and socket tests. A test that needs the
// publish pipeline itself publishes through support/mcp.ts.
//
// Tokens for the seeded card come from the test keys (vitest.config.ts) with the released mint functions. Beside it, the
// card fixtures that publishing tests share: a page, a real PNG, and a card's live rev.

import {
  newArtifactId,
  newRevision,
  type ArtifactId,
  type LinkId,
  type MemberId,
  type Revision,
} from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { artifactStub, type ArtifactStub } from "../../src/contracts/stubs.ts";
import { type ArtifactMeta, type LinkRow, type MemberRow, type Reach } from "../../src/contracts/artifact-rpc.ts";
import { ASSET_ENTRY, assetContentType, assetKey, type Manifest } from "../../src/contracts/r2-keys.ts";
import { type LinkLevel } from "@kartka/proto/share";
import { CLEANED_META } from "../../src/publish/write.ts";
import { mintLinkToken, mintOwnerToken, mintViewToken, type Minted, type ViewSubject } from "../../src/tokens/mac.ts";
import { FOLLOW_SEP } from "@kartka/proto/address";
import type { SeededIds } from "./ids.ts";

export const SEED_AUTHOR = "author@example.com";

/** 1x1 grey+alpha PNG, 68 bytes, valid CRCs (as in scripts/smoke/smoke.ts): a real image any cleaner accepts. */
export const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
export const PNG = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));

/** A small page to publish: a title, a heading and one script. */
export const PAGE = `<!doctype html><html><head><title>t</title></head><body><h1>Hello</h1><script src="app.js"></script></body></html>`;

/** A card's live rev, read from its DO: publish and edit answers do not carry it (7.1). */
export async function revOf(id: string): Promise<string> {
  return runInDurableObject(
    env.ARTIFACT.get(env.ARTIFACT.idFromName(id)),
    (_i, st) => st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'rev'").one().v,
  );
}

type SeedOptions = {
  /** Default: from `ids`, else random. */
  id?: ArtifactId;
  /** Version 1. Default: from `ids`, else random. */
  rev?: Revision;
  /** A seeded generator for the id and the rev. */
  ids?: SeededIds;
  title?: string;
  /** Lowercase email. Default SEED_AUTHOR. */
  author?: string;
  /** Path -> body. Default: one index.html with the title. A missing index.html is added. */
  files?: Record<string, string | Uint8Array>;
  /** The version's edges, in link order. */
  links?: ArtifactId[];
  /** The index.html reach opt-in (4.11 item 2). */
  reach?: Reach | null;
  /** Editors added by the author after the create, in order. */
  editors?: string[];
};

export type SeededCard = {
  id: ArtifactId;
  rev: Revision;
  title: string;
  stub: ArtifactStub;
  meta: ArtifactMeta;
  author: MemberRow;
  editors: MemberRow[];
  manifest: Manifest;
};

function seedPage(title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>`;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const asMember = (email: string) => ({ kind: "member", email }) as const;

export async function seedCard(opts: SeedOptions = {}): Promise<SeededCard> {
  const id = opts.id ?? opts.ids?.artifact() ?? newArtifactId();
  const rev = opts.rev ?? opts.ids?.revision(1) ?? newRevision(1);
  const title = opts.title ?? "Card";
  const author = opts.author ?? SEED_AUTHOR;
  const files: Record<string, string | Uint8Array> = { ...opts.files };
  files[ASSET_ENTRY] ??= seedPage(title);

  const manifest: Manifest = [];
  for (const path of Object.keys(files).sort()) {
    const body = files[path]!;
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const type = assetContentType(path);
    const sha256 = await sha256Hex(bytes);
    await env.BUCKET.put(assetKey(id, rev, path), bytes, {
      httpMetadata: { contentType: type },
      customMetadata: { sha256, [CLEANED_META]: "1" },
    });
    manifest.push({ path, size: bytes.byteLength, type, sha256 });
  }

  const stub = artifactStub(env.ARTIFACT, id);
  const created = await stub.create({
    id,
    title,
    author,
    rev,
    manifest,
    ...(opts.links !== undefined ? { links: opts.links } : {}),
    ...(opts.reach !== undefined ? { reach: opts.reach } : {}),
  });
  if (!created.ok) throw new Error(`seedCard ${id}: ${created.error}`);

  const editors: MemberRow[] = [];
  for (const email of opts.editors ?? []) {
    const r = await stub.addMember(asMember(author), email);
    if (!r.ok) throw new Error(`seedCard ${id} editor ${email}: ${r.error}`);
    editors.push(r.member);
  }
  return { id, rev, title, stub, meta: created.meta, author: created.member, editors, manifest };
}

export type SeededLink = { linkId: LinkId; token: string; row: LinkRow };

/** A person's link of `card`, made by its author (or `by`), and its token. */
export async function seedLink(
  card: SeededCard,
  opts: { person?: string; level?: LinkLevel; expiresAt?: number | null; by?: string } = {},
): Promise<SeededLink> {
  const r = await card.stub.createLink(asMember(opts.by ?? card.author.email), {
    person: opts.person ?? "Alice",
    level: opts.level ?? "data",
    expiresAt: opts.expiresAt ?? null,
  });
  if (!r.ok) throw new Error(`seedLink ${card.id}: ${r.error}`);
  return { linkId: r.link.id, token: await mintLinkToken(env.K_LINK, card.id, r.link.id), row: r.link };
}

/** An owner token of a member of `card` (default its author). `now` in unix seconds. */
export function ownerTokenFor(
  card: SeededCard,
  opts: { mid?: MemberId; now?: number; ttl?: number } = {},
): Promise<Minted> {
  return mintOwnerToken(env.K_LINK, card.id, opts.mid ?? card.author.mid, opts.now, opts.ttl);
}

/** A chat view session of `card`: the author's (`vm`) unless a subject is given. */
export function viewTokenFor(
  card: SeededCard,
  opts: { subject?: ViewSubject; now?: number; ttl?: number } = {},
): Promise<Minted> {
  return mintViewToken(
    env.K_VIEW,
    card.id,
    opts.subject ?? { kind: "member", mid: card.author.mid },
    opts.now,
    opts.ttl,
  );
}

/** The follow token `<A>~<root>`: card `from`'s root token (a link or owner token of `from`), presented at another card. */
export function followToken(from: ArtifactId, root: string): string {
  return `${from}${FOLLOW_SEP}${root}`;
}

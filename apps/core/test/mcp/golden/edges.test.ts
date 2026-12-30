/// <reference types="vite/client" />
// MCP goldens (CODEMAP 8), part 3: the edges of every tool, in one scripted session over the
// real ArtifactDO, SpaceDO and R2, like answers.test.ts but with its own seed, clock, people and files (files/edges/),
// so the answer files of part 2 never move. Pinned here, byte for byte, with the UTF-8 size of each answer and its
// cap (24 KiB, an error 10,000 B):
// - the refusals of each tool, one exchange per error site that a call can reach (the note of P0.x lists the rest);
// - every cursor followed to its last page: kartka_list, link_list, files_list, data_query (a full read, a page of
//   two, a feed), link_log events (several in one second), and the pieces of kartka_read and data_get (next_offset);
//   the refusal of a cursor of each wrong form;
// - the size caps: a list past 24 KiB pages, a conflict whose document is too long for an error is cut to
//   {v, size, truncated};
// - `internal` (a failing opens query, a failing link inside kartka_publish), `exists` (an id drawn twice),
//   `rate_limited` (the Space's upload ceiling, the artifact's day ceiling);
// - owner-refs.txt: refs that are owner-token URLs and follow URLs (plan item B2 changes exactly this file);
// - sdk-schema.txt: the refusals of a malformed call, which were the SDK's plain text with no cap; since plan item B8,
//   `{error: "invalid", field, reason}` of the first issue, under the error cap (an unknown key is still dropped);
// - protocols.txt: tools/call answers for 2025-11-25 and 2026-07-28 (part 2 pins 2025-06-18 only);
// - r2.txt: every R2 put and delete of the session.
// golden.ts says how to compare and how to rewrite.

import { FILE_MAX_BYTES, UPLOAD_BYTES_PER_DAY_MAX } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { artifactStub, spaceStub, type ArtifactStub } from "../../../src/contracts/stubs.ts";
import { type MemberCaller } from "../../../src/contracts/artifact-rpc.ts";
import { stagedKey } from "../../../src/contracts/r2-keys.ts";
import { uploadKeyOf, type UploadId } from "../../../src/lib/upload-token.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { shellUrl } from "@kartka/site/address";
import { imageListExtras } from "../../../src/images/extract.ts";
import { cleanMedia } from "../../../src/media/index.ts";
import { handleAccessGate } from "../../../src/edge/access-gate.ts";
import { encodeCursor } from "../../../src/mcp/page.ts";
import { readCacheKey } from "../../../src/publish/read-cache.ts";
import { utf8Bytes } from "../../../src/mcp/result.ts";
import { MCP_ERROR_MAX_BYTES, MCP_RESULT_MAX_BYTES } from "../../../src/contracts/quotas.ts";
import { mintOwnerToken } from "../../../src/tokens/mac.ts";
import { FOLLOW_SEP } from "@kartka/proto/address";
import { MCP_URL } from "../../support/mcp.ts";
import { PNG, PNG_B64 } from "../../support/seed.ts";
import { whenSpaceSynced } from "../../support/sync.ts";
import { ACCESS_ENV, signAccess } from "../../support/access.ts";
import { FakeOpens, realDeps } from "../../support/deps.ts";
import { guardConsole } from "../../support/console-guard.ts";
import { recordR2 } from "../../support/r2-record.ts";
import { expectBites, flipByte, flipHeader } from "../../support/teeth.ts";
import { MODERN, WRITE, exchange, golden, mcpRequest, noStrays, seedRandom, stored, toolText, type Sent } from "./golden.ts";

guardConsole();

/** 2036-01-02T03:04:05.006Z: far after the release (no armed alarm comes due during a run), and not part 2's clock. */
const T0 = Date.UTC(2036, 0, 2, 3, 4, 5, 6);
const SEED = 0x6564_6765; // "edge"
/** The Space hex id that upload URLs carry, fixed (as in part 2). */
const SPACE_ID = "5b".repeat(32);
const ME = "edges@example.com";
const EDITOR = "edges-editor@example.com";
/** Access admits them, but they are a member of nothing here. */
const OTHER = "edges-other@example.com";

const GROUPS = [
  "publish",
  "edit",
  "upload",
  "read",
  "lists",
  "links",
  "link_log",
  "member",
  "data",
  "trash",
  "owner-refs",
  "sdk-schema",
  "protocols",
] as const;
type Group = (typeof GROUPS)[number];

let now = T0;
/** One exchange as it came; `render` makes its golden text. */
type Raw = { group: Group; title: string; sent: Sent; status: number; headers: Headers; body: string; text: string; isError: boolean; sdk: boolean };
const raws: Raw[] = [];
let restoreRandom = (): void => {};
let failure: unknown = null;

/** The opens log in memory (support/deps.ts FakeOpens); `failing` makes every query throw, as a broken binding would. */
class Opens extends FakeOpens {
  failing = false;
  override async list(...a: Parameters<FakeOpens["list"]>) {
    if (this.failing) throw new Error("test: the opens query failed");
    return super.list(...a);
  }
  override async summary(...a: Parameters<FakeOpens["summary"]>) {
    if (this.failing) throw new Error("test: the opens query failed");
    return super.summary(...a);
  }
}
const opens = new Opens();
const r2 = recordR2(env.BUCKET);
const r2Log: string[] = [];
/** Persons whose link makes createLink throw (kartka_publish's `internal` entry). */
const BOOM = "Boom";

/** The real stub, with createLink throwing for BOOM. Every other call goes through unchanged. */
function artifact(id: ArtifactId): ArtifactStub {
  const stub = artifactStub(env.ARTIFACT, id);
  return new Proxy(stub, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (typeof k !== "string" || typeof v !== "function" || k === "then") return v;
      return (...args: unknown[]) => {
        if (k === "createLink" && (args[1] as { person?: string } | undefined)?.person === BOOM) return Promise.reject(new Error("test: createLink failed"));
        return Reflect.apply(v as (...a: unknown[]) => unknown, t, args);
      };
    },
  });
}

const deps = realDeps({
  artifact,
  bucket: r2.bucket,
  now: () => now,
  clean: cleanMedia,
  versionExtras: imageListExtras,
  opens,
  spaceId: () => SPACE_ID,
});
const known = new Set<ArtifactId>();
const jwts: Record<string, string> = {};

async function settle(): Promise<void> {
  while (deps.deferred.length > 0) await Promise.allSettled(deps.deferred.splice(0));
  for (const id of known) await whenSpaceSynced(id);
}

/** The Space DO's real hex id (in staged keys) depends on the namespace: named in the R2 record. */
function scrubSpaces(text: string): string {
  let out = text;
  for (const e of [ME, EDITOR, OTHER]) out = out.replaceAll(env.SPACE.idFromName(e).toString(), `<space:${e}>`);
  return out;
}

type Answer = { text: string; isError: boolean; json: Record<string, unknown>; body: string };
type CallOpts = { who?: string; version?: string };

/** Request bodies over this are shown as their size and sha256 (with their start), response bodies and texts too. */
const SHOW_REQUEST_MAX = 4096;
const SHOW_ANSWER_MAX = 8192;

/**
 * A long string as its UTF-8 size and sha256 (which still pin every byte), with its start and its end so that a
 * diff shows where the change is (a page's cursor or next_offset is at its end).
 */
async function shown(s: string, max: number, head = 1500, tail = 600): Promise<string> {
  if (utf8Bytes(s) <= max) return s;
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const hex = [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `<${utf8Bytes(s)} bytes, sha256 ${hex}>\nstarts: ${JSON.stringify(s.slice(0, head))}\nends: ${JSON.stringify(s.slice(-tail))}\n`;
}

/** The exchange, then the decoded text with its UTF-8 size and its cap. */
async function render(r: Raw): Promise<string> {
  const cap = r.isError ? MCP_ERROR_MAX_BYTES : MCP_RESULT_MAX_BYTES;
  const sent: Sent = { headers: r.sent.headers, body: await shown(r.sent.body, SHOW_REQUEST_MAX, 300, 200) };
  const ex = exchange(r.title, sent, r, await shown(r.body, SHOW_ANSWER_MAX, 300, 200));
  return `${ex.endsWith("\n") ? ex : `${ex}\n`}--- the text, decoded: ${utf8Bytes(r.text)} bytes (cap ${cap})\n${await shown(r.text, SHOW_ANSWER_MAX)}\n`;
}

async function groupText(group: Group, change?: (r: Raw) => Raw): Promise<string> {
  const mine = raws.filter((r) => r.group === group);
  return (await Promise.all(mine.map((r) => render(change === undefined ? r : change(r))))).join("\n");
}

/** One tools/call, one second after the last; it goes into `group`'s file. */
async function call(group: Group, title: string, tool: string, args: Record<string, unknown>, opts: CallOpts = {}): Promise<Answer> {
  now += 1000;
  const version = opts.version ?? "2025-06-18";
  const { request, sent } = mcpRequest(MCP_URL, jwts[opts.who ?? ME] ?? "", version, "tools/call", { name: tool, arguments: args }, tool);
  const res = await handleAccessGate(request, ACCESS_ENV, deps);
  const body = await res.text();
  await settle();
  const writes = (await r2.take()).sort();
  if (writes.length > 0) r2Log.push(`=== ${group}: ${title}\n${scrubSpaces(writes.join("\n"))}\n`);
  const { text, isError } = toolText(body);
  raws.push({ group, title, sent, status: res.status, headers: res.headers, body, text, isError, sdk: isError && !text.startsWith("{") });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text.split("\n")[0] ?? "") as Record<string, unknown>;
  } catch {
    // An SDK error text is not JSON.
  }
  return { text, isError, json, body };
}

function must(a: Answer, what: string): Record<string, unknown> {
  if (a.isError) throw new Error(`${what} failed: ${a.text.slice(0, 500)}`);
  return a.json;
}

/** Calls again with the cursor (or next_offset) of each answer until the last page; returns the pages. */
async function pages(group: Group, title: string, tool: string, args: Record<string, unknown>, by: "cursor" | "next_offset" = "cursor", who?: string): Promise<Answer[]> {
  const out: Answer[] = [];
  let extra: Record<string, unknown> = {};
  for (let i = 1; i <= 20; i++) {
    const a = await call(group, `${title}, page ${i}`, tool, { ...args, ...extra }, who === undefined ? {} : { who });
    out.push(a);
    if (a.isError) throw new Error(`${title}: ${a.text}`);
    const next = a.json[by];
    if (next === undefined) return out;
    extra = by === "cursor" ? { cursor: next } : { offset: next };
  }
  throw new Error(`${title}: more than 20 pages`);
}

const me = (): MemberCaller => ({ kind: "member", email: ME });
const pad = (n: number, w = 3) => String(n).padStart(w, "0");
const html = (title: string, body = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const sha = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");

async function session(): Promise<void> {
  // ---------------------------------------------------------------------------------------------------
  // Cards. A: most calls (two links; a third makes createLink throw). B: a long index.html. M: 100 files. U: uploads.
  const pa = must(
    await call("publish", "A, with links, one of which fails inside (internal entry)", "kartka_publish", {
      title: "Edges",
      files: [
        { path: "index.html", text: html("Edges", '<img src="img/dot.png" alt=""><script src="app.js"></script>') },
        { path: "app.js", text: "kartka.go();\n" },
        { path: "img/dot.png", base64: PNG_B64 },
      ],
      links: [
        { person: "Ann", level: "view" },
        { person: "Dee", level: "data", expires_in: 86_400 },
        { person: BOOM, level: "view" },
      ],
    }),
    "publish A",
  );
  const A = pa["id"] as ArtifactId;
  known.add(A);
  await settle();
  const links = pa["links"] as { person: string; link_id?: LinkId; url?: string }[];
  const ann = links.find((l) => l.person === "Ann") as { link_id: LinkId; url: string };
  const dee = links.find((l) => l.person === "Dee") as { link_id: LinkId; url: string };
  const lorem = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ";
  const long = html("Long", `<p>${lorem.repeat(1100)}</p><p>Кінець — the end 🐈</p>`);
  const B = must(await call("publish", "B, an index.html of about 60 KB", "kartka_publish", { title: "Long", files: [{ path: "index.html", text: long }] }), "publish B")["id"] as ArtifactId;
  known.add(B);
  const many = Array.from({ length: 99 }, (_, i) => ({ path: `notes/chapter-${pad(i)}-${"x".repeat(48)}.txt`, text: `chapter ${i}\n` }));
  const M = must(
    await call("publish", "M, 100 files (the most)", "kartka_publish", { title: "Many", files: [{ path: "index.html", text: html("Many") }, ...many] }),
    "publish M",
  )["id"] as ArtifactId;
  known.add(M);
  const U = must(await call("publish", "U, for the uploads", "kartka_publish", { title: "Uploads", files: [{ path: "index.html", text: html("Uploads") }] }), "publish U")["id"] as ArtifactId;
  known.add(U);
  must(await call("member", "add the editor to A", "member", { ref: A, email: EDITOR }), "editor");

  // ---------------------------------------------------------------------------------------------------
  // kartka_publish refusals (prepareFiles, the pipeline, the links), in check order.
  const pub = (title: string, args: Record<string, unknown>, who?: string) => call("publish", title, "kartka_publish", args, who === undefined ? {} : { who });
  const one = [{ path: "index.html", text: html("x") }];
  await pub("invalid: base_version (it only creates)", { base_version: 1, title: "x", files: one });
  await pub("invalid: a link's person is empty", { title: "x", files: one, links: [{ person: " ", level: "view" }] });
  await pub("invalid: a link's level", { title: "x", files: one, links: [{ person: "Pat", level: "owner" }] });
  await pub("invalid: a link's expires_in", { title: "x", files: one, links: [{ person: "Pat", level: "view", expires_in: 0 }] });
  await pub("invalid: 21 links (the most is 20)", { title: "x", files: one, links: Array.from({ length: 21 }, (_, i) => ({ person: `P${i}`, level: "view" })) });
  await pub("links: [] is no links", { title: "No links", files: one, links: [] });
  await pub("invalid: no title", { files: one });
  await pub("invalid: an empty title", { title: "   ", files: one });
  await pub("invalid: a title of 201 characters", { title: "t".repeat(201), files: one });
  await pub("invalid: no index.html", { title: "x", files: [{ path: "app.js", text: "1" }] });
  await pub("too_large: 101 files", { title: "x", files: Array.from({ length: 101 }, (_, i) => ({ path: i === 0 ? "index.html" : `f${i}.txt`, text: "1" })) });
  await pub("invalid: a path with ..", { title: "x", files: [...one, { path: "a/../b.txt", text: "1" }] });
  await pub("invalid: a path that starts with _", { title: "x", files: [...one, { path: "_x.txt", text: "1" }] });
  await pub("invalid: a duplicate path", { title: "x", files: [...one, ...one] });
  await pub("invalid: text and base64 both", { title: "x", files: [{ path: "index.html", text: "a", base64: "YQ==" }] });
  await pub("invalid: none of text, base64, upload, keep", { title: "x", files: [{ path: "index.html" }] });
  await pub("invalid: an upload id of the wrong shape", { title: "x", files: [...one, { path: "a.png", upload: "nope" }] });
  await pub("invalid: keep on a create", { title: "x", files: [...one, { path: "a.txt", keep: true }] });
  await pub("invalid: base64 that is not base64", { title: "x", files: [...one, { path: "a.png", base64: "@@@@" }] });
  await pub("invalid: base64 of length 4n+1", { title: "x", files: [...one, { path: "a.png", base64: "AAAAA" }] });
  await pub("too_large: a text file over 2 MB (before encoding)", { title: "x", files: [{ path: "index.html", text: "a".repeat(2 * 1024 * 1024 + 1) }] });
  await pub("too_large: a text file over 2 MB (its UTF-8)", { title: "x", files: [{ path: "index.html", text: "ж".repeat(1024 * 1024 + 1) }] });
  await pub("too_large: over 10 MB of text and base64 in one call", { title: "x", files: Array.from({ length: 6 }, (_, i) => ({ path: i === 0 ? "index.html" : `f${i}.txt`, text: "b".repeat(2 * 1024 * 1024 - 10) })) });
  await pub("unsupported_media: base64 bytes that claim to be a JPEG", { title: "x", files: [...one, { path: "a.jpg", base64: btoa("not a jpeg at all") }] });
  const noise = btoa(String.fromCharCode(...Array.from({ length: 3000 }, (_, i) => (i * 7) & 255)));
  await pub("unsupported_media: a data:image the cleaner cannot check", { title: "x", files: [{ path: "index.html", text: html("x", `<img src="data:image/jpeg;base64,${noise}">`) }] });
  await pub("invalid: text that holds kartka_read's elision marker", { title: "x", files: [{ path: "index.html", text: html("x", '<img src="data:image/png;base64,…[3 KB elided]">') }] });
  await pub("secret_detected: an AWS key id and a PEM key", {
    title: "x",
    files: [
      { path: "index.html", text: html("x", "<p>AKIAABCDEFGHIJKLMNOP</p>") },
      { path: "key.txt", text: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n" },
    ],
  });
  await pub("invalid: {{ in the data-k-notes block", { title: "x", files: [{ path: "index.html", text: html("x", '<script type="text/markdown" data-k-notes>Row {{name}}</script>') }] });
  // An id drawn twice: the same seed before two identical publishes draws the same id (and rev) again.
  restoreRandom();
  restoreRandom = seedRandom(0x5858);
  const x1 = must(await pub("X, a card whose id is drawn again next", { title: "Twice", files: [{ path: "index.html", text: html("Twice") }] }), "publish X");
  known.add(x1["id"] as ArtifactId);
  restoreRandom();
  restoreRandom = seedRandom(0x5858);
  await pub("exists: the same id drawn again (its R2 files are deleted after the refused create)", { title: "Twice", files: [{ path: "index.html", text: html("Twice") }] });
  restoreRandom();
  restoreRandom = seedRandom(SEED + 1);

  // ---------------------------------------------------------------------------------------------------
  // kartka_edit refusals.
  const ed = (title: string, args: Record<string, unknown>, who?: string) => call("edit", title, "kartka_edit", { ref: A, base_version: 1, ...args }, who === undefined ? {} : { who });
  await ed("invalid: links (kartka_edit makes none)", { links: [{ person: "Pat", level: "view" }], edits: [{ old: "Edges", new: "E" }] });
  await ed("links: [] is no links (then: give edits, files or delete)", { links: [] });
  await ed("invalid: replace with edits", { replace: true, edits: [{ old: "a", new: "b" }], files: one });
  await ed("invalid: replace with path", { replace: true, path: "app.js", files: one });
  await ed("invalid: replace with delete", { replace: true, delete: ["app.js"], files: one });
  await ed("invalid: replace without files", { replace: true });
  await ed("invalid: title without replace", { title: "New", edits: [{ old: "Edges", new: "E" }] });
  await ed("invalid: nothing to do", {});
  await ed("invalid: path without edits", { path: "app.js", files: [{ path: "b.txt", text: "1" }] });
  await ed("invalid: one path twice (files and delete)", { files: [{ path: "app.js", text: "2" }], delete: ["app.js"] });
  await ed("invalid: keep without replace", { files: [{ path: "app.js", keep: true }] });
  await ed("invalid: delete index.html", { delete: ["index.html"] });
  await ed("invalid: an edit whose new text holds the elision marker", { edits: [{ old: "Edges", new: "[3 KB elided]" }] });
  await ed("not_found: delete a file that does not exist", { delete: ["nope.txt"] });
  await ed("not_found: edits to a file that does not exist", { path: "nope.html", edits: [{ old: "a", new: "b" }] });
  await ed("invalid: edits to a binary file", { path: "img/dot.png", edits: [{ old: "a", new: "b" }] });
  await ed("invalid: an empty old", { edits: [{ old: "", new: "b" }] });
  await ed("edit_not_found: old does not occur", { edits: [{ old: "no such text", new: "b" }] });
  await ed("edit_ambiguous: old occurs twice", { edits: [{ old: "Edges", new: "E" }] });
  await ed("invalid: base_version 0", { base_version: 0, edits: [{ old: "<h1>Edges", new: "<h1>E" }] });
  await ed("conflict: a stale base_version", { base_version: 7, edits: [{ old: "<h1>Edges", new: "<h1>E" }] });
  await ed("not_found: a stranger edits", { edits: [{ old: "<h1>Edges", new: "<h1>E" }] }, OTHER);
  await ed("not_found: replace keeps a file base_version does not have", { replace: true, files: [...one, { path: "gone.txt", keep: true }] });
  must(await ed("the editor edits (owner level)", { edits: [{ old: "<h1>Edges", new: "<h1>Edges!" }] }, EDITOR), "editor edit");
  must(await ed("replace, keeping two files", { base_version: 2, replace: true, files: [{ path: "index.html", text: html("Edges", '<img src="img/dot.png" alt="">') }, { path: "img/dot.png", keep: true }, { path: "app.js", keep: true }] }), "replace keep");

  // ---------------------------------------------------------------------------------------------------
  // kartka_upload: each refusal, then the uploads of U through kartka_edit, then the ceilings.
  const up = (title: string, args: Record<string, unknown>, who?: string) => call("upload", title, "kartka_upload", args, who === undefined ? {} : { who });
  const pngSha = await sha(PNG);
  const decl = (path: string, extra: Record<string, unknown> = {}) => ({ path, size: PNG.byteLength, sha256: pngSha, ...extra });
  await up("invalid: no files", { files: [] });
  await up("invalid: 21 files", { files: Array.from({ length: 21 }, (_, i) => decl(`p${i}.png`)) });
  await up("invalid: a bad path", { files: [decl("a//b.png")] });
  await up("invalid: a duplicate path", { files: [decl("a.png"), decl("a.png")] });
  await up("invalid: a type the extension does not give", { files: [decl("a.png", { type: "image/jpeg" })] });
  await up("a type with parameters and another case is the same type", { files: [decl("a.png", { type: "IMAGE/PNG; q=1" })] });
  await up("invalid: a sha256 that is not 64 lowercase hex", { files: [decl("a.png", { sha256: "AB".repeat(32) })] });
  await up("invalid: size 0", { files: [decl("a.png", { size: 0 })] });
  await up("too_large: a text file over 2 MB", { files: [decl("a.txt", { size: 2 * 1024 * 1024 + 1 })] });
  await up("not_found: bound to a card of someone else", { ref: A, files: [decl("a.png")] }, OTHER);
  const t = must(
    await up("five files bound to U", {
      ref: U,
      files: [decl("img/p.png"), decl("img/q.png"), decl("img/r.png"), decl("img/s.png"), { path: "docs/n.txt", size: 5, sha256: await sha(new TextEncoder().encode("note\n")) }],
    }),
    "declare",
  )["files"] as { path: string; upload: UploadId; curl: string }[];
  const realSpace = env.SPACE.idFromName(ME).toString();
  const ticket = async (path: string) => {
    const f = t.find((x) => x.path === path);
    const secret = /\/up\/[0-9a-f]{64}\.([A-Za-z0-9_-]{43})'/.exec(f?.curl ?? "")?.[1];
    const k = secret === undefined ? null : await uploadKeyOf(secret);
    if (f === undefined || k === null) throw new Error(`no ticket for ${path}`);
    return { id: f.upload, tokenHash: k.tokenHash };
  };
  const store = async (path: string, withObject = true) => {
    const k = await ticket(path);
    if (withObject) await env.BUCKET.put(stagedKey(realSpace, k.id), PNG, { httpMetadata: { contentType: "image/png" } });
    const r = await spaceStub(env.SPACE, ME).uploadStored(k.id, k.tokenHash, { size: PNG.byteLength, sha256: pngSha, cleaned: true }, now);
    if (r === null) throw new Error(`uploadStored ${path}`);
    return k.id;
  };
  const p = await store("img/p.png");
  const q = (await ticket("img/q.png")).id;
  const edU = (title: string, files: Record<string, unknown>[], base = 1) => call("upload", title, "kartka_edit", { ref: U, base_version: base, files });
  await edU("kartka_edit: an upload not sent yet (the claim's refusal)", [{ path: "img/q.png", upload: q }]);
  await edU("kartka_edit: an upload under another path", [{ path: "img/other.png", upload: p }]);
  await edU("kartka_edit: an upload id no one declared", [{ path: "img/p.png", upload: "AAAAAAAAAAAAAAAAAAAAAA" }]);
  must(await edU("kartka_edit: the stored upload (copied, then used)", [{ path: "img/p.png", upload: p }]), "upload p");
  await edU("kartka_edit: the same upload again (used)", [{ path: "img/p.png", upload: p }], 2);
  const s = await store("img/s.png", false);
  await edU("kartka_edit: a stored upload whose bytes are gone", [{ path: "img/s.png", upload: s }], 2);
  // The artifact's day ceiling: people's files of today count; 24 bytes are left, the upload has 68.
  const Ustub = artifactStub(env.ARTIFACT, U);
  const recorded = async (id: string, size: number) => {
    const res = await Ustub.recordFile(me(), { id: id as FileId, name: `${id}.mp4`, type: "video/mp4", size });
    if (!res.ok) throw new Error(`recordFile ${id}: ${res.error}`);
  };
  for (let i = 0; i < 40; i++) await recorded(`edgesbig${pad(i, 8)}`, FILE_MAX_BYTES);
  // Upload p counted PNG.byteLength; leave 30 bytes.
  await recorded("edgesbig00000040", UPLOAD_BYTES_PER_DAY_MAX - 40 * FILE_MAX_BYTES - PNG.byteLength - 30);
  const r = await store("img/r.png");
  await edU("rate_limited: the artifact's day ceiling", [{ path: "img/r.png", upload: r }], 2);
  must(await up("one file, bound to no card", { files: [decl("free.png")] }), "free");
  const huge = (i: number) => Array.from({ length: 20 }, (_, k) => decl(`v${i}-${k}.mp4`, { size: 26_214_400, sha256: "ef".repeat(32) }));
  for (let i = 0; i < 4; i++) must(await up(`500 MB more in 24 hours (${i + 1} of 4)`, { files: huge(i) }, OTHER), "huge");
  await up("rate_limited: the Space's ceiling (2 GB in 24 hours)", { files: huge(4) }, OTHER);

  // ---------------------------------------------------------------------------------------------------
  // kartka_read: the pieces of a long file, files_more, and each refusal.
  const rd = (title: string, args: Record<string, unknown>, who?: string) => call("read", title, "kartka_read", args, who === undefined ? {} : { who });
  await pages("read", "B's index.html in pieces (next_offset)", "kartka_read", { ref: B, path: "index.html" }, "next_offset");
  await rd("B: offset and limit", { ref: B, path: "index.html", offset: 100, limit: 50 });
  await rd("B: find with many matches (cut to the cap)", { ref: B, find: "Lorem", around: 40 });
  await rd("B: find with no match", { ref: B, find: "no such words" });
  await rd("M: the outline (the file list is cut: files_more)", { ref: M });
  await rd("M: a file of M (no file list)", { ref: M, path: "notes/chapter-001-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.txt" });
  await rd("A: an older known_version (the files and their sha)", { ref: A, path: "index.html", known_version: 1 });
  await rd("A: raw: true", { ref: A, path: "index.html", raw: true });
  await rd("A: a binary file (the file list, no bytes)", { ref: A, path: "img/dot.png" });
  await rd("invalid: find is empty", { ref: A, find: "" });
  await rd("invalid: find with offset", { ref: A, find: "Edges", offset: 1 });
  await rd("invalid: around over 2000", { ref: A, find: "Edges", around: 2001 });
  await rd("invalid: around below 0", { ref: A, find: "Edges", around: -1 });
  await rd("not_found: a path that is not in the card", { ref: A, path: "nope.html" });
  await rd("invalid: find in a binary file", { ref: A, path: "img/dot.png", find: "PNG" });
  await rd("invalid: offset past the end", { ref: A, path: "app.js", offset: 1000 });
  await rd("invalid: offset below 0", { ref: A, path: "app.js", offset: -1 });
  await rd("invalid: limit 0", { ref: A, path: "app.js", limit: 0 });
  await rd("not_found: a stranger reads by id", { ref: A }, OTHER);
  await rd("a stranger reads through Ann's view link (level view)", { ref: ann.url }, OTHER);
  await rd("invalid: a link whose MAC does not verify", { ref: shellUrl(A, `${ann.link_id}.AAAAAAAAAAAAAAAAAAAAAA`) });

  // ---------------------------------------------------------------------------------------------------
  // The lists past 24 KiB, followed to the end: kartka_list (Space rows), link_list (100 links), files_list.
  const space = spaceStub(env.SPACE, ME);
  for (let i = 0; i < 110; i++) {
    await space.upsert({ id: `edgesl${pad(i, 6)}` as ArtifactId, title: `Listed card ${pad(i)} ${"t".repeat(180)}`, role: i % 3 === 0 ? "editor" : "author", updatedAt: T0 - (i + 1) * 60_000, trashedAt: null });
  }
  const kl = await pages("lists", "kartka_list", "kartka_list", {});
  const Astub = artifactStub(env.ARTIFACT, A);
  for (let i = 0; i < 98; i++) {
    const res = await Astub.createLink(me(), { person: `Person ${pad(i)} ${"p".repeat(50)}`, level: i % 2 === 0 ? "view" : "data", expiresAt: i % 5 === 0 ? now + 86_400_000 : null });
    if (!res.ok) throw new Error(`createLink ${i}: ${res.error}`);
  }
  await call("links", "too_large: the 101st working link", "link_create", { ref: A, person: "One too many", level: "view" });
  // Revoked links stay in link_list: 10 revoked and 10 more make 110 entries, past 24 KiB.
  const listed = await Astub.listLinks(me());
  if (!listed.ok) throw new Error("listLinks");
  for (const l of listed.links.slice(2, 12)) await Astub.revokeLink(me(), l.id);
  for (let i = 98; i < 108; i++) {
    const res = await Astub.createLink(me(), { person: `Person ${pad(i)} ${"p".repeat(50)}`, level: "view", expiresAt: null });
    if (!res.ok) throw new Error(`createLink ${i}: ${res.error}`);
  }
  const ll = await pages("lists", "link_list of 100 links", "link_list", { ref: A });
  for (let i = 0; i < 130; i++) {
    const caller = i % 4 === 0 ? ({ kind: "link", linkId: dee.link_id } as const) : me();
    const res = await Astub.recordFile(caller, { id: `edgesfile${pad(i, 7)}` as FileId, name: `${pad(i)} ${"n".repeat(180)}.pdf`, type: "application/pdf", size: 1000 + i });
    if (!res.ok) throw new Error(`recordFile ${i}: ${res.error}`);
  }
  const fl = await pages("lists", "files_list of 130 files", "files_list", { ref: A });
  const cursorOf = (a: Answer[] | undefined) => String(a?.[0]?.json["cursor"]);
  await call("lists", "invalid: kartka_list with link_list's cursor", "kartka_list", { cursor: cursorOf(ll) });
  await call("lists", "invalid: files_list with kartka_list's cursor", "files_list", { ref: A, cursor: cursorOf(kl) });
  await call("lists", "invalid: link_list with files_list's cursor", "link_list", { ref: A, cursor: cursorOf(fl) });
  await call("lists", "invalid: a cursor of the right kind with a bad key", "kartka_list", { cursor: encodeCursor({ k: "a", t: -1, i: "x" }) });
  await call("lists", "invalid: a cursor that is not base64url", "files_list", { ref: A, cursor: "!!!" });
  await call("lists", "kartka_list, the query matches no card", "kartka_list", { query: "no such title" });

  // ---------------------------------------------------------------------------------------------------
  // link_create, link_revoke and kartka_publish's links.
  const lc = (title: string, args: Record<string, unknown>) => call("links", title, "link_create", { ref: B, person: "Pat", level: "view", ...args });
  await lc("invalid: person of 65 characters", { person: "p".repeat(65) });
  await lc("invalid: person with a control character", { person: "Pat\u0007" });
  await lc("invalid: person with a lone surrogate", { person: "Pat\ud800" });
  await lc("invalid: expires_in 0", { expires_in: 0 });
  await lc("invalid: expires_in over the most", { expires_in: 10 ** 9 });
  await lc("not_found: a card that does not exist", { ref: "zzzzzzzzzzzy" });
  await call("links", "not_found: revoke a link id no link has", "link_revoke", { ref: B, link_id: "AbCdEfGh" });
  await call("links", "not_found: a stranger revokes Ann's link", "link_revoke", { ref: A, link_id: ann.link_id }, { who: OTHER });
  await call("links", "not_found: a stranger lists A's links", "link_list", { ref: A }, { who: OTHER });

  // ---------------------------------------------------------------------------------------------------
  // link_log: events in pages (several in one second), the summary, each refusal, and a failing query.
  const sec = (s: number, ms = 0) => T0 + s * 1000 + ms;
  const ev = (at: number, person: string, extra: Partial<{ via: string; subject: "link" | "member"; id: string; country: string | null; from: ArtifactId }> = {}) =>
    opens.events.push({ at, via: (extra.via ?? "ws") as never, subject: extra.subject ?? "link", id: extra.id ?? ann.link_id, person, country: extra.country === undefined ? "SK" : extra.country, ...(extra.from !== undefined ? { from: extra.from } : {}) });
  for (const [i, who] of ["Ann", "Ann", "Bob", "Cid", "Dee"].entries()) ev(sec(10, i * 100), who, who === "Dee" ? { id: dee.link_id, via: "data.json" } : {});
  ev(sec(9), "Ann", { country: null });
  ev(sec(8), "edges", { subject: "member", id: "edgesmid", via: "chat" });
  ev(sec(7), "Eve", { id: ann.link_id, from: B });
  ev(sec(3), "Ann");
  const lg = (title: string, args: Record<string, unknown>, who?: string) => call("link_log", title, "link_log", { ref: A, ...args }, who === undefined ? {} : { who });
  await pages("link_log", "events, three a page", "link_log", { ref: A, events: true, limit: 3 });
  await lg("events of Dee's link only", { events: true, link_id: dee.link_id });
  await lg("the summary", {});
  await lg("the summary since an ISO time", { since: new Date(sec(8)).toISOString() });
  await lg("invalid: since that is no time", { since: "yesterday" });
  await lg("invalid: a link_id of the wrong shape", { link_id: "x" });
  await lg("invalid: limit without events", { limit: 5 });
  await lg("invalid: cursor without events", { cursor: encodeCursor({ k: "o", b: sec(10), o: 1 }) });
  await lg("invalid: limit 0", { events: true, limit: 0 });
  await lg("invalid: limit over 1000", { events: true, limit: 1001 });
  await lg("invalid: a cursor whose b is not a whole second", { events: true, cursor: encodeCursor({ k: "o", b: sec(10, 500), o: 0 }) });
  await lg("invalid: a cursor of another kind", { events: true, cursor: encodeCursor({ k: "a", t: 1, i: "x" }) });
  await lg("not_found: a stranger", { events: true }, OTHER);
  await lg("the editor reads the log (owner level)", { events: true, limit: 2 }, EDITOR);
  opens.failing = true;
  await lg("internal: the opens query fails", { events: true });
  await lg("internal: the summary query fails", {});
  opens.failing = false;

  // ---------------------------------------------------------------------------------------------------
  // member: add, remove, leave, each refusal, the cap.
  const mb = (title: string, args: Record<string, unknown>, who?: string) => call("member", title, "member", { ref: A, ...args }, who === undefined ? {} : { who });
  await mb("invalid: an email that is no email", { email: "not an email" });
  await mb("forbidden: the editor adds someone (author only)", { email: "third@example.com" }, EDITOR);
  await mb("forbidden: the editor removes the author", { email: ME, remove: true }, EDITOR);
  await mb("forbidden: the author removes the author", { email: ME, remove: true });
  await mb("remove someone who is not a member", { email: "nobody@example.com", remove: true });
  await mb("the editor leaves", { email: EDITOR, remove: true }, EDITOR);
  await mb("add the editor again", { email: EDITOR });
  await mb("the author removes the editor", { email: EDITOR, remove: true });
  await mb("not_found: a stranger adds", { email: "x@example.com" }, OTHER);
  for (let i = 0; i < 19; i++) await Astub.addMember(me(), `member${pad(i)}@example.com`);
  await mb("too_large: the 21st member", { email: "one-too-many@example.com" });
  await mb("not_found: a card that does not exist", { ref: "zzzzzzzzzzzy", email: EDITOR });

  // ---------------------------------------------------------------------------------------------------
  // Data: data_query pages (a full read past 24 KiB, a page of two, a feed), data_get pieces, data_write refusals,
  // the conflict cut to fit an error.
  const big = Array.from({ length: 40 }, (_, i) => ({ op: "set", path: `big/d${pad(i, 2)}`, data: { n: i, text: `${pad(i)} ${"x".repeat(900)}` } }));
  const w0 = await Astub.dataWrite(me(), big as never);
  if (!w0.ok) throw new Error("seed big");
  const few = Array.from({ length: 5 }, (_, i) => ({ op: "set", path: `few/f${i}`, data: { n: i, tag: i % 2 === 0 ? "even" : "odd" } }));
  const wf = await Astub.dataWrite(me(), few as never);
  if (!wf.ok) throw new Error("seed few");
  const hugeDoc = { text: `${"y".repeat(70_000)} Кінець 🐈`, list: [1, 2, 3] };
  const wh = await Astub.dataWrite(me(), [{ op: "set", path: "huge/one", data: hugeDoc }] as never);
  if (!wh.ok) throw new Error("seed huge");
  const long12k = await Astub.dataWrite(me(), [{ op: "set", path: "wide/doc", data: { text: "z".repeat(12_000) } }] as never);
  if (!long12k.ok) throw new Error("seed wide");
  const dq = (title: string, args: Record<string, unknown>, who?: string) => call("data", title, "data_query", { ref: A, ...args }, who === undefined ? {} : { who });
  await pages("data", "data_query big: a full read past 24 KiB", "data_query", { ref: A, collection: "big" });
  const fewPages = await pages("data", "data_query few: a page of two", "data_query", { ref: A, collection: "few", limit: 2, orderBy: { field: "n", dir: "desc" } });
  const feed = await pages("data", "data_query few: the feed since a seq, two a page", "data_query", { ref: A, collection: "few", since: w0.seq, limit: 2 });
  await dq("few, where tag == even", { collection: "few", where: [{ field: "tag", op: "==", value: "even" }] });
  const fewCursor = cursorOf(fewPages);
  const feedCursor = cursorOf(feed);
  const decode = (c: string) => JSON.parse(atob(c.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (c.length % 4)) % 4))) as { k: "q" } & Record<string, unknown>;
  await dq("invalid: the cursor of another query", { collection: "big", cursor: fewCursor });
  await dq("invalid: a cursor of another tool", { collection: "few", cursor: cursorOf(kl) });
  await dq("invalid: a cursor whose read cursor is broken", { collection: "few", limit: 2, orderBy: { field: "n", dir: "desc" }, cursor: encodeCursor({ ...decode(fewCursor), c: { by: "nope" } }) });
  await dq("invalid: a feed cursor that carries a first seq", { collection: "few", since: w0.seq, limit: 2, cursor: encodeCursor({ ...decode(feedCursor), s: 1 }) });
  await dq("invalid: a full read's cursor without its first seq", { collection: "few", limit: 2, orderBy: { field: "n", dir: "desc" }, cursor: encodeCursor((({ s: _s, ...rest }) => rest)(decode(fewCursor))) });
  await dq("invalid: where without collection", { where: [{ field: "n", op: "==", value: 1 }] });
  await dq("invalid: cursor without collection", { cursor: fewCursor });
  await dq("invalid: a query the guards refuse (limit 0)", { collection: "few", limit: 0 });
  await dq("invalid: since that is no seq", { collection: "few", since: -1 });
  await dq("invalid: since with orderBy", { collection: "few", since: 1, orderBy: { field: "n", dir: "asc" } });
  await dq("not_found: a stranger by id", { collection: "few" }, OTHER);
  await dq("collections (only ref), with the big ones", {});
  await pages("data", "data_get huge/one in pieces (next_offset)", "data_get", { ref: A, path: "huge/one" }, "next_offset");
  const dg = (title: string, args: Record<string, unknown>, who?: string) => call("data", title, "data_get", { ref: A, path: "huge/one", ...args }, who === undefined ? {} : { who });
  await dg("data_get with offset and limit", { offset: 5, limit: 20 });
  await dg("data_get of a small document with a limit (in pieces too)", { path: "few/f1", limit: 4 });
  await dg("invalid: offset past the end", { offset: 10 ** 7 });
  await dg("invalid: limit 0", { limit: 0 });
  await dg("invalid: a collection path", { path: "few" });
  await dg("not_found: a stranger", {}, OTHER);
  const dw = (title: string, args: Record<string, unknown>, who?: string) => call("data", title, "data_write", { ref: A, ...args }, who === undefined ? {} : { who });
  await dw("conflict: the current document is too long for an error (cut)", { ops: [{ op: "update", path: "wide/doc", data: { a: 1 }, ifVersion: 7 }] });
  await dw("conflict: a document that exists, ifVersion 0", { ops: [{ op: "set", path: "few/f0", data: { a: 1 }, ifVersion: 0 }] });
  await dw("invalid: set without data", { ops: [{ op: "set", path: "few/f9" }] });
  await dw("invalid: ops [] (none)", { ops: [] });
  await dw("too_large: 51 ops", { ops: Array.from({ length: 51 }, (_, i) => ({ op: "set", path: `many/m${i}`, data: {} })) });
  await dw("too_large: a document over 256 KiB", { ops: [{ op: "set", path: "fat/one", data: { t: "f".repeat(262_144) } }] });
  await dw("invalid: a writeId of the wrong form", { ops: [{ op: "set", path: "few/f9", data: {} }], writeId: "short.1" });
  await dw("invalid: a writeId without its number", { ops: [{ op: "set", path: "few/f9", data: {} }], writeId: "edgesclient" });
  await dw("a member writes through Ann's view link (the retry as the member)", { ref: ann.url, ops: [{ op: "set", path: "via/view", data: { by: "me" } }], writeId: "edgesview.1" });
  await dw("forbidden: a stranger writes through Ann's view link", { ref: ann.url, ops: [{ op: "set", path: "via/other", data: {} }] }, OTHER);
  await dw("a stranger writes through Dee's data link", { ref: dee.url, ops: [{ op: "set", path: "via/dee", data: { by: "dee" } }], writeId: "edgesdee0.1" }, OTHER);
  await dw("the same writeId through Dee's link again (replayed)", { ref: dee.url, ops: [{ op: "set", path: "via/dee", data: { by: "dee" } }], writeId: "edgesdee0.1" }, OTHER);
  await dw("the same writeId as the member (another caller: not a replay)", { ops: [{ op: "set", path: "via/dee2", data: {} }], writeId: "edgesdee0.1" });
  await dw("not_found: a stranger writes by id", { ops: [{ op: "set", path: "via/x", data: {} }] }, OTHER);
  must(await call("links", "revoke Ann's link", "link_revoke", { ref: A, link_id: ann.link_id }), "revoke Ann");
  await dw("not_found: a stranger through the revoked link (decision 119)", { ref: ann.url, ops: [{ op: "set", path: "via/x", data: {} }] }, OTHER);
  await call("data", "revoked: the member through the revoked link", "data_get", { ref: ann.url, path: "few/f0" });
  await call("data", "not_found: a stranger reads through the revoked link", "data_get", { ref: ann.url, path: "few/f0" }, { who: OTHER });

  // ---------------------------------------------------------------------------------------------------
  // Refs: owner-token URLs and follow URLs (B2 changes these rows), and the other URL forms.
  const mid = (await Astub.getMemberByEmail(ME))?.mid as MemberId;
  const nowSec = () => Math.floor(now / 1000);
  const owner = (await mintOwnerToken(env.K_LINK, A, mid, nowSec())).token;
  const ownerUrl = shellUrl(A, owner);
  const expired = shellUrl(A, (await mintOwnerToken(env.K_LINK, A, mid, nowSec() - 13 * 3600)).token);
  const forged = shellUrl(A, `o${mid}.${nowSec() + 3600}.AAAAAAAAAAAAAAAAAAAAAA`);
  const follow = shellUrl(B, `${A}${FOLLOW_SEP}${dee.url.split("/")[4]}`);
  const rf = (title: string, tool: string, args: Record<string, unknown>, who?: string) => call("owner-refs", title, tool, args, who === undefined ? {} : { who });
  await rf("kartka_read by the member's owner-token URL", "kartka_read", { ref: ownerUrl });
  await rf("kartka_read by that URL, asked by a stranger", "kartka_read", { ref: ownerUrl }, OTHER);
  await rf("data_get by the owner-token URL", "data_get", { ref: ownerUrl, path: "few/f0" });
  await rf("data_write by the owner-token URL, a stranger", "data_write", { ref: ownerUrl, ops: [{ op: "set", path: "via/owner", data: {} }], writeId: "edgesownr.1" }, OTHER);
  await rf("kartka_show by the owner-token URL", "kartka_show", { ref: ownerUrl });
  await rf("viewer_open by the owner-token URL, a stranger", "viewer_open", { ref: ownerUrl }, OTHER);
  await rf("link_list (an owner tool) by the owner-token URL", "link_list", { ref: ownerUrl, cursor: cursorOf(ll) });
  await rf("kartka_read by an owner-token URL past its exp", "kartka_read", { ref: expired });
  await rf("kartka_read by a forged owner-token URL", "kartka_read", { ref: forged });
  await rf("data.json of the owner-token URL as ref", "data_get", { ref: `${ownerUrl}data.json`, path: "few/f0" });
  await rf("kartka_read by a follow URL (refused)", "kartka_read", { ref: follow });
  await rf("data_query by a follow URL (refused)", "data_query", { ref: follow });
  await rf("link_list (an owner tool) by a follow URL: the path's card", "link_list", { ref: follow });
  await rf("kartka_read by open_url", "kartka_read", { ref: `https://kartka.example.com/open/${B}` });
  await rf("kartka_read by Dee's index.md URL", "kartka_read", { ref: `${dee.url}index.md` });
  await rf("invalid: http, not https", "kartka_read", { ref: dee.url.replace("https:", "http:") });
  await rf("invalid: another host", "kartka_read", { ref: dee.url.replace("kartka.example.com", "example.org") });
  await rf("invalid: a port", "kartka_read", { ref: dee.url.replace("kartka.example.com", "kartka.example.com:8443") });
  // Decision 128: a place may follow a link's token (`/<id>/<token>/<place>`), and the ref is that link.
  await rf("a link with a place after its token is the link", "kartka_read", { ref: `${dee.url}x/y` });
  await rf("invalid: a content token as the path token", "kartka_read", { ref: shellUrl(A, `${nowSec() + 60}.AAAAAAAAAAAAAAAAAAAAAA`) });

  // ---------------------------------------------------------------------------------------------------
  // A malformed call (item B8): run() parses the arguments with the row's schema and answers the first issue.
  const sdk = (title: string, tool: string, args: Record<string, unknown>) => call("sdk-schema", title, tool, args);
  await sdk("ref of the wrong type", "kartka_read", { ref: 5 });
  await sdk("an enum value that is not one (level)", "link_create", { ref: A, person: "Pat", level: "admin" });
  await sdk("a string over its bound (kartka_list query of 201)", "kartka_list", { query: "q".repeat(201) });
  await sdk("an integer that is a fraction (base_version)", "kartka_edit", { ref: A, base_version: 1.5, edits: [] });
  await sdk("two fields wrong at once", "data_query", { ref: 1, limit: "ten" });
  await sdk("an unknown key is dropped, not refused", "kartka_show", { ref: B, colour: "red" });
  await sdk("data_write with 3000 ops of an unknown op (a long text, summarised)", "data_write", { ref: A, ops: Array.from({ length: 3000 }, (_, i) => ({ op: "bogus", path: `a/${i}` })) });

  // ---------------------------------------------------------------------------------------------------
  // The other protocol versions of tools/call.
  for (const version of ["2025-11-25", MODERN]) {
    await call("protocols", `kartka_show by id (${version})`, "kartka_show", { ref: B }, { version });
    await call("protocols", `not_found (${version})`, "kartka_read", { ref: "zzzzzzzzzzzy" }, { version });
    await call("protocols", `the SDK's schema refusal (${version})`, "kartka_read", {}, { version });
  }

  // ---------------------------------------------------------------------------------------------------
  // The trash, last: the clock goes 31 days on for the restore after the purge is due.
  const tr = (title: string, args: Record<string, unknown>, who?: string) => call("trash", title, "kartka_trash", args, who === undefined ? {} : { who });
  await tr("not_found: an id that does not exist", { ref: "zzzzzzzzzzzy" });
  await tr("restore a card not in the trash (no change)", { ref: M, restore: true });
  await artifactStub(env.ARTIFACT, M).addMember(me(), EDITOR);
  await tr("forbidden: the editor trashes", { ref: M }, EDITOR);
  must(await tr("trash M", { ref: M }), "trash M");
  await tr("trash M again (no change)", { ref: M });
  await rd("kartka_read of a trashed card: trashed_at in the head", { ref: M });
  await call("data", "trashed: data_get of a trashed card", "data_get", { ref: M, path: "a/b" });
  await up("trashed: bound to a card in the trash", { ref: M, files: [decl("a.png")] });
  await ed("trashed: kartka_edit of a card in the trash", { ref: M, edits: [{ old: "Many", new: "M" }] });
  await tr("forbidden: the editor restores", { ref: M, restore: true }, EDITOR);
  now += 31 * 24 * 3600 * 1000;
  await tr("trashed: restore once the purge is due", { ref: M, restore: true });

  // ---------------------------------------------------------------------------------------------------
  // Storage that changed under a card (R2 written directly here, not through the session's bucket): a photo from
  // before the cleaner that the cleaner cannot read, a file whose object is gone; then a version past 10 MB of text.
  const Z = must(
    await pub("Z, for the storage edges", { title: "Storage", files: [{ path: "index.html", text: html("Storage", '<img src="img/old.png" alt="">') }, { path: "notes.txt", text: "notes\n" }, { path: "img/old.png", base64: PNG_B64 }] }),
    "publish Z",
  )["id"] as ArtifactId;
  known.add(Z);
  const zKeys = (await env.BUCKET.list({ prefix: `a/${Z}/` })).objects.map((o) => o.key);
  const zKey = (path: string) => zKeys.find((k) => k.endsWith(`/${path}`)) ?? "";
  // The same size and sha256 as the manifest says, but no `cleaned` mark, and bytes no cleaner can read.
  await env.BUCKET.put(zKey("img/old.png"), "x".repeat(PNG.byteLength), { httpMetadata: { contentType: "image/png" }, customMetadata: { sha256: pngSha } });
  await ed("unsupported_media: a kept photo from before the cleaner, which the cleaner cannot read", { ref: Z, edits: [{ old: "<h1>Storage", new: "<h1>Storage!" }] });
  await env.BUCKET.delete(zKey("notes.txt"));
  // kartka_read answers from its cache (filled by the publish) until the entry is gone.
  const zRev = zKey("notes.txt").split("/")[2] as Revision;
  await caches.default.delete(readCacheKey(Z, zRev, "notes.txt"));
  await rd("not_found: a file whose R2 object is gone", { ref: Z, path: "notes.txt" });
  await ed("not_found: edits to a file whose R2 object is gone", { ref: Z, path: "notes.txt", edits: [{ old: "notes", new: "n" }] });
  await ed("not_found: replace keeps a file whose R2 object is gone", { ref: Z, replace: true, files: [{ path: "index.html", text: html("Storage") }, { path: "notes.txt", keep: true }] });
  const two = "a".repeat(2 * 1024 * 1024);
  const V = must(
    await pub("V, four text files of 2 MB (8 MB of text)", { title: "Text", files: [{ path: "index.html", text: html("Text") }, ...[1, 2, 3, 4].map((i) => ({ path: `t${i}.txt`, text: two }))] }),
    "publish V",
  )["id"] as ArtifactId;
  known.add(V);
  await ed("too_large: one more file of 2 MB makes the version's text over 10 MB", { ref: V, files: [{ path: "t5.txt", text: two }] });
}

beforeAll(async () => {
  for (const email of [ME, EDITOR, OTHER]) jwts[email] = await signAccess(email);
  ArtifactDO.clock = () => now;
  restoreRandom = seedRandom(SEED);
  try {
    await session();
  } catch (e) {
    failure = e;
  } finally {
    restoreRandom();
    ArtifactDO.clock = () => Date.now();
  }
}, 120_000);

afterAll(() => {
  ArtifactDO.clock = () => Date.now();
});

describe("MCP goldens: the edges of every tool", () => {
  it("the session ran to the end", () => {
    expect(failure).toBeNull();
    expect([...new Set(raws.map((r) => r.group))].sort()).toEqual([...GROUPS].sort());
  });

  for (const group of GROUPS) {
    it(group, async () => {
      await golden(`edges/${group}.txt`, await groupText(group));
    });
  }

  it("every R2 put and delete of the session", async () => {
    await golden("edges/r2.txt", r2Log.join("\n"));
  });

  it("every answer is within its cap, a malformed call's too (B8), and every error is JSON", () => {
    const over = raws.filter((r) => utf8Bytes(r.text) > (r.isError ? MCP_ERROR_MAX_BYTES : MCP_RESULT_MAX_BYTES)).map((r) => r.title);
    expect(over).toEqual([]);
    // Before B8 the SDK answered a malformed call in plain text, 208,951 B for 3000 bad ops.
    expect(raws.filter((r) => r.sdk).map((r) => r.title)).toEqual([]);
  });

  it.skipIf(WRITE)("the goldens bite: one byte in the middle of a long page, or of a long request, fails its compare", async () => {
    // Long texts are shown as size, sha256, start and end: a change between start and end must still show.
    const page = raws.find((r) => r.group === "lists" && utf8Bytes(r.text) > SHOW_ANSWER_MAX);
    const long = raws.find((r) => r.group === "sdk-schema" && utf8Bytes(r.sent.body) > SHOW_REQUEST_MAX);
    if (page === undefined || long === undefined) throw new Error("no long page or request");
    const mid = (s: string) => Math.floor(s.length / 2);
    const at = (target: Raw, change: (r: Raw) => Raw) => (r: Raw) => (r === target ? change(r) : r);
    expectBites("edges/lists.txt", await stored("edges/lists.txt"), await groupText("lists"), {
      "the decoded text": await groupText("lists", at(page, (r) => ({ ...r, text: flipByte(r.text, mid(r.text)) }))),
      "the response body": await groupText("lists", at(page, (r) => ({ ...r, body: flipByte(r.body, mid(r.body)) }))),
      "a header": await groupText("lists", at(page, (r) => ({ ...r, headers: flipHeader(r.headers, "content-type") }))),
    });
    expectBites("edges/sdk-schema.txt", await stored("edges/sdk-schema.txt"), await groupText("sdk-schema"), {
      "the request body": await groupText("sdk-schema", at(long, (r) => ({ ...r, sent: { ...r.sent, body: flipByte(r.sent.body, mid(r.sent.body)) } }))),
      "the error text": await groupText("sdk-schema", at(long, (r) => ({ ...r, text: flipByte(r.text, mid(r.text)) }))),
    });
  });

  it("no golden file is left that no test makes", () => {
    noStrays("edges", import.meta.glob("./files/**/*"));
  });
});


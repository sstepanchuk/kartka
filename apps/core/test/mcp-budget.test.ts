// Token budget of the MCP surface (owner decision Q52, ARCHITECTURE 7): what tools/list, the default guide and
// the largest answer of every reading tool cost the model, and that paging still reaches every byte.
import { beforeAll, describe, expect, it } from "vitest";
import type { Query } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId } from "@kartka/proto/ids";
import { CURSOR_MAX } from "../src/mcp/page.ts";
import { MCP_ERROR_MAX_BYTES, MCP_RESULT_MAX_BYTES } from "../src/mcp/result.ts";
import { ASSET_PATH_MAX, MEMBERS_MAX, UPLOAD_DECLARE_MAX, type MemberCaller, type OpenEvent } from "../src/contracts.ts";
import { Client, accessJwt, installAccessKeys, realDeps, textOf, type Keys, type ToolResult } from "./mcp-helpers.ts";

/**
 * The fixed cost the owner asked for: about 3k tokens of tool list and 2k of guide, once per chat. M4 raised the
 * tool list cap from 11,000 B (10,739 B measured) to the next 100 B over its new 11,729 B: two tools (kartka_show,
 * viewer_open) and the viewer `_meta` on three (ARCHITECTURE 11 keeps it under 12 KB). The kartka rename (Q73)
 * made the list 54 B longer (11,783 B measured), so the cap rose by those 54 B and keeps its 71 B of headroom.
 * Agent uploads (Q78) added kartka_upload and the upload, keep, files and delete fields: 12,737 B measured, 954 B
 * more, so the cap rose by those 954 B, keeps its 71 B of headroom, and stays under the 13,000 B ceiling. The
 * review fix that lets kartka_edit name `keep` (so its "drop keep" answer can fire) added 26 B: 12,763 B measured,
 * so the cap rose by those 26 B and keeps its 71 B of headroom.
 */
const TOOLS_LIST_MAX = 12_834;
const GUIDE_DEFAULT_MAX = 8 * 1024;

const OWNER = "budget@example.com";
const me: MemberCaller = { kind: "member", email: OWNER };
const enc = new TextEncoder();

let c: Client;
const deps = realDeps();
const measured: string[] = [];

function textBytes(r: ToolResult): number {
  return enc.encode(textOf(r)).byteLength;
}

function wireBytes(r: unknown): number {
  return enc.encode(JSON.stringify(r)).byteLength;
}

function note(name: string, r: ToolResult): number {
  const n = textBytes(r);
  measured.push(`${name}: text ${n} B, wire ${wireBytes(r)} B`);
  return n;
}

/** A single-line page of about `bytes` UTF-8 bytes (minified HTML has no line breaks to page by). */
function bigHtml(bytes: number): string {
  const tail = "</body></html>";
  const parts = ["<!doctype html><html><head><title>big</title></head><body>"];
  let n = parts[0]?.length ?? 0;
  for (let i = 0; n < bytes - tail.length - 80; i++) {
    // Cyrillic and an emoji on purpose: multi-byte UTF-8 for the byte paging, and an emoji to split.
    const row = `<div class="row" data-i="${i}">Рядок ${i} 🙂</div>`;
    parts.push(row);
    n += enc.encode(row).byteLength;
  }
  parts.push(tail);
  return parts.join("");
}

function bytesOf(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A call that must succeed, with its text under the result cap. */
async function capped(name: string, args: Record<string, unknown>): Promise<string> {
  const r = await c.call(name, args);
  expect(r.isError, `${name}: ${textOf(r).slice(0, 200)}`).toBeFalsy();
  expect(textBytes(r), name).toBeLessThanOrEqual(MCP_RESULT_MAX_BYTES);
  return textOf(r);
}

/** Every page of a cursor-paged tool; each page under the cap, `seq` only on the last. */
async function walk(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const pages: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  do {
    const page = JSON.parse(await capped(name, { ...args, ...(cursor !== undefined ? { cursor } : {}) })) as Record<string, unknown>;
    pages.push(page);
    cursor = page["cursor"] as string | undefined;
    if (cursor !== undefined) expect(cursor.length).toBeLessThanOrEqual(CURSOR_MAX);
    if (name === "data_query") expect(page["seq"] === undefined, "seq only on the last page").toBe(cursor !== undefined);
  } while (cursor !== undefined);
  return pages;
}

/** Every piece of a next_offset-paged tool, joined. */
async function pieces(name: string, args: Record<string, unknown>): Promise<{ text: string; heads: Record<string, unknown>[] }> {
  const heads: Record<string, unknown>[] = [];
  let text = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const t = await capped(name, { ...args, offset });
    const nl = t.indexOf("\n");
    const head = JSON.parse(t.slice(0, nl)) as Record<string, unknown>;
    heads.push(head);
    text += t.slice(nl + 1);
    offset = head["next_offset"] as number | undefined;
  }
  return { text, heads };
}

type Doc = { path: string; truncated?: true; v: number; data?: unknown };

const docsOf = (pages: Record<string, unknown>[]): Doc[] => pages.flatMap((p) => p["docs"] as Doc[]);

let id: ArtifactId;
const HTML = bigHtml(2 * 1024 * 1024 - 64);
const BIN = bytesOf(1_400_000, 7);
// A two-byte letter, a quote and a backslash on purpose: the costliest characters in JSON.
const HUGE = { text: "ж\"\\".repeat(40_000), n: 1 };
const DEEP = Array.from({ length: 7 }, (_, i) => `${"c".repeat(127)}${i}`).join("/");
/** The longest email the DO takes (254 characters). */
const longEmail = (i: number): string => `${"m".repeat(240)}${String(i).padStart(2, "0")}@example.com`;
let feedSince = 0;

/** Values of every JSON type for the order tests, with ties, and long strings sharing a 150-char prefix. */
const MIX: (unknown | undefined)[] = [
  null, true, false, true, 0, -1.5, 2, 2, 1e9, "", "a", "a", "b", "é", "😀", [], [1], [1, 2], ["a"], {}, { a: 1 }, { b: 0 },
  undefined, undefined, null, 2.5, "z".repeat(150) + "a".repeat(50), "z".repeat(150) + "b".repeat(50), "z".repeat(150) + "a".repeat(60),
  "z".repeat(150), "zz", false, 7, "7",
];

beforeAll(async () => {
  const keys: Keys = await installAccessKeys();
  c = new Client(await accessJwt(keys.privateKey, { email: OWNER }), deps);
  const pub = await c.ok("kartka_publish", {
    title: "Budget",
    files: [
      { path: "index.html", text: HTML },
      { path: "bin.wasm", base64: b64(BIN) },
    ],
  });
  id = pub["id"] as ArtifactId;

  // 150 documents of about 1 KB with ties, mixed types and missing fields for the order field.
  for (let w = 0; w < 3; w++) {
    const ops = [];
    for (let i = w * 50; i < w * 50 + 50; i++) {
      const n = i % 7 === 0 ? `s${i % 5}` : i % 11 === 0 ? undefined : i % 13;
      ops.push({ op: "set", path: `big/d${String(i).padStart(3, "0")}`, data: { ...(n === undefined ? {} : { n }), pad: "x".repeat(1000) } });
    }
    await c.ok("data_write", { ref: id, ops });
  }
  feedSince = ((await c.ok("data_write", { ref: id, ops: [{ op: "set", path: "big/huge", data: HUGE }] }))["seq"] as number) ?? 0;
  // One write of 50 documents, each larger than a whole result.
  const ops = [];
  for (let i = 0; i < 50; i++) ops.push({ op: "set", path: `feed/f${String(i).padStart(2, "0")}`, data: { i, pad: "y".repeat(60_000) } });
  await c.ok("data_write", { ref: id, ops });
  // Every JSON type for orderBy.
  await c.ok("data_write", {
    ref: id,
    ops: MIX.map((k, i) => ({ op: "set", path: `mix/m${String(i).padStart(2, "0")}`, data: k === undefined ? { other: i } : { k, w: i % 2 } })),
  });
  // Order values of about 100 KB: every document is a stub and every cursor key is cut.
  for (let i = 0; i < 6; i++) {
    await c.ok("data_write", { ref: id, ops: [{ op: "set", path: `long/l${i}`, data: { k: `${"k".repeat(100_000)}${5 - (i % 3)}` } }] });
  }
  // Longest paths: 7 collection segments and a 128-character id, 50 in one write.
  await c.ok("data_write", {
    ref: id,
    ops: Array.from({ length: 50 }, (_, i) => ({ op: "set", path: `${DEEP}/${"d".repeat(125)}${String(i).padStart(3, "0")}`, data: { i } })),
  });

  // Worst-case lists: long titles, names and person labels.
  // Cyrillic on purpose: two UTF-8 bytes per character make these the largest answers.
  const space = deps.space(OWNER);
  for (let i = 0; i < 300; i++) {
    await space.upsert({ id: `zz${String(i).padStart(10, "0")}` as ArtifactId, title: "Т".repeat(200), role: "author", updatedAt: 1_000 + (i % 40), trashedAt: null });
  }
  const stub = deps.artifact(id);
  for (let i = 0; i < 150; i++) {
    const r = await stub.createLink(me, { person: `Людина ${i} `.padEnd(64, "ї"), level: "data", expiresAt: null });
    expect(r.ok).toBe(true);
  }
  // The most members, with the longest emails: member answers and link_list's first page carry them all.
  for (let i = 1; i < MEMBERS_MAX; i++) expect((await stub.addMember(me, longEmail(i))).ok).toBe(true);
  for (let i = 0; i < 300; i++) {
    const fid = `f${String(i).padStart(15, "0")}` as FileId;
    const r = await stub.recordFile(me, { id: fid, name: `${"фото".repeat(60)}-${i}.webp`, type: "image/webp", size: 1000 + i });
    expect(r.ok).toBe(true);
  }
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const events: OpenEvent[] = [];
  for (let i = 0; i < 1000; i++) {
    events.push({ at: t0 - Math.floor(i / 3) * 1000, via: "ws", subject: "link", id: `l${String(i % 50).padStart(15, "0")}` as LinkId, person: "Людина ".padEnd(64, "ї"), country: "DE" });
  }
  deps.opensFake.events = events;
}, 300_000);

describe("MCP token budget", () => {
  it("measures tools/list, the default guide and the largest answer of every reading tool", async () => {
    const init = (await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }))[
      "result"
    ] as { instructions?: string };
    measured.push(`initialize instructions: ${enc.encode(init.instructions ?? "").byteLength} B`);
    const list = (await c.rpc("tools/list", {}))["result"] as { tools: { name: string; description?: string }[] };
    const toolsBytes = wireBytes(list.tools);
    const longest = list.tools.reduce((a, t) => ((t.description ?? "").length > (a.description ?? "").length ? t : a));
    measured.push(`tools/list: ${list.tools.length} tools, ${toolsBytes} B; longest description ${longest.name} ${(longest.description ?? "").length} chars`);

    const guide = await c.call("guide", {});
    const guideText = note("guide()", guide);
    for (const topic of ["api", "data", "tools", "upload"]) note(`guide(${topic})`, await c.call("guide", { topic }));

    const sizes: Record<string, number> = {
      data_query_full: note("data_query full read, page 1", await c.call("data_query", { ref: id, collection: "big" })),
      data_query_ordered: note(
        "data_query orderBy, page 1",
        await c.call("data_query", { ref: id, collection: "big", orderBy: { field: "n", dir: "desc" } }),
      ),
      data_query_feed: note("data_query feed of a 50-op write, page 1", await c.call("data_query", { ref: id, collection: "feed", since: feedSince })),
      data_get: note("data_get 256 KiB doc", await c.call("data_get", { ref: id, path: "big/huge" })),
      kartka_read_text: note("kartka_read 2 MB single-line HTML", await c.call("kartka_read", { ref: id })),
      kartka_read_binary: note("kartka_read 1.4 MB binary", await c.call("kartka_read", { ref: id, path: "bin.wasm" })),
      kartka_list: note("kartka_list 301 artifacts", await c.call("kartka_list", {})),
      link_list: note("link_list 150 links", await c.call("link_list", { ref: id })),
      link_log: note("link_log 1000 events", await c.call("link_log", { ref: id, limit: 1000 })),
      files_list: note("files_list 300 files", await c.call("files_list", { ref: id })),
      member_add: note(`member_add with ${MEMBERS_MAX} members of 254 chars`, await c.call("member_add", { ref: id, email: longEmail(1) })),
      member_remove: note(`member_remove of a non-member, ${MEMBERS_MAX} members`, await c.call("member_remove", { ref: id, email: longEmail(99) })),
      // 20 files with the longest paths: each path twice (path, and the url's type header is short) plus a url twice.
      kartka_upload: note(
        `kartka_upload of ${UPLOAD_DECLARE_MAX} files with ${ASSET_PATH_MAX}-char paths`,
        await c.call("kartka_upload", {
          ref: id,
          files: Array.from({ length: UPLOAD_DECLARE_MAX }, (_, i) => ({
            path: `${"u".repeat(ASSET_PATH_MAX - 15)}/${String(i).padStart(6, "0")}.mov`.padStart(ASSET_PATH_MAX, "u"),
            size: 25 * 1024 * 1024,
            sha256: "a".repeat(64),
          })),
        }),
      ),
    };
    const conflict = await c.call("data_write", { ref: id, ops: [{ op: "update", path: "big/huge", data: { n: 2 } }] });
    const errBytes = note("data_write conflict on a 256 KiB doc (error)", conflict);
    console.log(`MCP budget measurements:\n  ${measured.join("\n  ")}`);

    expect(toolsBytes).toBeLessThanOrEqual(TOOLS_LIST_MAX);
    // The ceiling Q78 was given (MODULES 11.2, ARCHITECTURE 16 item 39): the cap may follow the list only up to here.
    expect(TOOLS_LIST_MAX).toBeLessThanOrEqual(13_000);
    expect(guideText).toBeLessThanOrEqual(GUIDE_DEFAULT_MAX);
    expect(guide.structuredContent).toBeUndefined();
    for (const [name, n] of Object.entries(sizes)) expect(n, name).toBeLessThanOrEqual(MCP_RESULT_MAX_BYTES);
    expect(conflict.isError).toBe(true);
    expect(errBytes).toBeLessThanOrEqual(MCP_ERROR_MAX_BYTES);
    expect(JSON.parse(textOf(conflict))).toMatchObject({ error: "conflict", current: { path: "big/huge", v: 1, truncated: true } });
  });
});

describe("every byte stays reachable by paging", () => {
  it("a full read: all documents in path order, the huge one as a stub read back whole with data_get", async () => {
    const pages = await walk("data_query", { ref: id, collection: "big" });
    expect(pages.length).toBeGreaterThan(1);
    const docs = docsOf(pages);
    expect(docs.map((d) => d.path)).toEqual([...Array.from({ length: 150 }, (_, i) => `big/d${String(i).padStart(3, "0")}`), "big/huge"]);
    expect(docs.at(-1)).toMatchObject({ path: "big/huge", v: 1, truncated: true });
    // The last page's seq is the first page's: a poll from it sees what changed while paging.
    const first = (await c.ok("data_get", { ref: id, path: "big/d000" }))["seq"] as number;
    expect(pages.at(-1)?.["seq"]).toBeLessThanOrEqual(first);

    const { text, heads } = await pieces("data_get", { ref: id, path: "big/huge" });
    expect(heads.length).toBeGreaterThan(2);
    expect(heads.every((h) => h["v"] === 1)).toBe(true);
    expect(JSON.parse(text)).toEqual(HUGE);
  });

  it("orderBy: every type, ties, both directions, with and without where, one and three per page", async () => {
    for (const dir of ["asc", "desc"] as const) {
      for (const where of [undefined, [{ field: "w", op: "==", value: 1 }]]) {
        const query: Query = { collection: "mix", orderBy: { field: "k", dir }, ...(where ? { where: where as Query["where"] } : {}) };
        const ref = await deps.artifact(id).dataQuery(me, query);
        if (!ref.ok) throw new Error(ref.error);
        const want = ref.docs.map((d) => d.path);
        expect(ref.next).toBeUndefined();
        for (const limit of [1, 3]) {
          const got = docsOf(await walk("data_query", { ref: id, ...query, limit })).map((d) => d.path);
          expect(got, `${dir} ${where ? "where" : ""} limit ${limit}`).toEqual(want);
        }
      }
    }
  });

  it("orderBy on ~100 KB string values: cut cursor keys, stubs, the same order", async () => {
    for (const dir of ["asc", "desc"] as const) {
      const query: Query = { collection: "long", orderBy: { field: "k", dir } };
      const ref = await deps.artifact(id).dataQuery(me, query);
      if (!ref.ok) throw new Error(ref.error);
      const pages = await walk("data_query", { ref: id, ...query, limit: 2 });
      expect(docsOf(pages).map((d) => d.path)).toEqual(ref.docs.map((d) => d.path));
      expect(docsOf(pages).every((d) => d.truncated === true)).toBe(true);
    }
  });

  it("orderBy: a boundary document with a cut key that changes between pages skips nothing", async () => {
    const query = { ref: id, collection: "mix", orderBy: { field: "k", dir: "asc" }, limit: 1 };
    const seen = new Set<string>();
    let cursor: string | undefined;
    let changed = false;
    do {
      const page = JSON.parse(await capped("data_query", { ...query, ...(cursor !== undefined ? { cursor } : {}) })) as Record<string, unknown>;
      const docs = page["docs"] as Doc[];
      for (const d of docs) seen.add(d.path);
      cursor = page["cursor"] as string | undefined;
      const last = docs.at(-1) as (Doc & { data: { k: unknown } }) | undefined;
      // Change the long-keyed boundary document once: the next page falls back to its cut prefix.
      if (!changed && cursor !== undefined && typeof last?.data.k === "string" && last.data.k.length > 160) {
        await c.ok("data_write", { ref: id, ops: [{ op: "update", path: last.path, data: { w: 5 }, ifVersion: last.v }] });
        changed = true;
      }
    } while (cursor !== undefined);
    expect(changed).toBe(true);
    expect(seen.size).toBe(MIX.length);
  });

  it("a change feed of one 50-document write: cut inside the write, seq only when complete, stubs readable", async () => {
    const want = Array.from({ length: 50 }, (_, i) => `feed/f${String(i).padStart(2, "0")}`);
    // Stubs are small, so the whole write fits one page; limit cuts it inside the write.
    const whole = await walk("data_query", { ref: id, collection: "feed", since: feedSince });
    expect(whole).toHaveLength(1);
    const pages = await walk("data_query", { ref: id, collection: "feed", since: feedSince, limit: 7 });
    expect(pages).toHaveLength(8);
    const docs = docsOf(pages);
    expect(docs.map((d) => d.path)).toEqual(want);
    expect(docsOf(whole)).toEqual(docs);
    expect(docs.every((d) => d.truncated === true)).toBe(true);
    const seq = pages.at(-1)?.["seq"] as number;
    expect(seq).toBe(whole[0]?.["seq"]);
    const again = JSON.parse(await capped("data_query", { ref: id, collection: "feed", since: seq })) as Record<string, unknown>;
    expect(again["docs"]).toEqual([]);
    const { text } = await pieces("data_get", { ref: id, path: "feed/f07" });
    expect(JSON.parse(text)).toEqual({ i: 7, pad: "y".repeat(60_000) });
  });

  it("the longest paths: one write of 50, read back in full and as a feed", async () => {
    expect(docsOf(await walk("data_query", { ref: id, collection: DEEP }))).toHaveLength(50);
    expect(docsOf(await walk("data_query", { ref: id, collection: DEEP, since: 0, limit: 7 }))).toHaveLength(50);
  });

  it("kartka_read: a 2 MB single-line page comes back whole, emoji never split; a binary file is its header only", async () => {
    const text = await pieces("kartka_read", { ref: id });
    expect(text.heads.length).toBeGreaterThan(40);
    expect(text.heads[0]?.["files"]).toBeDefined();
    expect(text.heads[1]?.["files"]).toBeUndefined();
    expect(text.text).toBe(HTML);
    const bin = await pieces("kartka_read", { ref: id, path: "bin.wasm" });
    expect(bin.heads).toHaveLength(1);
    expect(bin.heads[0]).toMatchObject({ binary: true, size: BIN.length });
    expect(bin.text).toBe("");
    // A limit that ends inside an emoji stops before it.
    const at = HTML.indexOf("🙂");
    const cut = await c.chunk("kartka_read", { ref: id, offset: at - 3, limit: 4 });
    expect(cut.body).toBe(HTML.slice(at - 3, at));
    expect(cut.head["next_offset"]).toBe(at);
  });

  it("lists page with a cursor: kartka_list, link_list, files_list, link_log", async () => {
    const arts = (await walk("kartka_list", {})).flatMap((p) => p["artifacts"] as { id: string }[]);
    expect(new Set(arts.map((a) => a.id)).size).toBe(301);
    const linkPages = await walk("link_list", { ref: id });
    expect(linkPages.flatMap((p) => p["links"] as unknown[])).toHaveLength(150);
    // Members only on the first page.
    expect(linkPages[0]?.["members"]).toHaveLength(MEMBERS_MAX);
    expect(linkPages.length).toBeGreaterThan(1);
    expect(linkPages.slice(1).every((p) => p["members"] === undefined)).toBe(true);
    const files = (await walk("files_list", { ref: id })).flatMap((p) => p["files"] as { id: string }[]);
    expect(files.map((f) => f.id)).toEqual(Array.from({ length: 300 }, (_, i) => `f${String(i).padStart(15, "0")}`));
    for (const limit of [1000, 7]) {
      const events = (await walk("link_log", { ref: id, limit })).flatMap((p) => p["events"] as { at: string; id: string }[]);
      expect(events.map((e) => `${e.at}|${e.id}`).sort()).toEqual(
        deps.opensFake.events.map((e) => `${new Date(e.at).toISOString()}|${e.id}`).sort(),
      );
    }
  });

  it("a 100-file manifest of long paths: publish, first kartka_read and a missing path stay under the caps", async () => {
    const files = Array.from({ length: 99 }, (_, i) => ({ path: `${"p".repeat(240)}/${String(i).padStart(10, "0")}.css`, text: "a{}" }));
    const page = `<!doctype html>${"a".repeat(50_000)}`;
    const pub = JSON.parse(await capped("kartka_publish", { title: "Many", files: [{ path: "index.html", text: page }, ...files] }));
    const { text } = await pieces("kartka_read", { ref: pub["id"] });
    expect(text).toBe(page);
    const missing = await c.call("kartka_read", { ref: pub["id"], path: "nope.css" });
    expect(missing.isError).toBe(true);
    expect(textBytes(missing)).toBeLessThanOrEqual(MCP_ERROR_MAX_BYTES);
  });

  it("errors that name caller input stay under the error cap: 20 secret findings on 255-char paths, a long path", async () => {
    const leaky = Array.from({ length: 30 }, (_, i) => ({
      path: `${"s".repeat(240)}/${String(i).padStart(10, "0")}.txt`,
      text: `-----BEGIN RSA PRIVATE KEY-----\nAKIA${"A".repeat(16)}\n`,
    }));
    const secret = await c.call("kartka_publish", { title: "Leaky", files: [{ path: "index.html", text: "<p>x</p>" }, ...leaky] });
    expect(JSON.parse(textOf(secret))).toMatchObject({ error: "secret_detected" });
    expect((JSON.parse(textOf(secret)) as { findings: unknown[] }).findings).toHaveLength(20);
    expect(textBytes(secret)).toBeLessThanOrEqual(MCP_ERROR_MAX_BYTES);
    // Over-long paths are refused by the schema, before any code could echo them.
    for (const [name, args] of [
      ["kartka_read", { ref: id, path: "p".repeat(100_000) }],
      ["data_get", { ref: id, path: "a/".repeat(50_000) }],
      ["data_write", { ref: id, ops: [{ op: "delete", path: "a/".repeat(50_000) }] }],
      ["kartka_publish", { title: "x", files: [{ path: "p".repeat(100_000), text: "" }] }],
    ] as const) {
      const r = await c.call(name, args);
      expect(r.isError, name).toBe(true);
      expect(textBytes(r), name).toBeLessThanOrEqual(MCP_ERROR_MAX_BYTES);
    }
  });

  it("tools/list advertises lean schemas while zod still checks every bound", async () => {
    const list = (await c.rpc("tools/list", {}))["result"] as { tools: { name: string; inputSchema: Record<string, unknown> }[] };
    const dq = list.tools.find((t) => t.name === "data_query")?.inputSchema ?? {};
    expect(dq["$schema"]).toBeUndefined();
    expect(Object.keys(dq["properties"] as object)).toEqual(["ref", "collection", "where", "orderBy", "limit", "since", "cursor"]);
    expect(dq["required"]).toEqual(["ref", "collection"]);
    const json = JSON.stringify(list.tools);
    for (const noise of ["$schema", "9007199254740991", "maxLength", "minLength"]) expect(json).not.toContain(noise);
    expect((await c.call("kartka_read", { ref: "x".repeat(2049) })).isError).toBe(true);
    expect((await c.call("data_query", { ref: id, collection: "big", cursor: "a".repeat(5000) })).isError).toBe(true);
    expect((await c.call("link_log", { ref: id, limit: 1.5 })).isError).toBe(true);
  });

  it("a bad or foreign cursor is invalid", async () => {
    const page = JSON.parse(await capped("data_query", { ref: id, collection: "big", limit: 2 })) as Record<string, unknown>;
    const cursor = page["cursor"] as string;
    expect((await c.err("data_query", { ref: id, collection: "mix", limit: 2, cursor }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: id, collection: "big", orderBy: { field: "n", dir: "asc" }, cursor }))["error"]).toBe("invalid");
    expect((await c.err("kartka_list", { cursor }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: id, collection: "big", cursor: "!!" }))["error"]).toBe("invalid");
    const forged = btoa(JSON.stringify({ k: "q", t: "x", c: { by: "path", path: "big/d001" } })).replace(/=+$/, "");
    expect((await c.err("data_query", { ref: id, collection: "big", cursor: forged }))["error"]).toBe("invalid");
  });
});

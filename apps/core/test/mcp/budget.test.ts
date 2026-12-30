// Token budget of the MCP surface (owner decision Q52, ARCHITECTURE 7): what tools/list, the default guide and
// the largest answer of every reading tool cost the model, and that paging still reaches every byte.
import { beforeAll, describe, expect, it } from "vitest";
import type { Query } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId } from "@kartka/proto/ids";
import { GUIDE_TOPICS } from "../../src/mcp/guide.ts";
import { CURSOR_MAX } from "../../src/mcp/page.ts";
import { buildServer } from "../../src/mcp/server.ts";
import { MCP_ERROR_MAX_BYTES, MCP_RESULT_MAX_BYTES } from "../../src/contracts/quotas.ts";
import { MEMBERS_MAX, type MemberCaller } from "../../src/contracts/artifact-rpc.ts";
import { UPLOAD_DECLARE_MAX } from "../../src/contracts/space-rpc.ts";
import { ASSET_PATH_MAX } from "@kartka/proto/files";
import { type OpenEvent } from "../../src/contracts/opens.ts";
import { SHARE_LINKS_ENDED_KEPT, SHARE_LINKS_WORKING_MAX } from "@kartka/proto/share";
import { McpClient, textOf, type ToolResult, viaHandler } from "../support/mcp.ts";
import { whenSpaceSynced } from "../support/sync.ts";
import { signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

/**
 * The fixed cost per chat (Q52). Measured on the real tokenizer (Q106): about 2.4 bytes per token for JSON and
 * code, 2.8 for English prose. So the tool list is about 5.3k tokens on the wire, of which the model sees about
 * 3.5k (TOOLS_VISIBLE_MAX; titles, annotations and `_meta` are for the client), and the guide base is about 2k. M4 raised the
 * tool list cap from 11,000 B (10,739 B measured) to the next 100 B over its new 11,729 B: two tools (kartka_show,
 * viewer_open) and the viewer `_meta` on three (ARCHITECTURE 11 keeps it under 12 KB). The kartka rename (Q73)
 * made the list 54 B longer (11,783 B measured), so the cap rose by those 54 B and keeps its 71 B of headroom.
 * Agent uploads (Q78) added kartka_upload and the upload, keep, files and delete fields: 12,737 B measured, 954 B
 * more, so the cap rose by those 954 B, keeps its 71 B of headroom, and stays under the 13,000 B ceiling. The
 * review fix that lets kartka_edit name `keep` (so its "drop keep" answer can fire) added 26 B: 12,763 B measured,
 * so the cap rose by those 26 B and keeps its 71 B of headroom. The read changes of Q106 (kartka_read find, around,
 * known_version and raw; data_query without collection) measured 13,120 B after lean() dropped the schema noise, so
 * the cap is that plus 71 B. The write and list changes of Q107–Q109 merged four tools into two (kartka_trash,
 * member) and added publish links and link_log events: 18 tools, 12,918 B measured, so the cap is that plus 71 B,
 * under the 13,000 B ceiling again (ARCHITECTURE 7.1). The protocol stage of Q109 gave ref and cursor short hints (the
 * server instructions define them) and the exact guide and kartka_show descriptions: 12,880 B measured. The review
 * fixes of Q109 dropped four hints that repeat a description and gave data_write's op path one: 12,748 B measured,
 * so the cap is that plus 71 B. The merge with the agent view work changed no tool: 12,748 B measured again. The
 * kartka_read outline (decision 86) gave kartka_read a new description and dropped its path hint: 12,763 B measured,
 * so the cap is that plus 71 B. The merge with links between cards added `,"links"` to the guide's topic enum
 * (decisions 87 and 88): 12,771 B measured, so the cap is that plus 71 B. The merge with navigation inside a card added
 * `,"nav"` (decisions 89 to 102): 12,777 B measured, so the cap is that plus 71 B. Cards only on create and on request
 * (decision 117) take the viewer `_meta` off kartka_edit (-78 B) and move the replace there (`replace` and `title`, the
 * create-only descriptions): 12,914 B with `ref` and `base_version` still declared on kartka_publish. Its review made
 * the kartka_publish and kartka_edit schemas loose and dropped those two keys (100 B less; the handler still refuses
 * them): 12,814 B measured, so the cap is that plus 71 B, under the 13,000 B ceiling.
 */
const TOOLS_LIST_MAX = 12_885;
/**
 * What the model reads of the list: name, description and input schema of the 17 tools it can call (viewer_open is
 * for the card only). A client-only field (title, annotations, `_meta`) cannot hide growth here. 8,082 B at the
 * audit (19 tools), 8,621 B after Q106–Q109, 8,489 B after their review fixes. The merge with the agent view work:
 * 8,489 B measured again. The kartka_read outline: 8,504 B measured. The merge with links between cards (the
 * topic "links" in the guide's enum): 8,512 B measured. The merge with navigation inside a card (the topic "nav"):
 * 8,518 B measured. Decision 117 (kartka_edit `replace` and `title`, the descriptions of kartka_publish, kartka_edit
 * and kartka_show): 8,734 B, then 8,634 B after its review dropped `ref` and `base_version` from the kartka_publish
 * schema, so the cap is that plus 71 B.
 */
const TOOLS_VISIBLE_MAX = 8_705;
/**
 * The guide base was 6,213 B; the limits topic took the CSP line and the ceilings (decision 79): 5,114 B. The agent
 * view rules (959 B, decisions 66 to 70) came with the merge: 6,073 B measured, so the cap is that plus 71 B,
 * which is 6 KiB. Item 48 reworded the agent_view line ("may return"): 6,075 B, under the same cap. The merge with
 * links between cards (decisions 87 and 88) added the kartka: link rule and the topic "links": 6,437 B measured.
 * The merge with navigation inside a card (decisions 89 to 102) added one block, "Views and Back" (248 B, 249 B with
 * its blank line), and the topic line "nav" (48 B): 6,734 B measured, so the cap is that plus 71 B. The rows example
 * that the branch had put into the base went to the topic (tokens first, decision 71). Links between cards made it
 * 6,715 B. The trim stage (decision 112) moved detail to the topic `limits` and said the rest in fewer words: 6,143 B
 * measured, within 6 KiB again. The example that updates rows in place by id (decision 115) adds 278 B, its comment
 * included; the base says the same rules in fewer words and moves one detail to `limits`: 6,135 B measured. Its review
 * finds a row with getElementById, case-sensitive in every mode (4 B more): 6,139 B measured. Decision 117 says in
 * CARD_NOTE when a card shows (34 B more) and the intro and the runtime line in fewer words (30 B less): 6,143 B
 * measured, so the cap is that plus 71 B. GUIDE_BASE_TARGET holds the 6 KiB apart from the cap. Decision 121's back
 * pill adds the rule for a top-left header (`--kartka-top`, 72 B) and says 16 other lines in fewer words, no rule lost:
 * 6,142 B measured, under the same cap.
 */
const GUIDE_DEFAULT_MAX = 6_214;
/**
 * Decision 79: the guide base is at most 6 KiB, because every chat that writes a page loads it (decision 71). The
 * cap above follows the measured size; this target does not move with it.
 */
const GUIDE_BASE_TARGET = 6 * 1024;
/**
 * The largest publish answer the budget makes (7.1): 20 links of 64-character names, a 200-character title and the
 * agent_view fixture of worstViewPage (1,820 B; the bound is 2,288 B, ARCHITECTURE 7). 8,776 B measured after the
 * merge; 7,876 B with the minimal agent_view (decision 86, a 300-character preview and no chars), so the cap is that
 * plus 71 B. The merge with links between cards: 7,876 B measured again (the fixture has no kartka: link).
 */
const PUBLISH_MAX = 7_947;
/** The server instructions: Claude Code loads them in every session (343 B measured). */
const INSTRUCTIONS_MAX = 400;
/**
 * Each guide topic, measured on the merged tree with links between cards (decisions 87 and 88) and the example
 * config, plus the same 71 B; `nav` measured on the merged tree with navigation inside a card (decisions 89 to 102),
 * the others again unchanged; `limits` measured again after the trim stage (decision 112), which moved the file path
 * rule, the direct-open line and the image proxy numbers there from the base, and again after decision 115, which moved
 * the innerHTML image line there. `nav` measured again after decision 115: its rows example removes gone rows first, as
 * the base does, with one sentence on why. `tools` and `upload` measured again after decision 117 (kartka_publish only
 * creates; kartka_edit replace: true, with keep). Every topic is also one answer (24 KiB).
 * `links` and `nav` have the same cap in mcp/guide.test.ts.
 */
const GUIDE_TOPIC_MAX: Readonly<Record<string, number>> = {
  api: 13_562, // 13,491 B: decision 130's kartka.share and kartka.canShare in kartka.d.ts (299 B)
  data: 3_239, // 3,168 B
  tools: 5_611, // 5,540 B
  upload: 1_516, // 1,445 B
  limits: 2_250, // 2,179 B
  links: 2_112, // 2,041 B
  nav: 4_148, // 4,077 B: decision 121's back pill added the --kartka-top line (195 B); decisions 128 and 130 the
  // hash as a path and the Share button (422 B)
};
/** The 100-file publish with the agent_view fixture (no file list, 7.1): 1,940 B measured after the merge, plus 71 B. */
const PUBLISH_FILES_MAX = 2_011;
/** The outline's worst case (7.1): 18,839 B measured on master and again after the merge, plus 71 B. */
const OUTLINE_WORST_MAX = 18_910;

const OWNER = "budget@example.com";
const me: MemberCaller = { kind: "member", email: OWNER };
const enc = new TextEncoder();

let c: McpClient;
/** Another owner for the publish worst case, so the owner's list keeps its 301 artifacts. */
let linker: McpClient;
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

/**
 * The agent_view fixture (ARCHITECTURE 7): six warnings with 64-character island ids, and a preview of 300
 * three-byte characters, about 1.8 KB of the 2,288 B bound. `tail` is the bulk after the part that the preview shows.
 */
function worstViewPage(tail = ""): string {
  const isle = (c: string, json: string): string =>
    `<script type="application/json" id="${c.repeat(64)}">${json}</script>`;
  const names = Array.from({ length: 5 }, (_, i) => `Позиція номер ${i} з довгою назвою`);
  return (
    `<!doctype html><body><h1>${"€".repeat(900)}</h1><ul>${names.map((n) => `<li>${n}</li>`).join("")}</ul>` +
    `${isle("a", "[{")}${isle("b", "{}")}${isle("c", JSON.stringify(names.map((name) => ({ name }))))}` +
    `<script>const t = ${JSON.stringify(Array.from({ length: 20 }, () => `${"слово ".repeat(30)}x`))}; const u = "data:image/png;base64,AA";</script>` +
    `${tail}</body>`
  );
}

/**
 * The outline's worst page (7.1): a 300-character description, page text and headings past the cut, 2,000
 * characters of notes, 8 islands with 12 long fields and long ids, and 8 skipped islands; three-byte characters.
 */
function worstOutlinePage(): string {
  const e = (n: number): string => "€".repeat(n);
  const fields = (r: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: 12 }, (_, f) => [`${"ж".repeat(60)}${f}`, e(10) + r]));
  const isle = (i: number): string =>
    `<script type="application/json" id="${"i".repeat(60)}${String(i).padStart(4, "0")}">` +
    `${JSON.stringify([0, 1, 2].map((r) => ({ id: `${e(100)}${r}`, ...fields(r) })))}</script>`;
  return (
    `<!doctype html><html><head><title>W</title><meta name="description" content="${e(300)}"></head><body>` +
    `<p>${e(1000)}</p><p>${e(1000)}</p>${Array.from({ length: 10 }, (_, i) => `<h2>${e(40)}${i}</h2><p>${e(500)}</p>`).join("")}` +
    `<script type="text/markdown" data-k-notes>${e(2000)}</script>${Array.from({ length: 16 }, (_, i) => isle(i)).join("")}</body></html>`
  );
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
    const page = JSON.parse(await capped(name, { ...args, ...(cursor !== undefined ? { cursor } : {}) })) as Record<
      string,
      unknown
    >;
    pages.push(page);
    cursor = page["cursor"] as string | undefined;
    if (cursor !== undefined) expect(cursor.length).toBeLessThanOrEqual(CURSOR_MAX);
    if (name === "data_query")
      expect(page["seq"] === undefined, "seq only on the last page").toBe(cursor !== undefined);
  } while (cursor !== undefined);
  return pages;
}

/** Every piece of a next_offset-paged tool, joined. */
async function pieces(
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; heads: Record<string, unknown>[] }> {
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

type Doc = { id: string; path: string; truncated?: true; v: number; data?: unknown };

/** The documents of every page, with the path the agent builds from the collection and the id (7.1). */
const docsOf = (pages: Record<string, unknown>[]): Doc[] =>
  pages.flatMap((p) =>
    (p["docs"] as Doc[]).map((d) => {
      // Only these fields: no path, no seq.
      expect(
        Object.keys(d).every((k) => ["id", "v", "data", "deleted", "size", "truncated"].includes(k)),
        JSON.stringify(Object.keys(d)),
      ).toBe(true);
      return { ...d, path: `${String(p["collection"])}/${d.id}` };
    }),
  );

let id: ArtifactId;
const HTML = bigHtml(2 * 1024 * 1024 - 64);
const BIN = bytesOf(1_400_000, 7);
// A two-byte letter, a quote and a backslash on purpose: the costliest characters in JSON.
const HUGE = { text: 'ж"\\'.repeat(40_000), n: 1 };
const DEEP = Array.from({ length: 7 }, (_, i) => `${"c".repeat(127)}${i}`).join("/");
/** The longest email the DO takes (254 characters). */
const longEmail = (i: number): string => `${"m".repeat(240)}${String(i).padStart(2, "0")}@example.com`;
let feedSince = 0;

/** Values of every JSON type for the order tests, with ties, and long strings sharing a 150-char prefix. */
const MIX: (unknown | undefined)[] = [
  null,
  true,
  false,
  true,
  0,
  -1.5,
  2,
  2,
  1e9,
  "",
  "a",
  "a",
  "b",
  "é",
  "😀",
  [],
  [1],
  [1, 2],
  ["a"],
  {},
  { a: 1 },
  { b: 0 },
  undefined,
  undefined,
  null,
  2.5,
  "z".repeat(150) + "a".repeat(50),
  "z".repeat(150) + "b".repeat(50),
  "z".repeat(150) + "a".repeat(60),
  "z".repeat(150),
  "zz",
  false,
  7,
  "7",
];

beforeAll(async () => {
  c = new McpClient(await signAccess(OWNER), { transport: viaHandler(deps) });
  linker = new McpClient(await signAccess("budget-links@example.com"), { transport: viaHandler(deps) });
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
      ops.push({
        op: "set",
        path: `big/d${String(i).padStart(3, "0")}`,
        data: { ...(n === undefined ? {} : { n }), pad: "x".repeat(1000) },
      });
    }
    await c.ok("data_write", { ref: id, ops });
  }
  feedSince =
    ((await c.ok("data_write", { ref: id, ops: [{ op: "set", path: "big/huge", data: HUGE }] }))["seq"] as number) ?? 0;
  // One write of 50 documents, each larger than a whole result.
  const ops = [];
  for (let i = 0; i < 50; i++)
    ops.push({ op: "set", path: `feed/f${String(i).padStart(2, "0")}`, data: { i, pad: "y".repeat(60_000) } });
  await c.ok("data_write", { ref: id, ops });
  // Every JSON type for orderBy.
  await c.ok("data_write", {
    ref: id,
    ops: MIX.map((k, i) => ({
      op: "set",
      path: `mix/m${String(i).padStart(2, "0")}`,
      data: k === undefined ? { other: i } : { k, w: i % 2 },
    })),
  });
  // Order values of about 100 KB: every document is a stub and every cursor key is cut.
  for (let i = 0; i < 6; i++) {
    await c.ok("data_write", {
      ref: id,
      ops: [{ op: "set", path: `long/l${i}`, data: { k: `${"k".repeat(100_000)}${5 - (i % 3)}` } }],
    });
  }
  // Longest paths: 7 collection segments and a 128-character id, 50 in one write.
  await c.ok("data_write", {
    ref: id,
    ops: Array.from({ length: 50 }, (_, i) => ({
      op: "set",
      path: `${DEEP}/${"d".repeat(125)}${String(i).padStart(3, "0")}`,
      data: { i },
    })),
  });

  // Worst-case lists: long titles, names and person labels.
  // Cyrillic on purpose: two UTF-8 bytes per character make these the largest answers.
  const space = deps.space(OWNER);
  for (let i = 0; i < 300; i++) {
    await space.upsert({
      id: `zz${String(i).padStart(10, "0")}` as ArtifactId,
      title: "Т".repeat(200),
      role: "author",
      updatedAt: 1_000 + (i % 40),
      trashedAt: null,
    });
  }
  const stub = deps.artifact(id);
  // The most link rows a card keeps (decision 120): SHARE_LINKS_ENDED_KEPT revoked ones (no url), then
  // SHARE_LINKS_WORKING_MAX working ones (with a url).
  for (let i = 0; i < SHARE_LINKS_ENDED_KEPT + SHARE_LINKS_WORKING_MAX; i++) {
    const r = await stub.createLink(me, { person: `Людина ${i} `.padEnd(64, "ї"), level: "data", expiresAt: null });
    if (!r.ok) throw new Error(`createLink ${i}: ${r.error}`);
    if (i < SHARE_LINKS_ENDED_KEPT) expect((await stub.revokeLink(me, r.link.id)).ok).toBe(true);
  }
  // The most members, with the longest emails: member answers and link_list's first page carry them all.
  for (let i = 1; i < MEMBERS_MAX; i++) expect((await stub.addMember(me, longEmail(i))).ok).toBe(true);
  for (let i = 0; i < 300; i++) {
    const fid = `f${String(i).padStart(15, "0")}` as FileId;
    const r = await stub.recordFile(me, {
      id: fid,
      name: `${"фото".repeat(60)}-${i}.webp`,
      type: "image/webp",
      size: 1000 + i,
    });
    expect(r.ok).toBe(true);
  }
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const events: OpenEvent[] = [];
  for (let i = 0; i < 1000; i++) {
    events.push({
      at: t0 - Math.floor(i / 3) * 1000,
      via: "ws",
      subject: "link",
      id: `l${String(i % 50).padStart(15, "0")}` as LinkId,
      person: "Людина ".padEnd(64, "ї"),
      country: "DE",
    });
  }
  deps.opensFake.events = events;
  // The artifact's own Space row is written in the background (decision 81).
  await whenSpaceSynced(id);
}, 300_000);

describe("MCP token budget", () => {
  it("measures tools/list, the default guide and the largest answer of every reading tool", async () => {
    const init = (
      await c.rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      })
    )["result"] as { instructions?: string };
    const instructionsBytes = enc.encode(init.instructions ?? "").byteLength;
    measured.push(`initialize instructions: ${instructionsBytes} B`);
    type Tool = {
      name: string;
      description?: string;
      inputSchema: unknown;
      _meta?: { ui?: { visibility?: string[] } };
    };
    const list = (await c.rpc("tools/list", {}))["result"] as { tools: Tool[] };
    const toolsBytes = wireBytes(list.tools);
    // What the model reads: name, description and input schema of each tool it can call (not viewer_open, app only).
    const visible = list.tools.filter((t) => t._meta?.ui?.visibility?.includes("model") === true);
    const visibleBytes = visible.reduce(
      (n, t) => n + enc.encode(t.name + (t.description ?? "") + JSON.stringify(t.inputSchema)).byteLength,
      0,
    );
    const longest = list.tools.reduce((a, t) => ((t.description ?? "").length > (a.description ?? "").length ? t : a));
    measured.push(
      `tools/list: ${list.tools.length} tools, ${toolsBytes} B; longest description ${longest.name} ${(longest.description ?? "").length} chars`,
    );
    measured.push(`tools/list, model-visible: ${visible.length} tools, ${visibleBytes} B`);

    const guide = await c.call("guide", {});
    const guideText = note("guide()", guide);
    const topics: Record<string, number> = {};
    for (const topic of GUIDE_TOPICS)
      topics[`guide(${topic})`] = note(`guide(${topic})`, await c.call("guide", { topic }));

    const sizes: Record<string, number> = {
      data_query_full: note("data_query full read, page 1", await c.call("data_query", { ref: id, collection: "big" })),
      data_query_ordered: note(
        "data_query orderBy, page 1",
        await c.call("data_query", { ref: id, collection: "big", orderBy: { field: "n", dir: "desc" } }),
      ),
      data_query_feed: note(
        "data_query feed of a 50-op write, page 1",
        await c.call("data_query", { ref: id, collection: "feed", since: feedSince }),
      ),
      data_get: note("data_get 256 KiB doc", await c.call("data_get", { ref: id, path: "big/huge" })),
      kartka_read_text: note(
        "kartka_read 2 MB single-line HTML",
        await c.call("kartka_read", { ref: id, path: "index.html" }),
      ),
      // Only ref: the outline (7.1). This page is one long line: the hint, a cut line, a count.
      kartka_read_outline: note("kartka_read outline of the 2 MB page", await c.call("kartka_read", { ref: id })),
      kartka_read_binary: note("kartka_read 1.4 MB binary", await c.call("kartka_read", { ref: id, path: "bin.wasm" })),
      kartka_list: note("kartka_list 301 artifacts", await c.call("kartka_list", {})),
      link_list: note("link_list 150 links", await c.call("link_list", { ref: id })),
      link_log: note("link_log summary of 1000 opens over 50 links", await c.call("link_log", { ref: id })),
      link_log_events: note("link_log 1000 events", await c.call("link_log", { ref: id, events: true, limit: 1000 })),
      files_list: note("files_list 300 files", await c.call("files_list", { ref: id })),
      member_add: note(
        `member add with ${MEMBERS_MAX} members of 254 chars`,
        await c.call("member", { ref: id, email: longEmail(1) }),
      ),
      member_remove: note(
        `member remove of a non-member, ${MEMBERS_MAX} members`,
        await c.call("member", { ref: id, email: longEmail(99), remove: true }),
      ),
      // 20 share links with 64-character names, made in the publish call (7.1), and the agent_view fixture (7).
      kartka_publish_links: note(
        "kartka_publish with 20 links of 64-char names, a 200-char title and the agent_view fixture",
        await linker.call("kartka_publish", {
          title: "Т".repeat(200),
          files: [{ path: "index.html", text: worstViewPage() }],
          links: Array.from({ length: 20 }, (_, i) => ({
            person: `Людина ${i} `.padEnd(64, "ї"),
            level: "data",
            expires_in: 3600,
          })),
        }),
      ),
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
    expect(visibleBytes).toBeLessThanOrEqual(TOOLS_VISIBLE_MAX);
    expect(visible).toHaveLength(17);
    // The ceiling Q78 was given (decision 54; docs/history/architecture-16.md item 39): the cap may follow the list
    // only up to here.
    expect(list.tools).toHaveLength(18);
    expect(TOOLS_LIST_MAX).toBeLessThanOrEqual(13_000);
    expect(guideText).toBeLessThanOrEqual(GUIDE_DEFAULT_MAX);
    expect(instructionsBytes).toBeLessThanOrEqual(INSTRUCTIONS_MAX);
    for (const [name, n] of Object.entries(topics)) expect(n, name).toBeLessThanOrEqual(MCP_RESULT_MAX_BYTES);
    for (const topic of GUIDE_TOPICS)
      expect(topics[`guide(${topic})`], topic).toBeLessThanOrEqual(GUIDE_TOPIC_MAX[topic] ?? 0);
    expect(guide.structuredContent).toBeUndefined();
    for (const [name, n] of Object.entries(sizes)) expect(n, name).toBeLessThanOrEqual(MCP_RESULT_MAX_BYTES);
    expect(sizes["kartka_publish_links"]).toBeLessThanOrEqual(PUBLISH_MAX);
    expect(conflict.isError).toBe(true);
    expect(errBytes).toBeLessThanOrEqual(MCP_ERROR_MAX_BYTES);
    expect(JSON.parse(textOf(conflict))).toMatchObject({
      error: "conflict",
      path: "big/huge",
      current: { v: 1, truncated: true },
    });
    // One answer is at most 24 KiB (Q107), about 10k tokens of JSON.
    expect(MCP_RESULT_MAX_BYTES).toBe(24 * 1024);
  });

  it("keeps the guide base within 6 KiB (decision 79), apart from its cap", async () => {
    const n = textBytes(await c.call("guide", {}));
    expect(
      n,
      `The guide base is ${n} B, over the ${GUIDE_BASE_TARGET} B (6 KiB) of decision 79. Say a rule in fewer words, or move a ` +
        "detail to a topic and keep a pointer to it in the base that an agent would follow. Do not raise GUIDE_BASE_TARGET.",
    ).toBeLessThanOrEqual(GUIDE_BASE_TARGET);
    expect(GUIDE_BASE_TARGET).toBe(6_144);
  });
});

describe("every byte stays reachable by paging", () => {
  it("a full read: all documents in path order, the huge one as a stub read back whole with data_get", async () => {
    const pages = await walk("data_query", { ref: id, collection: "big" });
    expect(pages.length).toBeGreaterThan(1);
    const docs = docsOf(pages);
    expect(docs.map((d) => d.path)).toEqual([
      ...Array.from({ length: 150 }, (_, i) => `big/d${String(i).padStart(3, "0")}`),
      "big/huge",
    ]);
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
        const query: Query = {
          collection: "mix",
          orderBy: { field: "k", dir },
          ...(where ? { where: where as Query["where"] } : {}),
        };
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
      const page = JSON.parse(
        await capped("data_query", { ...query, ...(cursor !== undefined ? { cursor } : {}) }),
      ) as Record<string, unknown>;
      const docs = page["docs"] as Doc[];
      for (const d of docs) seen.add(d.id);
      cursor = page["cursor"] as string | undefined;
      const last = docs.at(-1) as (Doc & { data: { k: unknown } }) | undefined;
      // Change the long-keyed boundary document once: the next page falls back to its cut prefix.
      if (!changed && cursor !== undefined && typeof last?.data.k === "string" && last.data.k.length > 160) {
        await c.ok("data_write", {
          ref: id,
          ops: [{ op: "update", path: `mix/${last.id}`, data: { w: 5 }, ifVersion: last.v }],
        });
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
    const again = JSON.parse(await capped("data_query", { ref: id, collection: "feed", since: seq })) as Record<
      string,
      unknown
    >;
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
    // No piece lists the files: the outline does (7.1).
    expect(text.heads.filter((h) => h["files"] !== undefined)).toEqual([]);
    expect(text.text).toBe(HTML);
    const bin = await pieces("kartka_read", { ref: id, path: "bin.wasm" });
    expect(bin.heads).toHaveLength(1);
    expect(bin.heads[0]).toMatchObject({ binary: true, path: "bin.wasm" });
    expect(bin.heads[0]?.["files"]).toContainEqual({
      path: "bin.wasm",
      size: BIN.length,
      sha: expect.stringMatching(/^[0-9a-f]{8}$/),
    });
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
    expect(linkPages.flatMap((p) => p["links"] as unknown[])).toHaveLength(
      SHARE_LINKS_ENDED_KEPT + SHARE_LINKS_WORKING_MAX,
    );
    // Members only on the first page.
    expect(linkPages[0]?.["members"]).toHaveLength(MEMBERS_MAX);
    expect(linkPages.length).toBeGreaterThan(1);
    expect(linkPages.slice(1).every((p) => p["members"] === undefined)).toBe(true);
    const files = (await walk("files_list", { ref: id })).flatMap((p) => p["files"] as { id: string }[]);
    expect(files.map((f) => f.id)).toEqual(Array.from({ length: 300 }, (_, i) => `f${String(i).padStart(15, "0")}`));
    for (const limit of [1000, 7]) {
      const events = (await walk("link_log", { ref: id, events: true, limit })).flatMap(
        (p) => p["events"] as { at: string; link_id: string }[],
      );
      expect(events.map((e) => `${e.at}|${e.link_id}`).sort()).toEqual(
        // Whole seconds (7.1).
        deps.opensFake.events.map((e) => `${new Date(e.at).toISOString().replace(".000Z", "Z")}|${e.id}`).sort(),
      );
    }
  });

  it("a 100-file manifest of long paths: publish, first kartka_read and a missing path stay under the caps", async () => {
    const files = Array.from({ length: 99 }, (_, i) => ({
      path: `${"p".repeat(240)}/${String(i).padStart(10, "0")}.css`,
      text: "a{}",
    }));
    const page = worstViewPage(`<p>${"a".repeat(50_000)}</p>`);
    const answer = await capped("kartka_publish", {
      title: "Many",
      files: [{ path: "index.html", text: page }, ...files],
    });
    const pub = JSON.parse(answer);
    const view = pub["agent_view"] as { warnings: unknown[]; preview: string };
    expect(view.warnings).toHaveLength(6);
    expect(view.preview.length).toBeGreaterThan(290);
    const viewBytes = enc.encode(JSON.stringify(view)).byteLength;
    expect(viewBytes).toBeLessThanOrEqual(2_288);
    console.log(
      `MCP budget: kartka_publish of 100 files with the agent_view fixture: ${enc.encode(answer).byteLength} B, agent_view ${viewBytes} B`,
    );
    expect(enc.encode(answer).byteLength).toBeLessThanOrEqual(PUBLISH_FILES_MAX);
    const { text } = await pieces("kartka_read", { ref: pub["id"] });
    expect(text).toBe(page);
    // The outline's worst case (7.1): the cut file list and a body at its cap of three-byte characters.
    await c.ok("kartka_edit", {
      ref: pub["id"],
      base_version: 1,
      files: [{ path: "index.html", text: worstOutlinePage() }],
    });
    const outline = await capped("kartka_read", { ref: pub["id"] });
    const head = JSON.parse(outline.slice(0, outline.indexOf("\n"))) as Record<string, unknown>;
    expect(head["files_more"]).toBeGreaterThan(0);
    expect(outline.endsWith("…")).toBe(true);
    console.log(
      `MCP budget: kartka_read outline of 100 long paths and a worst page: ${enc.encode(outline).byteLength} B`,
    );
    expect(enc.encode(outline).byteLength).toBeLessThanOrEqual(OUTLINE_WORST_MAX);
    const missing = await c.call("kartka_read", { ref: pub["id"], path: "nope.css" });
    expect(missing.isError).toBe(true);
    expect(textBytes(missing)).toBeLessThanOrEqual(MCP_ERROR_MAX_BYTES);
  });

  it("errors that name caller input stay under the error cap: 20 secret findings on 255-char paths, a long path", async () => {
    const leaky = Array.from({ length: 30 }, (_, i) => ({
      path: `${"s".repeat(240)}/${String(i).padStart(10, "0")}.txt`,
      text: `-----BEGIN RSA PRIVATE KEY-----\nAKIA${"A".repeat(16)}\n`,
    }));
    const secret = await c.call("kartka_publish", {
      title: "Leaky",
      files: [{ path: "index.html", text: "<p>x</p>" }, ...leaky],
    });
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
    const list = (await c.rpc("tools/list", {}))["result"] as {
      tools: { name: string; inputSchema: Record<string, unknown> }[];
    };
    const dq = list.tools.find((t) => t.name === "data_query")?.inputSchema ?? {};
    expect(dq["$schema"]).toBeUndefined();
    expect(Object.keys(dq["properties"] as object)).toEqual([
      "ref",
      "collection",
      "where",
      "orderBy",
      "limit",
      "since",
      "cursor",
    ]);
    expect(dq["required"]).toEqual(["ref"]);
    // The loose schemas of decision 117 list only what the tool takes: kartka_publish no ref or base_version (it
    // refuses them), kartka_edit no links (it refuses them).
    const props = (name: string): string[] =>
      Object.keys(list.tools.find((t) => t.name === name)?.inputSchema["properties"] as object);
    expect(props("kartka_publish")).toEqual(["title", "files", "links"]);
    expect(props("kartka_edit")).toEqual([
      "ref",
      "base_version",
      "path",
      "edits",
      "files",
      "delete",
      "replace",
      "title",
    ]);
    const json = JSON.stringify(list.tools);
    for (const noise of [
      "$schema",
      "9007199254740991",
      "maxLength",
      "minLength",
      "propertyNames",
      '"additionalProperties":{}',
    ]) {
      expect(json).not.toContain(noise);
    }
    expect((await c.call("kartka_read", { ref: "x".repeat(2049) })).isError).toBe(true);
    expect((await c.call("data_query", { ref: id, collection: "big", cursor: "a".repeat(5000) })).isError).toBe(true);
    expect((await c.call("link_log", { ref: id, limit: 1.5 })).isError).toBe(true);
    // Built once per isolate (7.1): every request's server gets the same frozen JSON Schema, not a new conversion.
    type Std = { "~standard": { jsonSchema: { input(o: { target: string }): unknown } } };
    const schemaOf = (): unknown =>
      (buildServer(deps, me) as unknown as { _registeredTools: Record<string, { inputSchema: Std }> })._registeredTools[
        "data_query"
      ]?.inputSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    const first = schemaOf();
    expect(schemaOf()).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it("a 100-file manifest: no file list in the publish answer; 8 KiB of files in the outline header, the rest counted", async () => {
    const files = Array.from({ length: 99 }, (_, i) => ({
      path: `${"r".repeat(240)}/${String(i).padStart(10, "0")}.css`,
      text: "a{}",
    }));
    const page = `<!doctype html>${"b".repeat(50_000)}`;
    const pub = JSON.parse(
      await capped("kartka_publish", { title: "Listed", files: [{ path: "index.html", text: page }, ...files] }),
    );
    expect(pub["files"]).toBeUndefined();
    const outline = await capped("kartka_read", { ref: pub["id"] });
    const head = JSON.parse(outline.slice(0, outline.indexOf("\n"))) as Record<string, unknown>;
    const listed = head["files"] as unknown[];
    expect(enc.encode(JSON.stringify(listed)).byteLength).toBeLessThanOrEqual(8 * 1024 + 2);
    expect(listed.length + (head["files_more"] as number)).toBe(100);
    // A cut list says what a full replace built from it would do (7.1); a whole list has no hint.
    expect(head["hint"]).toBe(
      "the file list is cut; kartka_edit keeps every file, but with replace: true it deletes each file it does not name",
    );
    expect((await c.chunk("kartka_read", { ref: id })).head["hint"]).toBeUndefined();
    // A stale known_version lists the files on any piece, so the agent sees which sha changed.
    const later = await c.chunk("kartka_read", { ref: pub["id"], offset: 40_000, known_version: 0 });
    expect(later.head["files_more"]).toBe(head["files_more"]);
  });

  it("data_query {ref}: the collections overview packs 100 long collection paths under the cap and says cut", async () => {
    // 7 segments: the longest collection path (902 characters).
    const col = (i: number): string =>
      [`o${String(i).padStart(3, "0")}${"o".repeat(124)}`, ...Array.from({ length: 6 }, () => "q".repeat(128))].join(
        "/",
      );
    for (let w = 0; w < 3; w++) {
      const ops = Array.from({ length: 40 }, (_, i) => ({ op: "set", path: `${col(w * 40 + i)}/d`, data: {} }));
      await c.ok("data_write", { ref: id, ops });
    }
    const all = JSON.parse(await capped("data_query", { ref: id })) as Record<string, unknown>;
    const cols = all["collections"] as Record<string, number>;
    expect(all["cut"]).toBe(true);
    expect(typeof all["seq"]).toBe("number");
    expect(cols).toMatchObject({ big: 151, feed: 50, long: 6, mix: MIX.length, [DEEP]: 50 });
    expect(Object.keys(cols).length).toBeLessThan(100);
    expect(await c.err("data_query", { ref: id, since: 0 })).toMatchObject({ error: "invalid", field: "since" });
  });

  it("kartka_read find: 20 snippets at most, cut to the cap; every match counted", async () => {
    const rows = (HTML.match(/Рядок/g) ?? []).length;
    const t = await capped("kartka_read", { ref: id, find: "Рядок", around: 2000 });
    const nl = t.indexOf("\n");
    const head = JSON.parse(t.slice(0, nl)) as Record<string, unknown>;
    expect(head["matches"]).toBe(rows);
    expect(head["files"]).toBeUndefined();
    // Neighbouring matches join, so the whole answer is a few long snippets, cut at the cap.
    const body = t.slice(nl + 1);
    const at = [...body.matchAll(/^@(\d+)$/gm)].map((m) => Number(m[1]));
    expect(at.length).toBeGreaterThan(0);
    expect(at.length).toBeLessThanOrEqual(20);
    expect(body.slice(body.indexOf("\n") + 1, body.indexOf("\n") + 51)).toBe(HTML.slice(at[0], (at[0] ?? 0) + 50));
  });

  it("a bad or foreign cursor is invalid", async () => {
    const page = JSON.parse(await capped("data_query", { ref: id, collection: "big", limit: 2 })) as Record<
      string,
      unknown
    >;
    const cursor = page["cursor"] as string;
    expect((await c.err("data_query", { ref: id, collection: "mix", limit: 2, cursor }))["error"]).toBe("invalid");
    expect(
      (await c.err("data_query", { ref: id, collection: "big", orderBy: { field: "n", dir: "asc" }, cursor }))["error"],
    ).toBe("invalid");
    expect((await c.err("kartka_list", { cursor }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: id, collection: "big", cursor: "!!" }))["error"]).toBe("invalid");
    const forged = btoa(JSON.stringify({ k: "q", t: "x", c: { by: "path", path: "big/d001" } })).replace(/=+$/, "");
    expect((await c.err("data_query", { ref: id, collection: "big", cursor: forged }))["error"]).toBe("invalid");
  });
});

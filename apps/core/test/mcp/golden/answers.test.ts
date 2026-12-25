/// <reference types="vite/client" />
// MCP goldens (CODEMAP 8; the MCP interface does not change, decision 124), part 2: one scripted session over the real
// ArtifactDO, SpaceDO and R2 that calls every tool, and the bytes of each answer. The clock is fixed and steps one
// second per call (deps.now and ArtifactDO.clock); crypto.getRandomValues is seeded, so every artifact, revision, link,
// member and upload id repeats. The opens log is the real reader on a fake Analytics SQL binding (its queries are
// pinned too). Production wiring otherwise: the real media cleaner and image extras. Only the Space hex id in upload
// URLs is fixed by hand (deps.spaceId): miniflare derives the real one from the Worker name of the config. beforeAll
// runs the session; each test compares the answers of one tool. golden.ts says how to rewrite.

import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ArtifactId, FileId, LinkId } from "@kartka/proto/ids";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { imageListExtras } from "../../../src/images/extract.ts";
import { cleanMedia } from "../../../src/media/index.ts";
import { handleAccessGate } from "../../../src/edge/access-gate.ts";
import { analyticsOpensReader } from "../../../src/analytics/opens.ts";
import { MCP_URL } from "../../support/mcp.ts";
import { PNG_B64 } from "../../support/seed.ts";
import { whenSpaceSynced } from "../../support/sync.ts";
import { ACCESS_ENV, signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";
import { utf8Bytes } from "../../../src/mcp/result.ts";
import { MCP_ERROR_MAX_BYTES, MCP_RESULT_MAX_BYTES } from "../../../src/contracts/quotas.ts";
import { recordR2 } from "../../support/r2-record.ts";
import { expectBites, flipByte, flipHeader, swapJsonKeys } from "../../support/teeth.ts";
import { WRITE, exchange, golden, mcpRequest, noStrays, portable, seedRandom, stored, toolText, type Sent } from "./golden.ts";
import { guardConsole } from "../../support/console-guard.ts";

guardConsole();

/**
 * 2035-03-04T05:06:07.089Z: far after the release, so no alarm armed from the fake clock (the trash purge, 30 days on)
 * comes due in real time during a run. Before the real clock reaches T0 + 30 days, move T0 and rewrite the goldens.
 */
const T0 = Date.UTC(2035, 2, 4, 5, 6, 7, 89);
const SEED = 0x6b61_7274; // "kart"
/** The Space hex id that upload URLs carry, fixed (see the header). */
const SPACE_ID = "5a".repeat(32);
const ME = "golden@example.com";
const EDITOR = "editor@example.com";

/** Every answer file, in the order the session first calls each tool. */
const GROUPS = [
  "kartka_publish",
  "kartka_edit",
  "kartka_read",
  "kartka_upload",
  "link_create",
  "link_list",
  "link_revoke",
  "data_write",
  "data_get",
  "data_query",
  "files_list",
  "member",
  "link_log",
  "kartka_show",
  "viewer_open",
  "kartka_trash",
  "kartka_list",
  "errors",
] as const;
type Group = (typeof GROUPS)[number];

const INDEX_A = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Groceries</title></head>
<body>
<h1>Groceries</h1>
<p>Tick what you bought.</p>
<script type="application/json" id="items">[{"id":"milk","title":"Milk"},{"id":"bread","title":"Bread"}]</script>
<ul id="list"></ul>
<img src="img/dot.png" alt="dot">
<script src="app.js"></script>
</body>
</html>
`;
const APP_A = `(async () => {
  const db = await kartka.use("db");
  db.collection("tasks").onSnapshot((snap) => {
    list.textContent = snap.docs.map((d) => d.data().title).join(", ");
  });
})();
`;
const INDEX_B = "<!doctype html><html><head><title>Notes</title></head><body><h1>Notes</h1><p>Plain text.</p></body></html>";
const INDEX_B2 = "<!doctype html><html><head><title>Notes</title></head><body><h1>Notes</h1><p>Plain text, again.</p></body></html>";
const INDEX_C = "<!doctype html><html><head><title>Old draft</title></head><body><p>Draft.</p></body></html>";

let now = T0;
const answers = new Map<Group, string[]>();
/** Every tools/call exchange as received, for the size caps and the mutation check. */
type Raw = { group: Group; title: string; sent: Sent; status: number; headers: Headers; body: string; text: string; isError: boolean };
const raws: Raw[] = [];
/** The R2 writes of each call (the bucket of deps, recorded): every put and delete, sorted within a call. */
const r2 = recordR2(env.BUCKET);
const r2Log: string[] = [];
const sql: { query: string; params: Record<string, string | number> }[] = [];
let restoreRandom = (): void => {};
let failure: unknown = null;

/** Opens rows the fake Analytics SQL binding answers (Analytics Engine's own spelling of times and counts). */
const opens = { link: "", follow: { card: "", link: "AbCdEfGh" } };

const fakeSql = {
  async query(req: { query: string; params: Record<string, string | number> }) {
    sql.push(req);
    const { link, follow } = opens;
    const data = req.query.includes("GROUP BY")
      ? [
          { via: "ws", subject: "link", id: link, person: "Alice", country: "SK", src: "", opens: "3", first_at: "2035-03-04 05:10:00", last_at: "2035-03-04 06:00:00" },
          { via: "data.json", subject: "link", id: link, person: "Alice", country: "UA", src: "", opens: 1, first_at: "2035-03-04 05:20:00", last_at: "2035-03-04 05:20:00" },
          { via: "chat", subject: "member", id: "goldmid1", person: "golden", country: null, src: null, opens: 2, first_at: "2035-03-04 05:07:00", last_at: "2035-03-04 05:30:00" },
          { via: "ws", subject: "link", id: follow.link, person: "Bea", country: "PL", src: follow.card, opens: 1, first_at: "2035-03-04 05:40:00", last_at: "2035-03-04 05:40:00" },
        ]
      : [
          { timestamp: "2035-03-04 06:00:00", via: "ws", subject: "link", id: link, person: "Alice", country: "SK", src: "" },
          { timestamp: "2035-03-04 05:40:00", via: "ws", subject: "link", id: follow.link, person: "Bea", country: "PL", src: follow.card },
          { timestamp: "2035-03-04 05:30:00", via: "chat", subject: "member", id: "goldmid1", person: "golden", country: null, src: null },
        ];
    return { data, rows: data.length, statistics: { elapsed_ms: 1, rows_read: data.length, bytes_read: 1 } };
  },
} as unknown as AnalyticsSQLBinding;

const deps = realDeps({
  bucket: r2.bucket,
  now: () => now,
  clean: cleanMedia,
  versionExtras: imageListExtras,
  opens: analyticsOpensReader(fakeSql),
  spaceId: () => SPACE_ID,
});
const known = new Set<ArtifactId>();

/**
 * Waits for the background work of the last call: deferred tasks and each known artifact's Space calls (a publish
 * settles again once its id is known).
 */
async function settle(): Promise<void> {
  while (deps.deferred.length > 0) await Promise.allSettled(deps.deferred.splice(0));
  for (const id of known) await whenSpaceSynced(id);
}

type Answer = { text: string; isError: boolean; json: Record<string, unknown> };

/** One exchange as its answer file holds it: the exchange, then the decoded text. */
function render(title: string, sent: Sent, res: { status: number; headers: Headers }, body: string, text: string): string {
  return `${exchange(title, sent, res, body)}--- the text, decoded\n${text}\n`;
}

/** The R2 writes since the last call, under the call's title. */
async function logR2(group: Group, title: string): Promise<void> {
  const lines = (await r2.take()).sort();
  if (lines.length > 0) r2Log.push(`=== ${group}: ${title}\n${lines.join("\n")}\n`);
}

/** One tools/call as `jwt`, one second after the last; its exchange goes into the answer file of `group`. */
async function call(jwt: string, group: Group, title: string, tool: string, args: Record<string, unknown>): Promise<Answer> {
  now += 1000;
  const { request, sent } = mcpRequest(MCP_URL, jwt, "2025-06-18", "tools/call", { name: tool, arguments: args });
  const res = await handleAccessGate(request, ACCESS_ENV, deps);
  const body = await res.text();
  await settle();
  await logR2(group, title);
  const { text, isError } = toolText(body);
  raws.push({ group, title, sent, status: res.status, headers: res.headers, body, text, isError });
  const list = answers.get(group) ?? [];
  list.push(render(title, sent, res, body, text));
  answers.set(group, list);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text.split("\n")[0] ?? "") as Record<string, unknown>;
  } catch {
    // An SDK error text is not JSON.
  }
  return { text, isError, json };
}

/** A raw JSON-RPC exchange (no tool answer to decode): an unknown tool, a protocol error. */
async function raw(jwt: string, title: string, params: Record<string, unknown>): Promise<void> {
  now += 1000;
  const { request, sent } = mcpRequest(MCP_URL, jwt, "2025-06-18", "tools/call", params);
  const res = await handleAccessGate(request, ACCESS_ENV, deps);
  const body = await res.text();
  await settle();
  await logR2("errors", title);
  const list = answers.get("errors") ?? [];
  list.push(`${exchange(title, sent, res, body)}\n`);
  answers.set("errors", list);
}

function must(a: Answer, what: string): Record<string, unknown> {
  if (a.isError) throw new Error(`${what} failed: ${a.text}`);
  return a.json;
}

async function session(me: string, editor: string): Promise<void> {
  // Three artifacts: A (the one most calls use, with a data link for Alice), B (edited by replace) and C (trashed).
  const pa = must(
    await call(me, "kartka_publish", "a page, its files and one data link", "kartka_publish", {
      title: "Groceries",
      files: [
        { path: "index.html", text: INDEX_A },
        { path: "app.js", text: APP_A },
        { path: "img/dot.png", base64: PNG_B64 },
      ],
      links: [{ person: "Alice", level: "data" }],
    }),
    "publish A",
  );
  const a = pa["id"] as ArtifactId;
  known.add(a);
  await settle();
  const alice = (pa["links"] as { link_id: LinkId; url: string }[])[0];
  if (alice === undefined) throw new Error("no link for Alice");
  opens.link = alice.link_id;
  const b = must(await call(me, "kartka_publish", "a one-file page", "kartka_publish", { title: "Notes", files: [{ path: "index.html", text: INDEX_B }] }), "publish B")[
    "id"
  ] as ArtifactId;
  known.add(b);
  await settle();
  opens.follow.card = b;
  const c = must(await call(me, "kartka_publish", "a page to trash", "kartka_publish", { title: "Old draft", files: [{ path: "index.html", text: INDEX_C }] }), "publish C")[
    "id"
  ] as ArtifactId;
  known.add(c);
  await settle();

  must(
    await call(me, "kartka_edit", "one replacement in index.html", "kartka_edit", {
      ref: a,
      base_version: 1,
      edits: [{ old: "Tick what you bought.", new: "Tick what you bought today." }],
    }),
    "edit A",
  );
  must(
    await call(me, "kartka_edit", "replace: true, a new title", "kartka_edit", {
      ref: b,
      base_version: 1,
      replace: true,
      title: "Notes, v2",
      files: [{ path: "index.html", text: INDEX_B2 }],
    }),
    "replace B",
  );

  must(await call(me, "kartka_read", "the outline (only ref)", "kartka_read", { ref: a }), "outline");
  must(await call(me, "kartka_read", "a file's text", "kartka_read", { ref: a, path: "index.html" }), "read");
  must(await call(me, "kartka_read", "find", "kartka_read", { ref: a, find: "Bread" }), "find");
  must(await call(me, "kartka_read", "known_version still current", "kartka_read", { ref: a, path: "index.html", known_version: 2 }), "known");
  must(await call(me, "kartka_read", "a binary file", "kartka_read", { ref: a, path: "img/dot.png" }), "binary");
  must(await call(me, "kartka_read", "through Alice's link", "kartka_read", { ref: alice.url, path: "app.js" }), "link read");

  must(
    await call(me, "kartka_upload", "one photo, bound to A", "kartka_upload", {
      ref: a,
      files: [{ path: "photos/cat.jpg", size: 123456, sha256: "ab".repeat(32), type: "image/jpeg" }],
    }),
    "upload",
  );

  must(await call(me, "link_create", "a view link that expires", "link_create", { ref: a, person: "Carol", level: "view", expires_in: 3600 }), "link Carol");
  const dan = must(await call(me, "link_create", "a data link", "link_create", { ref: a, person: "Dan", level: "data" }), "link Dan");
  const eve = must(await call(me, "link_create", "a link that expires in a minute", "link_create", { ref: a, person: "Eve", level: "view", expires_in: 60 }), "link Eve");
  must(await call(me, "link_revoke", "Dan's link", "link_revoke", { ref: a, link_id: dan["link_id"] }), "revoke");
  must(await call(me, "link_list", "every link and the members", "link_list", { ref: a }), "link_list");

  const w1 = must(
    await call(me, "data_write", "two new documents, with a writeId", "data_write", {
      ref: a,
      ops: [
        { op: "set", path: "tasks/t1", data: { title: "Milk", done: false }, ifVersion: 0 },
        { op: "set", path: "tasks/t2", data: { title: "Bread", done: true } },
      ],
      writeId: "golden01.1",
    }),
    "write",
  );
  must(
    await call(me, "data_write", "the same writeId again (a replay)", "data_write", {
      ref: a,
      ops: [
        { op: "set", path: "tasks/t1", data: { title: "Milk", done: false }, ifVersion: 0 },
        { op: "set", path: "tasks/t2", data: { title: "Bread", done: true } },
      ],
      writeId: "golden01.1",
    }),
    "replay",
  );
  must(
    await call(me, "data_write", "an update through Alice's data link", "data_write", {
      ref: alice.url,
      ops: [{ op: "update", path: "tasks/t1", data: { done: true }, ifVersion: 1 }],
    }),
    "link write",
  );
  must(await call(me, "data_get", "one document", "data_get", { ref: a, path: "tasks/t1" }), "get");
  must(await call(me, "data_get", "a document that does not exist", "data_get", { ref: a, path: "tasks/none" }), "get none");
  must(await call(me, "data_query", "the collections (only ref)", "data_query", { ref: a }), "collections");
  must(
    await call(me, "data_query", "where and orderBy", "data_query", {
      ref: a,
      collection: "tasks",
      where: [{ field: "done", op: "==", value: true }],
      orderBy: { field: "title", dir: "asc" },
    }),
    "query",
  );
  must(await call(me, "data_query", "a page of one, with a cursor", "data_query", { ref: a, collection: "tasks", limit: 1 }), "page");
  must(await call(me, "data_query", "since: the changes after a seq", "data_query", { ref: a, collection: "tasks", since: w1["seq"] }), "since");

  // Two uploaded files: one by the caller (no `by`), one by Alice through her link.
  now += 1000;
  const stub = deps.artifact(a);
  const f1 = await stub.recordFile({ kind: "member", email: ME }, { id: "goldenfile000001" as FileId, name: "receipt.webp", type: "image/webp", size: 2048 });
  now += 1000;
  const f2 = await stub.recordFile({ kind: "link", linkId: alice.link_id }, { id: "goldenfile000002" as FileId, name: "list.pdf", type: "application/pdf", size: 4096 });
  if (!f1.ok || !f2.ok) throw new Error("recordFile failed");
  must(await call(me, "files_list", "two files", "files_list", { ref: a }), "files_list");

  must(await call(me, "member", "add an editor", "member", { ref: a, email: " Editor@Example.com " }), "add");
  must(await call(me, "member", "the same editor again", "member", { ref: a, email: EDITOR }), "again");

  must(await call(me, "link_log", "the summary since a time", "link_log", { ref: a, since: "2035-03-01T00:00:00Z" }), "log");
  must(await call(me, "link_log", "events, a page of two", "link_log", { ref: a, events: true, limit: 2, since: Date.UTC(2035, 2, 1) }), "events");

  must(await call(me, "kartka_show", "by id", "kartka_show", { ref: a }), "show");
  must(await call(me, "kartka_show", "by Alice's link", "kartka_show", { ref: alice.url }), "show link");
  must(await call(me, "viewer_open", "by id", "viewer_open", { ref: a }), "viewer");
  must(await call(me, "viewer_open", "by Alice's link", "viewer_open", { ref: alice.url }), "viewer link");

  // Refusals: each code the session can reach, and two the SDK answers itself.
  const err = (title: string, tool: string, args: Record<string, unknown>, who = me) => call(who, "errors", title, tool, args);
  await err("not_found: an id that does not exist", "kartka_read", { ref: "zzzzzzzzzzzz" });
  await err("invalid: a ref that is no id or URL", "kartka_read", { ref: "not a ref" });
  await err("invalid: kartka_publish with a ref", "kartka_publish", { ref: a, title: "x", files: [{ path: "index.html", text: "x" }] });
  await err("conflict: a stale base_version", "kartka_edit", { ref: a, base_version: 1, edits: [{ old: "Groceries", new: "Food" }] });
  await err("conflict: a stale ifVersion, with the current document", "data_write", { ref: a, ops: [{ op: "update", path: "tasks/t1", data: { done: false }, ifVersion: 1 }] });
  await err("not_found: update of a document that does not exist", "data_write", { ref: a, ops: [{ op: "update", path: "tasks/none", data: { a: 1 } }] });
  await err("conflict: ifVersion on a document that does not exist (current null)", "data_write", {
    ref: a,
    ops: [{ op: "update", path: "tasks/none", data: { a: 1 }, ifVersion: 1 }],
  });
  await err("invalid: a document path by id alone", "data_write", { ref: a, ops: [{ op: "set", path: "t1", data: {} }] });
  await err("forbidden: an editor trashes", "kartka_trash", { ref: a }, editor);
  await err("revoked: Dan's link, asked by a member", "data_get", { ref: dan["url"], path: "tasks/t1" });
  now += 120_000;
  await err("expired: Eve's link after its minute", "data_get", { ref: eve["url"], path: "tasks/t1" });
  await err("unsupported_media: a HEIC upload", "kartka_upload", { files: [{ path: "a.heic", size: 10, sha256: "cd".repeat(32) }] });
  await err("too_large: an upload over the cap", "kartka_upload", { files: [{ path: "big.html", size: 50 * 1024 * 1024, sha256: "cd".repeat(32) }] });
  await err("invalid: a link_id of the wrong shape", "link_revoke", { ref: a, link_id: "x" });
  await err("invalid: a cursor that was not given", "kartka_list", { cursor: "bm90IGEgY3Vyc29y" });
  await err("invalid: the SDK's schema check (no ref)", "kartka_read", {});
  await raw(me, "an unknown tool", { name: "no_such_tool", arguments: {} });

  // The trash last (decision: no alarm from it can fire before the run ends; T0 is in the future).
  must(await call(me, "kartka_trash", "trash C", "kartka_trash", { ref: c }), "trash");
  await err("trashed: kartka_show of a trashed artifact", "kartka_show", { ref: c });
  must(await call(me, "kartka_list", "mine and shared with me", "kartka_list", {}), "list");
  must(await call(me, "kartka_list", "only the trash", "kartka_list", { trashed: true }), "list trash");
  must(await call(me, "kartka_list", "a title query", "kartka_list", { query: "note" }), "list query");
  must(await call(editor, "kartka_list", "an editor's list (role editor)", "kartka_list", {}), "list editor");
  must(await call(me, "kartka_trash", "restore C", "kartka_trash", { ref: c, restore: true }), "restore");
}

beforeAll(async () => {
  const me = await signAccess(ME);
  const editor = await signAccess(EDITOR);
  ArtifactDO.clock = () => now;
  restoreRandom = seedRandom(SEED);
  try {
    await session(me, editor);
  } catch (e) {
    failure = e;
  } finally {
    restoreRandom();
    ArtifactDO.clock = () => Date.now();
  }
}, 60_000);

afterAll(() => {
  ArtifactDO.clock = () => Date.now();
});

describe("MCP goldens: one answer of every tool", () => {
  it("the session ran to the end", () => {
    expect(failure).toBeNull();
    expect([...answers.keys()].sort()).toEqual([...GROUPS].sort());
  });

  for (const group of GROUPS) {
    it(group, async () => {
      await golden(`answers/${group}.txt`, (answers.get(group) ?? []).join("\n"));
    });
  }

  it("the opens queries link_log sent", async () => {
    await golden("answers/link_log.sql.json", `${JSON.stringify(sql, null, 2)}\n`);
  });

  it("every R2 put and delete of the session: key, body size and sha256, httpMetadata, customMetadata", async () => {
    await golden("answers/r2.txt", r2Log.join("\n"));
  });

  it("every answer is within its cap (24 KiB, an error 10,000 B)", () => {
    expect(raws.length).toBeGreaterThan(50);
    const over = raws.filter((r) => utf8Bytes(r.text) > (r.isError ? MCP_ERROR_MAX_BYTES : MCP_RESULT_MAX_BYTES)).map((r) => r.title);
    expect(over).toEqual([]);
  });

  it.skipIf(WRITE)("the goldens bite: kartka_show with one header, two keys or one byte changed fails its compare", async () => {
    const group = "kartka_show";
    const mine = raws.filter((r) => r.group === group);
    const file = (change: (r: Raw) => string, at: number) => portable(mine.map((r, i) => (i === at ? change(r) : render(r.title, r.sent, r, r.body, r.text))).join("\n"));
    const plain = (r: Raw) => render(r.title, r.sent, r, r.body, r.text);
    // The answer's own text with two keys swapped, in its envelope again (the decoded text shows it too).
    const swapped = (r: Raw) => {
      const text = swapJsonKeys(r.text);
      const msg = JSON.parse(/^event: message\ndata: (.*)\n\n$/.exec(r.body)?.[1] ?? "") as { result: { content: { text: string }[] } };
      const c = msg.result.content[0];
      if (c === undefined) throw new Error("no text block");
      c.text = text;
      return render(r.title, r.sent, r, `event: message\ndata: ${JSON.stringify(msg)}\n\n`, text);
    };
    expectBites(`answers/${group}.txt`, await stored(`answers/${group}.txt`), file(plain, -1), {
      "a header": file((r) => render(r.title, r.sent, { status: r.status, headers: flipHeader(r.headers, "content-type") }, r.body, r.text), 0),
      "two keys swapped": file(swapped, 0),
      "one byte": file((r) => render(r.title, r.sent, r, flipByte(r.body), r.text), 1),
    });
  });

  it("no golden file is left that no test makes", async () => {
    noStrays("answers", import.meta.glob("./files/**/*"));
  });
});

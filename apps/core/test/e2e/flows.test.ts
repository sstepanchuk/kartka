// End to end through the one Worker (decision Q93): MCP and the shell's code routes on the domain, agent content and
// the image proxy on u.<domain>, all through its fetch handler, routed by Host like the edge does. Every token and
// URL comes from a server response, as a real agent and browser would get them; the only thing the test signs is
// the Cloudflare Access assertion, with a key whose JWKS the Worker fetches like production.

import RT_SOURCE, { RT_VERSION } from "../../src/generated/rt.gen.ts";
import VIEWER_HTML, { VIEWER_VERSION } from "../../src/generated/viewer.gen.ts";
import { mintViewToken, verifyViewToken } from "../../src/tokens/mac.ts";
import { nowSec } from "../../src/lib/time.ts";
import { VIEW_TTL_S } from "@kartka/proto/address";
import {
  DELETE_FIELD,
  WRITES_PER_SECOND_MAX,
  type JsonObject,
  type JsonValue,
  type PatchObject,
  type WriteOp,
} from "@kartka/proto/data";
import { applyOp, coalesce } from "@kartka/proto/query";
import { AnswerPacer, newWriteClient, WS_CLOSE } from "@kartka/proto/ws";
import { SOCKET_RATE } from "@kartka/proto/pacing";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { encodeFileName, FILE_NAME_HEADER } from "@kartka/proto/files";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { assetPrefix } from "../../src/contracts/r2-keys.ts";
import { chatSrcdoc } from "@kartka/proto/html";
import { signAccess } from "../support/access.ts";
import { McpClient } from "../support/mcp.ts";
import { revOf } from "../support/seed.ts";
import { whenSpaceSynced } from "../support/sync.ts";
import { IMAGE_MAP_ATTR, imageProxyUrl, parseImageMap } from "@kartka/proto/images";

/** The Worker's fetch handler as the edge calls it: every host, routed by Host (src/index.ts). */
const worker = {
  fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    exports.default.fetch(new Request(input, init)),
};

const MCP = ORIGIN.shell;
const SHELL = ORIGIN.shell;
const OWNER = "Owner@Example.com";
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

// ---------------------------------------------------------------------------------------------------------
// MCP through the Worker (support/mcp.ts), with this suite's own checks on each tool answer

type Json = Record<string, unknown>;

/** One JSON-RPC request to /mcp as the Access-authenticated `jwt`; its `result`. */
function rpc(jwt: string, method: string, params: Json): Promise<Json> {
  return new McpClient(jwt).result(method, params);
}

async function tool(jwt: string, name: string, args: Json): Promise<{ isError: boolean; body: Json }> {
  const result = (await rpc(jwt, "tools/call", { name, arguments: args })) as {
    isError?: boolean;
    structuredContent?: Json;
    content?: { text: string }[];
  };
  // One text block, no structuredContent (ARCHITECTURE 7: no tool declares an outputSchema).
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  const body = JSON.parse(result.content?.[0]?.text ?? "null") as Json;
  return { isError: result.isError === true, body };
}

async function ok(jwt: string, name: string, args: Json): Promise<Json> {
  const r = await tool(jwt, name, args);
  if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.body)}`);
  return r.body;
}

// ---------------------------------------------------------------------------------------------------------
// Sockets through the shell host's /ws, with every message queued so none is missed between awaits

class Sock {
  readonly messages: Json[] = [];
  closed: { code: number } | null = null;
  private waiters: (() => void)[] = [];

  readonly ws: WebSocket;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (e) => {
      this.messages.push(JSON.parse(String(e.data)) as Json);
      this.wake();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code };
      this.wake();
    });
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  send(msg: Json): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** The first queued message of type `t` (removed from the queue), waiting up to 5 s. */
  async next(t: string): Promise<Json> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const i = this.messages.findIndex((m) => m["t"] === t);
      if (i >= 0) return this.messages.splice(i, 1)[0]!;
      if (this.closed) throw new Error(`socket closed (${this.closed.code}) while waiting for ${t}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${t}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  /** Resolves on the next message or close, or after `ms`. */
  wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      setTimeout(resolve, ms);
    });
  }

  async waitClosed(): Promise<number> {
    const deadline = Date.now() + 5000;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error("timed out waiting for close");
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
    return this.closed.code;
  }
}

async function openSocket(id: string, token: string): Promise<{ res: Response; sock: Sock }> {
  const res = await exports.default.fetch(
    new Request(`${SHELL}/ws/${id}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${token}` },
    }),
  );
  if (!res.webSocket) throw new Error(`no socket (HTTP ${res.status})`);
  return { res, sock: new Sock(res.webSocket) };
}

/** `https://<shell host>/<id>/<token>/` -> its id and token. */
function splitShellUrl(url: string): { id: string; token: string } {
  const m = new RegExp(`^${RegExp.escape(ORIGIN.shell)}/([^/]+)/([^/]+)/$`).exec(url);
  if (!m) throw new Error(`not a shell URL: ${url}`);
  return { id: m[1]!, token: m[2]! };
}

/** The shell page's own token request on `/open/<id>` (decision 118), as the shell sends it from its origin. */
async function ownerToken(id: string, jwt: string): Promise<string> {
  const res = await worker.fetch(`${MCP}/open/${id}`, {
    headers: { "Cf-Access-Jwt-Assertion": jwt, "Kartka-Request": "owner-token", "Sec-Fetch-Site": "same-origin" },
    redirect: "manual",
  });
  if (res.status !== 200) throw new Error(`no owner token (HTTP ${res.status})`);
  return String(((await res.json()) as Record<string, unknown>)["token"]);
}

function headersOf(res: Response, names: string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((n) => [n, res.headers.get(n)]));
}

// ---------------------------------------------------------------------------------------------------------
// Expected headers, typed out from ARCHITECTURE 10.1 (not imported from edge/headers.ts, so a drift in code fails)

const AGENT_HTML_CSP =
  "sandbox allow-scripts allow-forms; " +
  "default-src 'none'; " +
  `script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${ORIGIN.content}; ` +
  `style-src 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${ORIGIN.content}; ` +
  `font-src https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${ORIGIN.content} data:; ` +
  `img-src ${ORIGIN.content} data: blob:; ` +
  `media-src ${ORIGIN.content} data: blob:; ` +
  `connect-src ${ORIGIN.content}; ` +
  "frame-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'none'; " +
  `frame-ancestors ${ORIGIN.shell}`;

const AGENT_HTML_HEADERS = {
  "content-security-policy": AGENT_HTML_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "access-control-allow-origin": "*",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const FILES_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "cross-origin",
  "access-control-allow-origin": "*",
};

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Shopping</title><link rel="stylesheet" href="style.css"></head>
<body><ul id="list"></ul><script src="app.js"></script></body>
</html>`;
const APP_JS = `const db = await kartka.use("db");\ndb.collection("tasks").onSnapshot(() => {});\n`;
const STYLE = "body { font-family: system-ui; }\n";
/** 1x1 PNG, 68 bytes, valid CRCs (the one in scripts/smoke/smoke.ts): a cut-off PNG would not pass a media check. */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

// ---------------------------------------------------------------------------------------------------------

describe("end to end: MCP publish -> link -> sockets -> data -> u.kartka -> upload -> revoke", () => {
  it("runs the whole flow across the shell host, /mcp and the content host", async () => {
    const jwt = await signAccess(OWNER);

    // 1. Publish through MCP (Access JWT verified against the JWKS the Worker fetches).
    const published = await ok(jwt, "kartka_publish", {
      title: "Shopping",
      files: [
        { path: "index.html", text: PAGE },
        { path: "app.js", text: APP_JS },
        { path: "style.css", text: STYLE },
      ],
    });
    const id = String(published["id"]);
    expect(published).toMatchObject({ title: "Shopping", version: 1, open_url: `${MCP}/shopping-${id}` });
    await whenSpaceSynced(id);
    expect(await ok(jwt, "kartka_list", {})).toMatchObject({ artifacts: [{ id, title: "Shopping" }] });

    // 2. A data-level link for a person.
    const link = await ok(jwt, "link_create", { ref: id, person: "Alice", level: "data" });
    expect(link).toEqual({ link_id: expect.any(String), person: "Alice", level: "data", url: expect.any(String) });
    const { token } = splitShellUrl(String(link["url"]));
    expect(splitShellUrl(String(link["url"])).id).toBe(id);

    // 3. Two sockets with the link token; both get welcome.
    const a = await openSocket(id, token);
    expect(a.res.status).toBe(101);
    expect(a.res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
    const b = await openSocket(id, token);
    a.sock.send({ t: "hello" });
    b.sock.send({ t: "hello" });
    const welcome = await a.sock.next("welcome");
    expect(welcome).toMatchObject({ level: "data", person: "Alice", version: 1, docs: [] });
    expect(await b.sock.next("welcome")).toMatchObject({ level: "data", person: "Alice" });
    const ct = String(welcome["ct"]);
    const rev = String(welcome["rev"]);
    expect(rev).toBe(await revOf(id));
    expect(Number(welcome["ctExp"])).toBeGreaterThan(Date.now() + 23 * 3600_000);

    // 4. A write on socket A: ack to A, changes to B only.
    a.sock.send({ t: "write", rid: 1, ops: [{ op: "set", path: "tasks/t1", data: { title: "Bread", done: false } }] });
    const ack = await a.sock.next("ack");
    expect(ack).toMatchObject({ rid: 1, results: [{ path: "tasks/t1", v: 1 }] });
    const seq = Number((ack["results"] as Json[])[0]!["seq"]);
    const changes = await b.sock.next("changes");
    expect(changes).toMatchObject({ seq, docs: [{ path: "tasks/t1", data: { title: "Bread", done: false }, v: 1 }] });
    expect(a.sock.messages.filter((m) => m["t"] === "changes")).toEqual([]);

    // 5. The agent sees it through MCP, by id (as a member) and by the person's link (at the link's level).
    const q = await ok(jwt, "data_query", { ref: id, collection: "tasks" });
    // A document is {id, v, data}: its path is the collection plus the id (7.1).
    expect(q).toEqual({
      id,
      collection: "tasks",
      seq,
      docs: [{ id: "t1", v: 1, data: { title: "Bread", done: false } }],
    });
    const byLink = await ok(jwt, "data_query", { ref: String(link["url"]), collection: "tasks", since: 0 });
    expect(byLink).toMatchObject({ docs: [{ id: "t1" }] });

    // 6. ...and through data.json on the shell host, with no-store.
    const dj = await exports.default.fetch(new Request(`${SHELL}/${id}/${token}/data.json`));
    expect(dj.status).toBe(200);
    expect(headersOf(dj, ["cache-control", "referrer-policy", "x-robots-tag"])).toEqual({
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "none",
    });
    expect(await dj.json()).toMatchObject({
      id,
      level: "data",
      docs: [{ path: "tasks/t1", data: { title: "Bread" } }],
    });

    // 7. The agent's write reaches both sockets.
    const mw = await ok(jwt, "data_write", {
      ref: id,
      ops: [{ op: "update", path: "tasks/t1", data: { done: true }, ifVersion: 1 }],
    });
    expect(mw).toMatchObject({ versions: [2] });
    expect(await a.sock.next("changes")).toMatchObject({
      docs: [{ path: "tasks/t1", data: { title: "Bread", done: true }, v: 2 }],
    });
    expect(await b.sock.next("changes")).toMatchObject({ docs: [{ path: "tasks/t1", v: 2 }] });

    // 8. u.kartka serves the page with the content token from welcome: rt inlined first in <head>, 10.1 headers.
    const frameUrl = `${ORIGIN.content}/${id}/${ct}/${rev}/index.html`;
    const html = await worker.fetch(frameUrl);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headersOf(html, Object.keys(AGENT_HTML_HEADERS))).toEqual(AGENT_HTML_HEADERS);
    expect(html.headers.get("set-cookie")).toBeNull();
    const body = await html.text();
    const head = '<!doctype html>\n<html lang="en">\n<head>';
    expect(body.startsWith(`${head}<script>${RT_SOURCE}</script><meta charset="utf-8">`)).toBe(true);
    expect(body.split("<script>").length - 1).toBe(1);
    expect(RT_VERSION).toMatch(/^[0-9a-f]{16}$/);
    // Relative URLs in the page resolve under the same <id>/<ct>/<rev>/ prefix.
    const js = await worker.fetch(new URL("app.js", frameUrl));
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(headersOf(js, Object.keys(FILES_HEADERS))).toEqual(FILES_HEADERS);
    expect(await js.text()).toBe(APP_JS);
    // A wrong token on u.kartka is the uniform 404.
    const forged = await worker.fetch(
      `${ORIGIN.content}/${id}/${ct.slice(0, -2)}${ct.endsWith("AA") ? "BB" : "AA"}/${rev}/index.html`,
    );
    expect(forged.status).toBe(404);
    await forged.body?.cancel();

    // 9. Upload through /api with the link token, then fetch it from u.kartka and see it in files_list.
    // The name stays Cyrillic on purpose: the encoded header must give back the same non-ASCII name.
    const up = await exports.default.fetch(
      new Request(`${SHELL}/api/${id}/files`, {
        method: "POST",
        body: PNG,
        headers: {
          Authorization: `Bearer ${token}`,
          [FILE_NAME_HEADER]: encodeFileName("фото.png"),
          "Content-Type": "text/html",
        },
      }),
    );
    expect(up.status).toBe(200);
    const uploaded = await up.json<{ id: string; url: string }>();
    expect(uploaded.url).toMatch(new RegExp(`^${RegExp.escape(ORIGIN.content)}/${id}/[^/]+/${rev}/_f/${uploaded.id}$`));
    const file = await worker.fetch(uploaded.url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(headersOf(file, Object.keys(FILES_HEADERS))).toEqual(FILES_HEADERS);
    expect(file.headers.get("content-disposition")).toBeNull();
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
    const listed = await ok(jwt, "files_list", { ref: id });
    // Alice uploaded it, not the caller, so by names her (7.1).
    expect(listed).toMatchObject({
      files: [{ id: uploaded.id, name: "фото.png", type: "image/png", size: PNG.byteLength, by: "Alice" }],
    });

    // 9b. Republish: both sockets get reload with a token for the new rev. Only that token opens the new rev, it
    // never opens the old one, and uploads stay readable under it.
    const edited = await ok(jwt, "kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "<title>Shopping</title>", new: "<title>Shopping 2</title>" }],
    });
    expect(edited).toMatchObject({ id, version: 2 });
    const reload = await a.sock.next("reload");
    const rev2 = String(reload["rev"]);
    expect(rev2).not.toBe(rev);
    expect(rev2).toBe(await revOf(id));
    expect(reload).toMatchObject({ version: 2, rev: rev2 });
    expect(await b.sock.next("reload")).toMatchObject({ rev: rev2, ct: reload["ct"] });
    const ct2 = String(reload["ct"]);
    expect(Number(reload["ctExp"])).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const frame2 = await worker.fetch(`${ORIGIN.content}/${id}/${ct2}/${rev2}/index.html`);
    expect(frame2.status).toBe(200);
    expect(await frame2.text()).toContain("<title>Shopping 2</title>");
    for (const url of [
      `${ORIGIN.content}/${id}/${ct}/${rev2}/index.html`,
      `${ORIGIN.content}/${id}/${ct2}/${rev}/index.html`,
    ]) {
      const wrong = await worker.fetch(url);
      expect(wrong.status, url).toBe(404);
      await wrong.body?.cancel();
    }
    const file2 = await worker.fetch(`${ORIGIN.content}/${id}/${ct2}/${rev2}/_f/${uploaded.id}`);
    expect(new Uint8Array(await file2.arrayBuffer())).toEqual(PNG);
    const listed2 = await ok(jwt, "files_list", { ref: id });
    // One URL base for every file: url_base + id (7.1).
    expect(`${String(listed2["url_base"])}${String((listed2["files"] as Json[])[0]!["id"])}`).toContain(
      `/${rev2}/_f/${uploaded.id}`,
    );

    // 10. The owner's browser sign-in (decisions 118, 128): /open sends the member to the signed-in address, which
    // serves the shell page with no token in it; the page's own token request on /open gets an owner token that opens
    // a socket.
    const open = await worker.fetch(`${MCP}/open/${id}?at=week-2`, {
      headers: { "Cf-Access-Jwt-Assertion": jwt },
      redirect: "manual",
    });
    expect(open.status).toBe(302);
    expect(open.headers.get("Location")).toBe(`${MCP}/shopping-${id}/week-2`);
    const page = await worker.fetch(open.headers.get("Location")!, { redirect: "manual" });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/shell.js");
    const o = await openSocket(id, await ownerToken(id, jwt));
    o.sock.send({ t: "hello", since: seq });
    expect(await o.sock.next("welcome")).toMatchObject({ level: "owner", person: "owner" });
    o.sock.ws.close(1000);

    // 11. Revoke: both sockets get bye and close 4000; a new socket, data.json, uploads and the MCP link ref fail.
    // The person's link learns no reason (decision 119); the owner, a member, hears it through MCP.
    expect(await ok(jwt, "link_revoke", { ref: id, link_id: link["link_id"] })).toMatchObject({ person: "Alice" });
    for (const s of [a.sock, b.sock]) {
      expect(await s.next("bye")).toEqual({ t: "bye", reason: "revoked" });
      expect(await s.waitClosed()).toBe(4000);
    }
    const c = await openSocket(id, token);
    c.sock.send({ t: "hello" });
    expect(await c.sock.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await c.sock.waitClosed()).toBe(4000);

    const gone = await exports.default.fetch(new Request(`${SHELL}/${id}/${token}/data.json`));
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "not_found" });
    const refused = await exports.default.fetch(
      new Request(`${SHELL}/api/${id}/files`, {
        method: "POST",
        body: PNG,
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: "not_found" });
    expect(await tool(jwt, "data_query", { ref: String(link["url"]), collection: "tasks" })).toMatchObject({
      isError: true,
      body: { error: "revoked" },
    });
    // A dead link has no url and says why (7.1).
    const dead = ((await ok(jwt, "link_list", { ref: id }))["links"] as Json[])[0];
    expect(dead).toMatchObject({ revoked_at: expect.any(String) });
    expect(dead).not.toHaveProperty("url");

    // A garbage link token ends at once as a dead link does (decision 119): the Worker's own 101, `bye revoked` and
    // 4000, with no DO touched (HMAC check). The new tail must differ from the real one, or about 1 run in 256 sends
    // the valid token (the last MAC character has only 4 values).
    const forgedTail = token.endsWith("AA") ? "BB" : "AA";
    const junk = await openSocket(id, `${token.slice(0, -2)}${forgedTail}`);
    expect(await junk.sock.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await junk.sock.waitClosed()).toBe(4000);

    // By design (ARCHITECTURE 4.3) a content token outlives revocation for up to 24 hours: HTML and files only.
    const still = await worker.fetch(`${ORIGIN.content}/${id}/${ct2}/${rev2}/index.html`);
    expect(still.status).toBe(200);
    await still.body?.cancel();
  });

  it("members by email: added, signed in, leaves, added again and removed by the author", async () => {
    const a = await signAccess(OWNER);
    const b = await signAccess("Editor@Example.com");
    const id = String(
      (await ok(a, "kartka_publish", { title: "Together", files: [{ path: "index.html", text: PAGE }] }))["id"],
    );
    const signIn = (jwt: string): Promise<Response> =>
      worker.fetch(`${MCP}/open/${id}`, { headers: { "Cf-Access-Jwt-Assertion": jwt }, redirect: "manual" });
    /** B's browser: /open, then a socket with the owner token of the page's token request, past welcome. */
    const bSocket = async (): Promise<Sock> => {
      const open = await signIn(b);
      expect(open.status).toBe(302);
      expect(open.headers.get("Location")).toBe(`${MCP}/together-${id}`);
      await open.body?.cancel();
      const s = (await openSocket(id, await ownerToken(id, b))).sock;
      s.send({ t: "hello" });
      expect(await s.next("welcome")).toMatchObject({ level: "owner", person: "editor" });
      return s;
    };
    // Space rows change in the background (decision 81): wait for them before kartka_list.
    const listed = async (jwt: string): Promise<string[]> => {
      await whenSpaceSynced(id);
      return ((await ok(jwt, "kartka_list", {}))["artifacts"] as Json[]).map((x) => String(x["id"]));
    };

    // 1-2. A adds B; B signs in and opens a socket; the artifact is in B's kartka_list.
    expect(await ok(a, "member", { ref: id, email: "editor@example.com" })).toMatchObject({ added: true });
    expect(await listed(b)).toContain(id);
    const s1 = await bSocket();

    // 3-4. B leaves: B's socket gets bye revoked and 4000; /open is 404 and kartka_list no longer has it.
    expect(await ok(b, "member", { ref: id, email: "editor@example.com", remove: true })).toEqual({
      id,
      email: "editor@example.com",
      removed: true,
      left: true,
    });
    expect(await s1.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await s1.waitClosed()).toBe(4000);
    const denied = await signIn(b);
    expect(denied.status).toBe(404);
    await denied.body?.cancel();
    expect(await listed(b)).not.toContain(id);

    // 5. A adds B again, then removes B: B's new socket gets bye revoked.
    await ok(a, "member", { ref: id, email: "editor@example.com" });
    const s2 = await bSocket();
    expect(await ok(a, "member", { ref: id, email: "editor@example.com", remove: true })).toMatchObject({
      removed: true,
      members: [{ role: "author" }],
    });
    expect(await s2.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await s2.waitClosed()).toBe(4000);
    expect(await listed(b)).not.toContain(id);
  });

  it("refuses MCP without a valid Access assertion before any DO", async () => {
    const res = await worker.fetch(`${MCP}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    await res.body?.cancel();
    const forged = (await signAccess(OWNER)).replace(/\.[^.]+$/, ".AAAA");
    const bad = await worker.fetch(`${MCP}/mcp`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": forged } });
    expect(bad.status).toBe(401);
    await bad.body?.cancel();
  });
});

// ---------------------------------------------------------------------------------------------------------
// M4: the chat card (ARCHITECTURE 4.7, 7, 8, 9.7). What the viewer does inside Claude, done by hand: read the card
// tool's result, call viewer_open with the ref the result names, open /ws with the session, fetch the page from
// u.kartka from a card origin. The viewer's own logic is covered under happy-dom (test/dom/viewer*.test.ts).

/** A card's origin in Claude (P6): a different hash per mount and app. */
const CARD_ORIGIN = "https://0123456789abcdef0123456789abcdef.claudemcpcontent.com";
const VIEWER = "ui://kartka/viewer-v1";
/** Typed out from ARCHITECTURE 9.7, not imported from core, so a drift in code fails. */
const CARD_META = { ui: { visibility: ["model"], resourceUri: VIEWER }, "ui/resourceUri": VIEWER };

async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A view socket past welcome, as the card opens it: `kartka.v1` plus the session, from the card's origin. */
async function cardSocket(id: string, session: string): Promise<{ sock: Sock; welcome: Json }> {
  const res = await exports.default.fetch(
    new Request(`${SHELL}/ws/${id}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${session}`, Origin: CARD_ORIGIN },
    }),
  );
  expect(res.status).toBe(101);
  expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
  if (!res.webSocket) throw new Error("no socket");
  const sock = new Sock(res.webSocket);
  sock.send({ t: "hello" });
  return { sock, welcome: await sock.next("welcome") };
}

async function upgradeStatus(id: string, session: string): Promise<number> {
  const res = await exports.default.fetch(
    new Request(`${SHELL}/ws/${id}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${session}` },
    }),
  );
  if (res.webSocket) {
    res.webSocket.accept();
    res.webSocket.close(1000);
  } else await res.body?.cancel();
  return res.status;
}

describe("end to end: the chat card (M4)", () => {
  it("card tools name the viewer, and resources/read gives the built viewer with its CSP", async () => {
    const jwt = await signAccess(OWNER);
    const tools = (await rpc(jwt, "tools/list", {}))["tools"] as Json[];
    const meta = (name: string): unknown => tools.find((t) => t["name"] === name)?.["_meta"];
    for (const name of ["kartka_publish", "kartka_show"]) expect(meta(name), name).toEqual(CARD_META);
    // No card after an edit (decision 117): the open card follows the new rev through its socket.
    expect(meta("kartka_edit")).toEqual({ ui: { visibility: ["model"] } });
    expect(meta("viewer_open")).toEqual({ ui: { visibility: ["app"] } });

    const read = await rpc(jwt, "resources/read", { uri: VIEWER });
    expect(read["contents"]).toEqual([
      {
        uri: VIEWER,
        mimeType: "text/html;profile=mcp-app",
        text: VIEWER_HTML,
        _meta: {
          ui: {
            csp: {
              connectDomains: [ORIGIN.shell, `wss://${HOST.shell}`, ORIGIN.content],
              resourceDomains: [
                "https://cdnjs.cloudflare.com",
                "https://cdn.jsdelivr.net",
                "https://unpkg.com",
                "https://fonts.googleapis.com",
                "https://fonts.gstatic.com",
                ORIGIN.content,
              ],
            },
            prefersBorder: true,
          },
        },
      },
    ]);
    // The real build, not a placeholder: one document with the bridge in it, and its version is its hash.
    expect(VIEWER_HTML.startsWith("<!doctype html>")).toBe(true);
    expect(VIEWER_HTML.length).toBeGreaterThan(10_000);
    expect(VIEWER_HTML).toContain("ui/initialize");
    expect(VIEWER_HTML).toContain("viewer_open");
    expect(VIEWER_VERSION).toBe((await sha256Hex(VIEWER_HTML)).slice(0, 16));
  });

  it("sessions as the member and by a link open /ws; data flows both ways; reload reaches every card; revoke ends the link's", async () => {
    const jwt = await signAccess(OWNER);

    // 1. kartka_publish: the card's ref is the result's own open_url (9.7 step 2).
    const published = await ok(jwt, "kartka_publish", {
      title: "Card",
      files: [
        { path: "index.html", text: PAGE },
        { path: "app.js", text: APP_JS },
      ],
    });
    const id = String(published["id"]);
    expect(published["open_url"]).toBe(`${MCP}/card-${id}`);

    // 2. viewer_open as the member, twice: two cards of one artifact in the conversation.
    const before = Date.now();
    const m1 = await ok(jwt, "viewer_open", { ref: String(published["open_url"]) });
    expect(m1).toMatchObject({ id, title: "Card", open_url: `${MCP}/card-${id}` });
    expect(String(m1["session"])).toMatch(/^vm/);
    expect(Number(m1["exp"])).toBeGreaterThanOrEqual(before + VIEW_TTL_S * 1000 - 2000);
    expect(Number(m1["exp"])).toBeLessThanOrEqual(Date.now() + VIEW_TTL_S * 1000 + 1000);
    const m2 = await ok(jwt, "viewer_open", { ref: id });

    // 3. A person's link: kartka_show answers with that same link, and its session is the link's (4.7).
    const link = await ok(jwt, "link_create", { ref: id, person: "Alice", level: "data" });
    const linkUrl = String(link["url"]);
    const shown = await ok(jwt, "kartka_show", { ref: linkUrl });
    expect(shown).toEqual({ id, title: "Card", version: 1, open_url: linkUrl });
    const l1 = await ok(jwt, "viewer_open", { ref: String(shown["open_url"]) });
    expect(l1).toMatchObject({ id, open_url: linkUrl });
    // The owner is a member of the card, and still gets the link's own session (decision 119).
    expect(String(l1["session"])).toMatch(/^vl/);

    // 4. The sockets: two member cards, a link card, and the person's ordinary tab.
    const a = await cardSocket(id, String(m1["session"]));
    expect(a.welcome).toMatchObject({ level: "owner", person: "owner", version: 1 });
    const b = await cardSocket(id, String(m2["session"]));
    const c = await cardSocket(id, String(l1["session"]));
    expect(c.welcome).toMatchObject({ level: "data", person: "Alice", version: 1 });
    const tab = await openSocket(id, splitShellUrl(linkUrl).token);
    tab.sock.send({ t: "hello" });
    await tab.sock.next("welcome");

    // 5. Live data both ways: a card's write reaches the other cards and the tab; the agent's write reaches a card.
    c.sock.send({ t: "write", rid: 1, ops: [{ op: "set", path: "tasks/t1", data: { title: "Bread" } }] });
    expect(await c.sock.next("ack")).toMatchObject({ rid: 1, results: [{ path: "tasks/t1", v: 1 }] });
    for (const s of [a.sock, b.sock, tab.sock])
      expect(await s.next("changes")).toMatchObject({ docs: [{ path: "tasks/t1", v: 1 }] });
    await ok(jwt, "data_write", {
      ref: id,
      ops: [{ op: "update", path: "tasks/t1", data: { done: true }, ifVersion: 1 }],
    });
    for (const s of [a.sock, b.sock, c.sock])
      expect(await s.next("changes")).toMatchObject({
        docs: [{ path: "tasks/t1", data: { title: "Bread", done: true }, v: 2 }],
      });

    // 6. An upload from the card: the session as Bearer, cross-origin, CORS on the answer and the preflight.
    const pre = await exports.default.fetch(
      new Request(`${SHELL}/api/${id}/files`, {
        method: "OPTIONS",
        headers: {
          Origin: CARD_ORIGIN,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, x-file-name",
        },
      }),
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    const up = await exports.default.fetch(
      new Request(`${SHELL}/api/${id}/files`, {
        method: "POST",
        body: PNG,
        headers: {
          Origin: CARD_ORIGIN,
          Authorization: `Bearer ${String(l1["session"])}`,
          [FILE_NAME_HEADER]: encodeFileName("dot.png"),
        },
      }),
    );
    expect(up.status).toBe(200);
    expect(up.headers.get("access-control-allow-origin")).toBe("*");
    expect(up.headers.get("access-control-allow-credentials")).toBeNull();
    const uploaded = await up.json<{ id: string; url: string }>();
    expect(new Uint8Array(await (await worker.fetch(uploaded.url)).arrayBuffer())).toEqual(PNG);

    // 7. Refused before any DO: a forged MAC, another artifact's session, an expired one; data.json takes none.
    const session = String(l1["session"]);
    const forged = `${session.slice(0, -2)}${session.endsWith("AA") ? "BB" : "AA"}`;
    const otherId = String(
      (await ok(jwt, "kartka_publish", { title: "Other", files: [{ path: "index.html", text: PAGE }] }))["id"],
    );
    const other = String((await ok(jwt, "viewer_open", { ref: otherId }))["session"]);
    // The one token not taken from a server answer: the server never issues an expired session.
    const claims = await verifyViewToken(env.K_VIEW, id, session);
    if (claims === null || claims.subject !== "link") throw new Error("the link session does not verify");
    const expired = (
      await mintViewToken(env.K_VIEW, id as never, { kind: "link", linkId: claims.linkId }, nowSec() - VIEW_TTL_S - 1)
    ).token;
    for (const [what, t] of [
      ["forged", forged],
      ["other artifact", other],
      ["expired", expired],
    ] as const) {
      expect(await upgradeStatus(id, t), what).toBe(401);
    }
    expect(await upgradeStatus(otherId, other)).toBe(101);
    const dj = await exports.default.fetch(new Request(`${SHELL}/${id}/${session}/data.json`));
    expect(dj.status).toBe(404);
    await dj.body?.cancel();

    // 8. A republish: every card of the artifact, the older ones too, and the tab get reload with the new rev.
    const edited = await ok(jwt, "kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: "<title>Shopping</title>", new: "<title>Card 2</title>" }],
    });
    expect(edited).toMatchObject({ id, version: 2 });
    const rev2 = await revOf(id);
    const reloads: Json[] = [];
    for (const s of [a.sock, b.sock, c.sock, tab.sock]) reloads.push(await s.next("reload"));
    for (const r of reloads) expect(r).toMatchObject({ version: 2, rev: rev2 });
    // The card fetches the new HTML from u.kartka: cross-origin, no cookies, ACAO *, no credentials.
    const html = await worker.fetch(`${ORIGIN.content}/${id}/${String(reloads[0]!["ct"])}/${rev2}/index.html`, {
      headers: { Origin: CARD_ORIGIN },
    });
    expect(html.status).toBe(200);
    expect(headersOf(html, ["access-control-allow-origin", "access-control-allow-credentials", "set-cookie"])).toEqual({
      "access-control-allow-origin": "*",
      "access-control-allow-credentials": null,
      "set-cookie": null,
    });
    expect(await html.text()).toContain("<title>Card 2</title>");

    // 9. Revoke the link: its card and tab get bye and close 4000; the member's cards stay; the link opens no more.
    await ok(jwt, "link_revoke", { ref: id, link_id: link["link_id"] });
    for (const s of [c.sock, tab.sock]) {
      expect(await s.next("bye")).toEqual({ t: "bye", reason: "revoked" });
      expect(await s.waitClosed()).toBe(4000);
    }
    a.sock.send({ t: "write", rid: 2, ops: [{ op: "set", path: "tasks/t2", data: {} }] });
    expect(await a.sock.next("ack")).toMatchObject({ rid: 2 });
    expect(await b.sock.next("changes")).toMatchObject({ docs: [{ path: "tasks/t2" }] });
    expect(a.sock.closed).toBeNull();
    expect(await tool(jwt, "viewer_open", { ref: linkUrl })).toMatchObject({
      isError: true,
      body: { error: "revoked" },
    });
    expect(await tool(jwt, "kartka_show", { ref: linkUrl })).toMatchObject({
      isError: true,
      body: { error: "revoked" },
    });
    // The session already issued still passes the Worker, and the DO refuses it.
    const late = await openSocket(id, session);
    late.sock.send({ t: "hello" });
    expect(await late.sock.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await late.sock.waitClosed()).toBe(4000);
    a.sock.ws.close(1000);
    b.sock.ws.close(1000);
  });

  it("a chat card of a person's link learns no reason, also when a member opened it; the member's card by id hears why (decision 119)", async () => {
    const owner = await signAccess(OWNER);
    // Access admits this person, who is not a member of the card and holds the person's link.
    const stranger = await signAccess("not-a-member@example.com");
    const id = String(
      (await ok(owner, "kartka_publish", { title: "Quiet", files: [{ path: "index.html", text: PAGE }] }))["id"],
    );
    const linkUrl = String((await ok(owner, "link_create", { ref: id, person: "Alice", level: "data" }))["url"]);
    const theirs = String((await ok(stranger, "viewer_open", { ref: linkUrl }))["session"]);
    const mine = String((await ok(owner, "viewer_open", { ref: linkUrl }))["session"]);
    const byId = String((await ok(owner, "viewer_open", { ref: id }))["session"]);
    expect(theirs).toMatch(/^vl/);
    expect(mine).toMatch(/^vl/);
    expect(byId).toMatch(/^vm/);
    const t = await cardSocket(id, theirs);
    const m = await cardSocket(id, mine);
    const o = await cardSocket(id, byId);
    expect(t.welcome).toMatchObject({ level: "data", person: "Alice" });
    expect(m.welcome).toMatchObject({ level: "data", person: "Alice" });
    expect(o.welcome).toMatchObject({ level: "owner" });

    // The trash: both cards of the link hear revoked; the member's card by id hears the real reason.
    await ok(owner, "kartka_trash", { ref: id });
    expect(await t.sock.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await m.sock.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await o.sock.next("bye")).toEqual({ t: "bye", reason: "deleted" });
    for (const c of [t, m, o]) expect(await c.sock.waitClosed()).toBe(4000);
    // A reconnect with the same sessions, still within their 10 minutes.
    for (const [session, reason] of [
      [theirs, "revoked"],
      [mine, "revoked"],
      [byId, "deleted"],
    ] as const) {
      const late = await openSocket(id, session);
      late.sock.send({ t: "hello" });
      expect(await late.sock.next("bye"), reason).toEqual({ t: "bye", reason });
      expect(await late.sock.waitClosed()).toBe(4000);
    }
    // An upload with each session: a link's session gets the one 404, the member's session by id the 410 and why.
    for (const [session, status, error] of [
      [theirs, 404, "not_found"],
      [mine, 404, "not_found"],
      [byId, 410, "trashed"],
    ] as const) {
      const up = await exports.default.fetch(
        new Request(`${SHELL}/api/${id}/files`, {
          method: "POST",
          body: PNG,
          headers: {
            Origin: CARD_ORIGIN,
            Authorization: `Bearer ${session}`,
            [FILE_NAME_HEADER]: encodeFileName("dot.png"),
          },
        }),
      );
      expect(up.status, error).toBe(status);
      expect(await up.json(), error).toEqual({ error });
    }
    // Through any MCP tool the stranger hears not_found, the member trashed (O4 a).
    expect(await tool(stranger, "viewer_open", { ref: linkUrl })).toMatchObject({
      isError: true,
      body: { error: "not_found" },
    });
    expect(await tool(owner, "viewer_open", { ref: linkUrl })).toMatchObject({
      isError: true,
      body: { error: "trashed" },
    });
  });
});

// ---------------------------------------------------------------------------------------------------------
// The shell's own rules (proto ws.ts pacing and wid, proto query.ts ops) against the real DO and store

/** A data-level socket past welcome, on a fresh artifact. */
async function dataSocket(title: string): Promise<{ id: string; token: string; sock: Sock }> {
  const jwt = await signAccess(OWNER);
  const id = String((await ok(jwt, "kartka_publish", { title, files: [{ path: "index.html", text: PAGE }] }))["id"]);
  const { token } = splitShellUrl(
    String((await ok(jwt, "link_create", { ref: id, person: "Alice", level: "data" }))["url"]),
  );
  const { sock } = await openSocket(id, token);
  sock.send({ t: "hello" });
  await sock.next("welcome");
  return { id, token, sock };
}

type Paced = { kind: "write" | "sub"; rid: number; units: number; msg: Json };

/** Paced tests run on wall-clock time: each window waits for answers plus RATE_WINDOW_MS. */
const PACED_TIMEOUT_MS = 30_000;

/**
 * Sends each kind's messages in order as fast as the shell's pacers (SOCKET_RATE) allow, as the shell does, and
 * returns every answer by kind and rid (the last frame of a multi-frame `docs`).
 */
async function sendPaced(sock: Sock, items: Paced[]): Promise<{ write: Map<number, Json>; sub: Map<number, Json> }> {
  const pacers = { write: new AnswerPacer(SOCKET_RATE.write), sub: new AnswerPacer(SOCKET_RATE.sub) };
  const queues = { write: items.filter((i) => i.kind === "write"), sub: items.filter((i) => i.kind === "sub") };
  const answers = { write: new Map<number, Json>(), sub: new Map<number, Json>() };
  const deadline = Date.now() + PACED_TIMEOUT_MS / 2;
  for (;;) {
    for (const m of sock.messages.splice(0)) {
      const kind = m["t"] === "ack" ? "write" : m["t"] === "docs" ? "sub" : null;
      if (kind === null) continue;
      pacers[kind].answered(Number(m["rid"]), Date.now());
      if (m["more"] !== true) answers[kind].set(Number(m["rid"]), m);
    }
    if (answers.write.size + answers.sub.size === items.length) return answers;
    if (sock.closed) throw new Error(`socket closed (${sock.closed.code})`);
    if (Date.now() > deadline) throw new Error("timed out");
    let wait = Number.POSITIVE_INFINITY;
    for (const kind of ["write", "sub"] as const) {
      const queue = queues[kind];
      for (let next = queue[0]; next !== undefined; next = queue[0]) {
        const w = pacers[kind].wait(Date.now(), next.units);
        if (w > 0) {
          wait = Math.min(wait, w);
          break;
        }
        queue.shift();
        pacers[kind].sent(next.rid, next.units);
        sock.send(next.msg);
      }
    }
    await sock.wait(Math.min(wait, 1000));
  }
}

/** Mulberry32, so a failing case reproduces from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("the shell's rules against the real DO", () => {
  it(
    "paced as the shell paces, a socket at full speed is never closed 4429 nor answered rate_limited",
    async () => {
      const { sock } = await dataSocket("Pacing");
      const items: Paced[] = [];
      for (let i = 1; i <= 30; i++) {
        const ops = Array.from({ length: 5 }, (_, k) => ({ op: "set", path: `pace/w${i}x${k}`, data: { i, k } }));
        items.push({ kind: "write", rid: i, units: ops.length, msg: { t: "write", rid: i, wid: `e2e.${i}`, ops } });
      }
      for (let i = 1; i <= 25; i++)
        items.push({ kind: "sub", rid: i, units: 0, msg: { t: "sub", rid: i, collection: `c${i}` } });
      const answers = await sendPaced(sock, items);
      expect(sock.closed).toBeNull();
      expect([...answers.write.values()].filter((a) => a["error"] !== undefined)).toEqual([]);
      expect([...answers.sub.values()].filter((a) => a["error"] !== undefined)).toEqual([]);
      expect(answers.write.size).toBe(30);
      expect(answers.sub.size).toBe(25);

      // The limit is real: one write past it at once closes the socket.
      const { sock: rushed } = await dataSocket("Rush");
      for (let i = 1; i <= WRITES_PER_SECOND_MAX + 1; i++)
        rushed.send({ t: "write", rid: i, ops: [{ op: "set", path: `rush/r${i}`, data: {} }] });
      expect(await rushed.waitClosed()).toBe(WS_CLOSE.rateLimited);
    },
    PACED_TIMEOUT_MS,
  );

  it("a reconnecting tab resends with the same wid: replays answer current versions and change nothing", async () => {
    const { id, token, sock: a } = await dataSocket("Replay");
    const { sock: peer } = await openSocket(id, token);
    peer.send({ t: "hello" });
    await peer.next("welcome");
    // Each tab's client is made as the shell makes it (proto ws.ts newWriteClient), `n` = rid.
    const tab = newWriteClient();
    const other = newWriteClient();
    const write = (s: Sock, client: string, rid: number, op: Json): void =>
      s.send({ t: "write", rid, wid: `${client}.${rid}`, ops: [op] });

    write(a, tab, 1, { op: "set", path: "r/doc", data: { n: 1 } });
    expect(await a.next("ack")).toMatchObject({ rid: 1, results: [{ path: "r/doc", v: 1 }] });
    await peer.next("changes");
    write(peer, other, 1, { op: "update", path: "r/doc", data: { other: 1 } });
    await peer.next("ack");
    const seen = Number((await a.next("changes"))["seq"]);
    // The tab's write 2 is applied, but its ack is lost with the socket; another client writes after it.
    write(a, tab, 2, { op: "update", path: "r/doc", data: { n: 2 } });
    await peer.next("changes");
    write(peer, other, 2, { op: "update", path: "r/doc", data: { other: 2 } });
    const last = (await peer.next("ack"))["results"] as Json[];
    a.ws.close(1000);

    // The shell's next socket: hello with the last seq it saw, then its unacknowledged write in rid order, same wid.
    const { sock: b } = await openSocket(id, token);
    b.send({ t: "hello", since: seen });
    const welcome = await b.next("welcome");
    expect(welcome["reset"]).toBeUndefined();
    expect(welcome["docs"]).toMatchObject([{ path: "r/doc", v: 4, data: { n: 2, other: 2 } }]);
    write(b, tab, 2, { op: "update", path: "r/doc", data: { n: 2 } });
    expect(await b.next("ack")).toEqual({ t: "ack", rid: 2, replayed: true, results: last });
    // An older frame of the old socket arriving late is a replay too: the tab's mark is at or above its n.
    write(b, tab, 1, { op: "set", path: "r/doc", data: { n: 1 } });
    expect(await b.next("ack")).toEqual({ t: "ack", rid: 1, replayed: true, results: last });

    // A new write applies, and it is the first thing the peer hears: the replays sent nothing.
    write(b, tab, 3, { op: "update", path: "r/doc", data: { n: 3 } });
    expect(await b.next("ack")).toMatchObject({ rid: 3, results: [{ path: "r/doc", v: 5 }] });
    expect(await peer.next("changes")).toMatchObject({ docs: [{ path: "r/doc", v: 5, data: { n: 3, other: 2 } }] });
  });

  it("hello comes first: anything before it, or a second hello, closes 4400, and nothing reaches a socket before it", async () => {
    const { id, token, sock: writer } = await dataSocket("Hello");
    const early = async (msg: Json): Promise<number> => {
      const { sock } = await openSocket(id, token);
      sock.send(msg);
      return sock.waitClosed();
    };
    expect(await early({ t: "sub", rid: 1, collection: "h" })).toBe(WS_CLOSE.invalid);
    expect(await early({ t: "ct_req" })).toBe(WS_CLOSE.invalid);
    expect(
      await early({
        t: "write",
        rid: 1,
        wid: `${newWriteClient()}.1`,
        ops: [{ op: "set", path: "h/early", data: {} }],
      }),
    ).toBe(WS_CLOSE.invalid);

    const { sock: twice } = await openSocket(id, token);
    twice.send({ t: "hello" });
    twice.send({ t: "hello" });
    expect(await twice.waitClosed()).toBe(WS_CLOSE.invalid);

    // A socket that has not said hello gets no `changes`; its first frame is the welcome, which has the write.
    const { sock: silent } = await openSocket(id, token);
    writer.send({ t: "write", rid: 1, ops: [{ op: "set", path: "h/later", data: { n: 1 } }] });
    await writer.next("ack");
    silent.send({ t: "hello" });
    const welcome = await silent.next("welcome");
    expect(silent.messages).toEqual([]);
    // The write sent before hello was never applied.
    expect((welcome["docs"] as Json[]).map((d) => d["path"])).toEqual(["h/later"]);
  });

  it(
    "two writes and their coalesce (proto query.ts) leave the same document in the store, the one applyOp predicts",
    async () => {
      const r = rng(20261221);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const value = (depth: number, patch: boolean): JsonValue | typeof DELETE_FIELD => {
        const k = r();
        if (patch && k < 0.15) return DELETE_FIELD;
        if (depth < 2 && k < 0.45) return object(depth + 1, patch);
        return pick<JsonValue>([0, 7, "s", "", null, true, [1, "a"], [], {}]);
      };
      function object(depth: number, patch: boolean): PatchObject {
        const o: PatchObject = {};
        for (const key of ["a", "b", "c"]) if (r() < 0.6) o[key] = value(depth, patch);
        return o;
      }
      const op = (path: string): WriteOp =>
        r() < 0.35
          ? { op: "set", path, data: object(0, false) as JsonObject }
          : { op: "update", path, data: object(0, true) };

      const { token, id, sock } = await dataSocket("Coalescing");
      const cases = Array.from({ length: 50 }, (_, i) => {
        const base = object(0, false) as JsonObject;
        const a = op(`px/x${i}`);
        const b = op(`px/x${i}`);
        const joined = coalesce(a, b);
        return { i, base, a, b, joined: joined === null ? null : { ...joined, path: `py/y${i}` } };
      });
      const writes: WriteOp[][] = [];
      for (let at = 0; at < cases.length; at += 25) {
        const round = cases.slice(at, at + 25);
        writes.push(
          round.flatMap((c) => [
            { op: "set" as const, path: `px/x${c.i}`, data: c.base },
            { op: "set" as const, path: `py/y${c.i}`, data: c.base },
          ]),
        );
        writes.push(round.map((c) => c.a));
        writes.push(round.map((c) => c.b));
        writes.push(round.flatMap((c) => (c.joined === null ? [] : [c.joined])));
      }
      const items = writes
        .filter((ops) => ops.length > 0)
        .map(
          (ops, n): Paced => ({ kind: "write", rid: n + 1, units: ops.length, msg: { t: "write", rid: n + 1, ops } }),
        );
      const answers = await sendPaced(sock, items);
      expect([...answers.write.values()].filter((a) => a["error"] !== undefined)).toEqual([]);
      const joined = cases.filter((c) => c.joined !== null).length;
      expect(joined).toBeGreaterThan(cases.length / 4); // the joins are exercised, not just skipped

      // A fresh socket's welcome carries every document as stored.
      const { sock: reader } = await openSocket(id, token);
      reader.send({ t: "hello" });
      const stored = new Map(
        ((await reader.next("welcome"))["docs"] as Json[]).map((d) => [String(d["path"]), d["data"]]),
      );
      for (const c of cases) {
        const expected = applyOp(applyOp(c.base, c.a) as JsonObject, c.b);
        expect(stored.get(`px/x${c.i}`), `case ${c.i}`).toEqual(expected);
        expect(stored.get(`py/y${c.i}`), `case ${c.i}`).toEqual(c.joined === null ? c.base : expected);
      }
    },
    PACED_TIMEOUT_MS,
  );
});

describe("end to end: images from other sites (9.9)", () => {
  // The site is answered by the test outboundService (vitest.config.ts), on a host outside every zone.
  const SITE = "https://pics.e2e.test";
  const PATHS = ["cat.png", "vector", "hop/0", "far/0", "away", "big.png", "slow.png"];

  it("a page shows outside images only through the proxy, by link, in chat, in CSS and JS, and with the sites' rules", async () => {
    const jwt = await signAccess(OWNER);
    // JSON-escaped slashes, as a bundler writes string literals; rt finds the URL by its unescaped form.
    const jsUrl = `${SITE}/js/escaped.png`.replaceAll("/", "\\/");
    const page =
      `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="look.css"></head><body>` +
      PATHS.map((p) => `<img src="${SITE}/${p}">`).join("") +
      `<a href="${SITE}/cat.png">full size</a><script>new Image().src = "${SITE}/cat.png";` +
      `document.body.style.backgroundImage = "url(${jsUrl})";</script></body></html>`;
    const css = `.hero { background: url(${SITE}/cat.png) }`;
    const files = [
      { path: "index.html", text: page },
      { path: "look.css", text: css },
    ];
    const published = await ok(jwt, "kartka_publish", { title: "Pictures", files });
    const id = String(published["id"]);
    const rev = await revOf(id);
    // kartka_publish wrote the version's image list next to its files (9.9 step 1).
    const list = await env.BUCKET.get(`${assetPrefix(id as never, rev as never)}_img.json`);
    expect(list).not.toBeNull();
    const listed = await list!.text();
    for (const p of [...PATHS, "js/escaped.png"]) expect(listed).toContain(`${SITE}/${p}`);
    // The agent reads its files back as it wrote them (9.9 step 2).
    const read = (await rpc(jwt, "tools/call", {
      name: "kartka_read",
      arguments: { ref: id, path: "index.html" },
    })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(read.isError).toBeUndefined();
    const readText = read.content[0]?.text ?? "";
    expect(readText).toContain(`<img src="${SITE}/cat.png">`);
    expect(readText).not.toContain(`${ORIGIN.content}/img/`);

    // The content token, as a person's frame gets it.
    const link = await ok(jwt, "link_create", { ref: id, person: "Bob", level: "view" });
    const { sock } = await openSocket(id, splitShellUrl(String(link["url"])).token);
    sock.send({ t: "hello" });
    const ct = String((await sock.next("welcome"))["ct"]);
    sock.ws.close(1000);

    const frame = await worker.fetch(`${ORIGIN.content}/${id}/${ct}/${rev}/index.html`);
    expect(frame.headers.get("content-security-policy")).toBe(AGENT_HTML_CSP);
    const html = await frame.text();
    const proxies = [...html.matchAll(/<img src="([^"]+)">/g)].map((m) => m[1]!);
    expect(proxies).toHaveLength(PATHS.length);
    for (const p of proxies) expect(p.startsWith(`${ORIGIN.content}/img/`), p).toBe(true);
    // Links and scripts keep the original; rt gets the map for the script's literal.
    expect(html).toContain(`<a href="${SITE}/cat.png">full size</a>`);
    expect(html).toContain(`new Image().src = "${SITE}/cat.png";`);
    expect(html).toContain(`<script ${IMAGE_MAP_ATTR}="`);
    const [cat, vector, hop, far, away, big, slow] = proxies as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    // rt's map holds the script's literals with the same proxy URLs as the markup.
    const attr = new RegExp(`<script ${IMAGE_MAP_ATTR}="([^"]*)"`).exec(html)?.[1] ?? null;
    const map = parseImageMap(attr === null ? null : attr.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
    expect(map?.o).toBe(ORIGIN.content);
    const mapped = new Map((map?.u ?? []).map(([url, mac]) => [url, imageProxyUrl(ORIGIN.content, mac, url)]));
    expect(mapped.get(`${SITE}/cat.png`)).toBe(cat);
    expect(mapped.get(`${SITE}/js/escaped.png`)?.startsWith(`${ORIGIN.content}/img/`)).toBe(true);

    // The chat card mounts the same served HTML as a srcdoc (app.ts mountPage): same proxy URLs and map, and its
    // policy allows the proxy, which is on the content origin (Q92).
    const doc = chatSrcdoc(html, `${ORIGIN.content}/${id}/${ct}/${rev}/`, {
      content: ORIGIN.content,
      shell: ORIGIN.shell,
    });
    expect(doc).toContain(`img-src ${ORIGIN.content} data: blob:;`);
    expect(doc).toContain(`<img src="${cat}">`);
    expect(doc).toContain(`<script ${IMAGE_MAP_ATTR}="`);

    const look = await worker.fetch(`${ORIGIN.content}/${id}/${ct}/${rev}/look.css`);
    expect(await look.text()).toBe(`.hero { background: url(${cat}) }`);

    const img = await worker.fetch(cat);
    expect(img.status).toBe(200);
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
    const imageHeaders = {
      "content-type": "image/png",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "cross-origin",
      "access-control-allow-origin": "*",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "none",
      "cache-control": "public, max-age=2592000, immutable",
      // The site's own cookie and type never pass through.
      "set-cookie": null,
    };
    expect(headersOf(img, Object.keys(imageHeaders))).toEqual(imageHeaders);

    const status = async (url: string): Promise<number> => {
      const res = await worker.fetch(url);
      await res.body?.cancel();
      return res.status;
    };
    // SVG never; 3 redirects yes, 4 no; a redirect to an IP literal is a refused host; over 25 MB at once; a slow
    // site still within the deadline.
    expect(await status(vector)).toBe(502);
    expect(await status(hop)).toBe(200);
    expect(await status(far)).toBe(502);
    expect(await status(away)).toBe(400);
    expect(await status(big)).toBe(502);
    expect(await status(slow)).toBe(200);
    // A forged MAC never reaches the site.
    expect(await status(cat.replace(/\/[A-Za-z0-9_-]{22}\//, `/${"A".repeat(22)}/`))).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Links between cards (ARCHITECTURE 4.11, 9.11): the shopping list links two recipes. Only the first recipe opted
// in with the reach meta. Every id, token and URL comes from a server response: the publish answers, the link, and
// the list's own text view, which prints the follow URLs as an agent reads them.

const NAVIGATE_HEADERS = {
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
};

function recipePage(title: string, step: string, reach: string | null): string {
  const meta = reach === null ? "" : `<meta name="kartka-reach" content="${reach}">`;
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title><meta name="description" content="How to cook ${title}.">${meta}</head>
<body><h1>${title}</h1><p>${step}</p></body>
</html>`;
}

function listPage(pasta: string, soup: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Shopping list</title><meta name="description" content="What to buy for two recipes."></head>
<body><h1>Shopping list</h1><ul>
<li><a href="kartka:${pasta}">Pasta</a>: flour, eggs</li>
<li><a href="kartka:${soup}#step-2">Soup</a>: carrots</li>
</ul></body>
</html>`;
}

describe("end to end: links between cards (4.11)", () => {
  it("a list links two recipes: the one that opted in opens through the list's link, the other never; a revoke closes it", async () => {
    const jwt = await signAccess(OWNER);
    const get = (url: string, headers?: HeadersInit): Promise<Response> =>
      worker.fetch(url, headers ? { headers } : undefined);

    // 1. Two recipes: Pasta opts in at `view`, Soup does not. Then the list with a kartka: link to each.
    const pasta = await ok(jwt, "kartka_publish", {
      title: "Pasta",
      files: [{ path: "index.html", text: recipePage("Pasta", "Boil water, then add the pasta.", "view") }],
    });
    const soup = await ok(jwt, "kartka_publish", {
      title: "Soup",
      files: [{ path: "index.html", text: recipePage("Soup", "Cut the carrots.", null) }],
    });
    const r1 = String(pasta["id"]);
    const r2 = String(soup["id"]);
    const list = await ok(jwt, "kartka_publish", {
      title: "Shopping list",
      files: [{ path: "index.html", text: listPage(r1, r2) }],
    });
    const a = String(list["id"]);
    // The publish feedback names the recipe that does not opt in; both are the publisher's own cards.
    const warnings = (list["agent_view"] as { warnings: { code: string; where?: string }[] }).warnings;
    expect(warnings).toContainEqual(expect.objectContaining({ code: "not_reachable", where: r2 }));
    expect(warnings.map((w) => w.code)).not.toContain("unknown_card");
    expect(warnings.map((w) => w.code)).not.toContain("not_yours");

    // 2. A data-level link to the list for Alice.
    const link = await ok(jwt, "link_create", { ref: a, person: "Alice", level: "data" });
    const { token } = splitShellUrl(String(link["url"]));

    // 3. The list's text view lists both recipes, each with its follow URL `/<B>/<A>~<token>/`.
    const listView = await get(`${SHELL}/${a}/${token}/index.md`);
    expect(listView.status).toBe(200);
    const listText = await listView.text();
    expect(listText).toContain("## Other kartka pages this page links to");
    const urlOf = (id: string): string => {
      const m = new RegExp(`^- ${id}: <(${RegExp.escape(SHELL)}/[^>]+)>$`, "m").exec(listText);
      if (!m) throw new Error(`no follow URL for ${id} in the list's text view`);
      return m[1]!;
    };
    const follow1 = urlOf(r1);
    const follow2 = urlOf(r2);
    expect(follow1).toBe(`${SHELL}/${r1}/${a}~${token}/`);
    expect(follow2).toBe(`${SHELL}/${r2}/${a}~${token}/`);
    const followToken = `${a}~${token}`;

    // 4. Pasta through the list: the shell page, index.md, data.json, the socket and the frame.
    const shell = await get(follow1, NAVIGATE_HEADERS);
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toMatch(/^text\/html/);
    // The generic agents line: no token URL is painted on screen (decision 118).
    const shellText = await shell.text();
    expect(shellText).toContain("For agents: add index.md to this address");
    expect(shellText).not.toContain(followToken);
    const md = await get(`${follow1}index.md`);
    expect(md.status).toBe(200);
    const mdText = await md.text();
    expect(mdText).toContain("Boil water, then add the pasta.");
    expect(mdText).not.toContain("Shopping list");
    const dj = await get(`${follow1}data.json`);
    expect(dj.status).toBe(200);
    expect(await dj.json()).toMatchObject({ id: r1, level: "view", docs: [] });

    const s1 = (await openSocket(r1, followToken)).sock;
    s1.send({ t: "hello" });
    const welcome = await s1.next("welcome");
    // The lower of the link's `data` and the recipe's `view`; the page sees Alice, never the list.
    expect(welcome).toMatchObject({ level: "view", person: "Alice", version: 1 });
    const frame = await worker.fetch(
      `${ORIGIN.content}/${r1}/${String(welcome["ct"])}/${String(welcome["rev"])}/index.html`,
    );
    expect(frame.status).toBe(200);
    expect(await frame.text()).toContain("Boil water, then add the pasta.");

    // 5. A data write through a `view` reach is refused, on the socket and as an upload.
    s1.send({ t: "write", rid: 1, ops: [{ op: "set", path: "notes/n1", data: { text: "more salt" } }] });
    expect(await s1.next("ack")).toEqual({ t: "ack", rid: 1, error: "forbidden" });
    const up = await worker.fetch(`${SHELL}/api/${r1}/files`, {
      method: "POST",
      body: PNG,
      headers: { Authorization: `Bearer ${followToken}`, [FILE_NAME_HEADER]: encodeFileName("photo.png") },
    });
    expect(up.status).toBe(403);
    await up.body?.cancel();
    expect(await ok(jwt, "data_query", { ref: r1, collection: "notes" })).toMatchObject({ docs: [] });

    // 6. Soup did not opt in: the shell page loads (a shape check only), everything behind it is refused.
    const shell2 = await get(follow2, NAVIGATE_HEADERS);
    expect(shell2.status).toBe(200);
    await shell2.body?.cancel();
    const md2 = await get(`${follow2}index.md`);
    expect(md2.status).toBe(404);
    expect(await md2.text()).toBe("Not found.");
    const dj2 = await get(`${follow2}data.json`);
    expect(dj2.status).toBe(404);
    expect(await dj2.json()).toEqual({ error: "not_found" });
    const s2 = (await openSocket(r2, followToken)).sock;
    expect(await s2.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await s2.waitClosed()).toBe(WS_CLOSE.bye);
    // MCP never acts through a follow token.
    expect(await tool(jwt, "kartka_read", { ref: follow1 })).toMatchObject({
      isError: true,
      body: { error: "invalid" },
    });

    // 7. The owner revokes Alice's link to the list: the list's fan-out closes the open Pasta socket, and every
    // route through the list now gives the same refusal as for Soup.
    expect(await ok(jwt, "link_revoke", { ref: a, link_id: link["link_id"] })).toMatchObject({ person: "Alice" });
    expect(await s1.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await s1.waitClosed()).toBe(WS_CLOSE.bye);
    const md3 = await get(`${follow1}index.md`);
    expect(md3.status).toBe(404);
    expect(await md3.text()).toBe("Not found.");
    const dj3 = await get(`${follow1}data.json`);
    expect(dj3.status).toBe(404);
    expect(await dj3.json()).toEqual({ error: "not_found" });
    const s3 = (await openSocket(r1, followToken)).sock;
    expect(await s3.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect(await s3.waitClosed()).toBe(WS_CLOSE.bye);
    // The recipe itself is untouched: its owner still reads it by id (a JSON head line, then the file).
    const read = (await rpc(jwt, "tools/call", { name: "kartka_read", arguments: { ref: r1 } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(read.isError).toBeUndefined();
    expect(read.content[0]?.text).toContain("Boil water, then add the pasta.");
    // The list's fan-out reached Soup too (it has no follow socket); one request on Soup's DO before the end.
    expect(await ok(jwt, "data_query", { ref: r2, collection: "notes" })).toMatchObject({ docs: [] });
  });
});

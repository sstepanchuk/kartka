// The MCP checks: discovery, the tools on the run's card, and the refusals of the tool shapes that are gone.

import { defineCheck } from "../context.ts";
import { bytes, dataOf, docsOf, expect, isObj, type Json, kb, need, sha256Hex, snippet, str } from "../expect.ts";
import {
  DOC_MCP,
  DOT,
  GPS_JPEG,
  MARKER,
  MARKER_V2,
  PAGE,
  PERSON,
  PHOTO,
  PICS,
  PICS_PAGE,
  PNG,
  PNG_B64,
  RUN,
  TITLE,
} from "../fixtures.ts";
import { MCP_URL, PROD, TEAM_DOMAIN } from "../profiles.ts";

/** Tools this script calls; the full list is not asserted, it is changing. */
const TOOLS_USED = [
  "guide",
  "kartka_publish",
  "kartka_edit",
  "kartka_upload",
  "kartka_read",
  "kartka_trash",
  "link_create",
  "link_list",
  "link_revoke",
  "member",
  "data_write",
  "data_query",
  "files_list",
];

// 2. Without credentials /mcp must refuse: Access redirects or answers 401 before the Worker.
export const refusedWithoutToken = defineCheck("mcp: refused without a token", async (c) => {
  const res = await c.mcp.unauthenticated();
  await res.body?.cancel();
  const loc = res.headers.get("location");
  if (res.status >= 300 && res.status < 400) {
    expect(loc !== null, `HTTP ${res.status} without Location`);
    return `HTTP ${res.status} to ${new URL(loc, c.cfg.mcp).host}`;
  }
  expect(res.status === 401 || res.status === 403, `HTTP ${res.status}, want 401, 403 or a redirect to sign-in`);
  const challenge = res.headers.get("www-authenticate");
  return `HTTP ${res.status}${challenge ? `, WWW-Authenticate: ${snippet(challenge, 80)}` : ""}`;
});

// 2a. The discovery document a client may guess instead of reading the challenge (core src/routes/discovery.ts). Access
// does not cover this path (the application is scoped to /mcp and /open/*), so the Worker answers it.
export const resourceMetadata = defineCheck("mcp: protected resource metadata", async (c) => {
  const res = await c.http(`${c.cfg.mcp}/.well-known/oauth-protected-resource/mcp`);
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
  const body: unknown = JSON.parse(text);
  expect(isObj(body) && body["resource"] === MCP_URL, `resource ${snippet(text)}, want ${MCP_URL}`);
  const servers = JSON.stringify(body["authorization_servers"]);
  expect(servers === JSON.stringify([`https://${TEAM_DOMAIN}`]), `authorization_servers ${servers}`);
  return `resource ${MCP_URL}, authorization server ${TEAM_DOMAIN}`;
});

// 3. MCP with the token.
export const initialize = defineCheck("mcp: initialize", async (c) => {
  const { result } = await c.mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "kartka-smoke", version: "1.0.0" },
  });
  const version = str(result["protocolVersion"], "protocolVersion");
  c.mcp.protocol = version;
  const info = isObj(result["serverInfo"]) ? result["serverInfo"] : {};
  expect(info["name"] === "kartka", `serverInfo.name is ${JSON.stringify(info["name"])}, want "kartka"`);
  const status = await c.mcp.notify("notifications/initialized");
  expect(status === 202 || status === 200, `notifications/initialized got HTTP ${status}`);
  return `protocol ${version}, server ${String(info["name"])} ${String(info["version"] ?? "")}`.trim();
});

export const toolsList = defineCheck("mcp: tools/list", async (c) => {
  const { result, bytes: replyBytes } = await c.mcp.request("tools/list", {});
  const tools = result["tools"];
  expect(Array.isArray(tools), "no tools array");
  const names = tools.filter(isObj).map((t) => String(t["name"]));
  const missing = TOOLS_USED.filter((n) => !names.includes(n));
  expect(missing.length === 0, `missing tools: ${missing.join(", ")}`);
  // A card only on a create and on request (decision 117): only these two name the viewer. A client that still
  // shows the old list (a card after each edit) needs the connector connected again.
  const cards = tools
    .filter(isObj)
    .filter((t) => JSON.stringify(t["_meta"] ?? {}).includes("ui://kartka/viewer-v1"))
    .map((t) => String(t["name"]));
  expect(
    cards.sort().join() === "kartka_publish,kartka_show",
    `tools naming the viewer: ${cards.join(", ")}, want kartka_publish and kartka_show`,
  );
  return `${names.length} tools, list ${kb(bytes(JSON.stringify(tools)))}; whole reply ${replyBytes} bytes; cards on ${cards.join(", ")}`;
});

export const guide = defineCheck("mcp: guide", async (c) => {
  const r = await c.mcp.tool("guide", {});
  expect(!r.isError, `guide answered an error: ${snippet(r.text)}`);
  expect(r.text.length > 0, "guide text is empty");
  return `${kb(r.bytes)}${r.structured ? "; structuredContent also present (sent twice)" : ""}`;
});

// 3a. An agent upload (9.8), as an agent in a sandbox does it: declare, then curl -X PUT --data-binary @file.
export const uploadDeclare = defineCheck("mcp: kartka_upload declares a photo", async (c) => {
  const r = await c.mcp.tool("kartka_upload", {
    files: [{ path: PHOTO, size: GPS_JPEG.byteLength, sha256: sha256Hex(GPS_JPEG) }],
  });
  // The reply holds the secret upload URL: hide it before anything can print it.
  for (const m of r.text.matchAll(/https?:\/\/[^\s"']+\/up\/[A-Za-z0-9._-]+/g)) c.secrets.add(m[0]);
  expect(!r.isError, `kartka_upload answered an error: ${snippet(r.text, 300)}`);
  expect(isObj(r.body) && Array.isArray(r.body["files"]), "no files array");
  const f = r.body["files"][0];
  expect(isObj(f) && f["path"] === PHOTO, "no answer for the photo");
  // No target (ARCHITECTURE 7.1): the method, the type and the URL are in the curl line.
  const curl = str(f["curl"], "curl");
  const m = /^curl --fail-with-body -sS -X PUT -H 'Content-Type: ([^']+)' --data-binary @FILE '([^']+)'$/.exec(curl);
  expect(m !== null, "curl is not a PUT with a Content-Type and --data-binary @FILE");
  const url = m?.[2] ?? "";
  c.secrets.add(url.slice(url.lastIndexOf("/") + 1));
  expect(
    new URL(url).origin === PROD.shell && new URL(url).pathname.startsWith("/up/"),
    "the curl URL is not <shell>/up/<token>",
  );
  expect(m?.[1] === "image/jpeg", `Content-Type ${String(m?.[1])}`);
  c.state.photoUpload = str(f["upload"], "upload");
  c.state.photoTarget = c.rebase(url);
  return `upload ${c.state.photoUpload}, PUT URL on the shell host`;
});

export const publish = defineCheck("mcp: kartka_publish", async (c) => {
  // Only a stored upload: a failed PUT must not take the whole run down with a refused claim.
  const photo =
    c.state.photoUpload === undefined || c.state.photoStored === undefined
      ? []
      : [{ path: PHOTO, upload: c.state.photoUpload }];
  // The run's share link comes in the same call (ARCHITECTURE 7.1), as the guide's "Make and share" shows.
  const body = await c.mcp.ok("kartka_publish", {
    title: TITLE,
    files: [
      { path: "index.html", text: PAGE },
      { path: PICS, text: PICS_PAGE },
      { path: DOT, base64: PNG_B64 },
      ...photo,
    ],
    links: [{ person: PERSON, level: "data" }],
  });
  const id = str(body["id"], "id");
  expect(/^[a-z0-9]{12}$/.test(id), `id ${JSON.stringify(id)} is not 12 [a-z0-9]`);
  c.state.id = id;
  expect(body["version"] === 1, `version is ${JSON.stringify(body["version"])}, want 1`);
  // The link first: the checks after this one need it even when a shape check below fails.
  const links = Array.isArray(body["links"]) ? body["links"].filter(isObj) : [];
  const link = links[0];
  // Persons and errors only: a url carries a token that is not yet among the c.secrets.
  const shown = snippet(JSON.stringify(links.map((l) => [l["person"], l["error"]])));
  expect(links.length === 1 && link?.["person"] === PERSON && link["error"] === undefined, `links ${shown}`);
  c.state.linkId = str(link["link_id"], "links[0].link_id");
  c.state.linkToken = c.shareToken(id, str(link["url"], "links[0].url"));
  c.state.linkUrl = c.rebase(str(link["url"], "links[0].url"));
  // No rev and no file list (7.1): welcome carries the rev the frame needs.
  expect(body["rev"] === undefined && body["files"] === undefined, "the answer still carries rev or files");
  // index.html is new, so the answer shows how an AI chat reads it: the preview, and the warning of a page without
  // a description. chars comes only with a warning that it explains (7).
  const view = body["agent_view"];
  const warned =
    isObj(view) && Array.isArray(view["warnings"]) ? view["warnings"].filter(isObj).map((w) => w["code"]) : [];
  expect(
    isObj(view) && typeof view["preview"] === "string" && view["chars"] === undefined,
    "no agent_view preview, or chars",
  );
  expect(warned.join() === "no_description", `agent_view warnings ${JSON.stringify(warned)}`);
  return `id ${id}, version 1, title "${TITLE}", agent_view preview ${String(view["preview"]).length} chars, link ${c.state.linkId} for "${PERSON}"`;
});

export const linkCreate = defineCheck("mcp: link_create (level view)", async (c) => {
  const id = need(c.state.id, "artifact id");
  const person = `${PERSON}-view`;
  const body = await c.mcp.ok("link_create", { ref: id, person, level: "view" });
  c.shareToken(id, str(body["url"], "url"));
  // {link_id, person, level, url, expires_at?}: no active field (7.1).
  expect(
    body["level"] === "view" && body["person"] === person,
    `level ${String(body["level"])}, person ${String(body["person"])}`,
  );
  expect(body["active"] === undefined, "the answer still carries active");
  return `link ${str(body["link_id"], "link_id")} for "${person}"`;
});

export const dataWrite = defineCheck("mcp: data_write, and its retry with the same writeId", async (c) => {
  const id = need(c.state.id, "artifact id");
  const args = {
    ref: id,
    ops: [{ op: "set", path: DOC_MCP, data: { from: "mcp", marker: MARKER }, ifVersion: 0 }],
    writeId: `smoke-${RUN}.1`,
  };
  const body = await c.mcp.ok("data_write", args);
  const versions = JSON.stringify(body["versions"]);
  expect(versions === "[1]", `versions ${versions}, want [1]`);
  expect(body["replayed"] === undefined, "the first write answered replayed");
  // The same call again (a lost answer): applied once, answered from the write mark.
  const again = await c.mcp.ok("data_write", args);
  expect(
    again["replayed"] === true && JSON.stringify(again["versions"]) === "[1]",
    `retry: ${snippet(JSON.stringify(again))}`,
  );
  return `${DOC_MCP} v1, seq ${String(body["seq"])}; retry replayed`;
});

export const dataQuery = defineCheck("mcp: data_query", async (c) => {
  const id = need(c.state.id, "artifact id");
  const body = await c.mcp.ok("data_query", { ref: id, collection: "smoke" });
  // MCP shows a document as {id, v, data}: the path is the collection plus the id.
  const doc = docsOf(body).find((d) => `smoke/${String(d["id"])}` === DOC_MCP);
  expect(doc !== undefined, `${DOC_MCP} not in docs`);
  expect(dataOf(doc)["marker"] === MARKER, `${DOC_MCP} has other data: ${snippet(JSON.stringify(doc["data"]))}`);
  return `${DOC_MCP} found, seq ${String(body["seq"])}`;
});

export const read = defineCheck("mcp: kartka_read", async (c) => {
  const id = need(c.state.id, "artifact id");
  const r = await c.mcp.tool("kartka_read", { ref: id, path: "index.html" });
  expect(!r.isError, `kartka_read answered an error: ${snippet(r.text)}`);
  // Looked up in the raw text, so paging fields (offset/limit, line numbers) do not matter.
  expect(r.text.includes(`<p id="marker">${MARKER}</p>`), "index.html text without the page marker");
  return `index.html read, reply ${r.bytes} bytes`;
});

export const readOutline = defineCheck("mcp: kartka_read with only ref is the outline", async (c) => {
  const id = need(c.state.id, "artifact id");
  const r = await c.mcp.tool("kartka_read", { ref: id });
  expect(!r.isError, `kartka_read answered an error: ${snippet(r.text)}`);
  // A header line with the files, the hint line, then the page as AI chats read it: the marker without its tag (7.1).
  const lines = r.text.split("\n");
  const head: unknown = JSON.parse(lines[0] ?? "");
  expect(
    isObj(head) && Array.isArray(head["files"]) && head["path"] === undefined,
    `header ${snippet(lines[0] ?? "")}`,
  );
  expect((lines[1] ?? "").startsWith("Outline of index.html"), `no outline hint: ${snippet(lines[1] ?? "")}`);
  expect(lines.includes(MARKER) && !r.text.includes("<p"), "the outline lacks the marker line, or holds HTML");
  return `outline, reply ${r.bytes} bytes`;
});

export const readBinary = defineCheck("mcp: kartka_read of a binary file is its header only", async (c) => {
  const id = need(c.state.id, "artifact id");
  const r = await c.mcp.tool("kartka_read", { ref: id, path: DOT });
  expect(!r.isError, `kartka_read answered an error: ${snippet(r.text)}`);
  // One JSON header line, then the file's text, which a binary file does not have.
  const nl = r.text.indexOf("\n");
  const head: unknown = JSON.parse(nl < 0 ? r.text : r.text.slice(0, nl));
  // The size is in the file list ({path, size, sha}); the extension gives the type.
  const listed = isObj(head) && Array.isArray(head["files"]) ? head["files"].filter(isObj) : [];
  const entry = listed.find((f) => f["path"] === DOT);
  expect(
    isObj(head) && head["binary"] === true && entry?.["size"] === PNG.byteLength,
    `header ${snippet(nl < 0 ? r.text : r.text.slice(0, nl))}`,
  );
  expect(nl < 0 || r.text.slice(nl + 1) === "", "a binary file came with a body");
  return `${DOT}: ${PNG.byteLength} bytes, no body; reply ${r.bytes} bytes`;
});

export const filesList = defineCheck("mcp: files_list", async (c) => {
  const id = need(c.state.id, "artifact id");
  const body = await c.mcp.ok("files_list", { ref: id });
  expect(Array.isArray(body["files"]), "no files array");
  return `${body["files"].length} files`;
});

// 6b. Republish: sockets get reload with a token for the new rev; the old token cannot open it (4.3).
export const editReload = defineCheck("mcp: kartka_edit -> reload on both sockets", async (c) => {
  const id = need(c.state.id, "artifact id");
  const a = need(c.state.a, "socket A");
  const b = need(c.state.b, "socket B");
  need(c.state.rev, "welcome");
  const body = await c.mcp.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: MARKER, new: MARKER_V2 }] });
  expect(body["version"] === 2, `version ${String(body["version"])}, want 2`);
  // The frame follows the rev in reload.
  const ra = await a.next("reload");
  const rev = ra["rev"];
  expect(typeof rev === "string" && /^v2-[a-z0-9]{8}$/.test(rev), `A: reload rev ${JSON.stringify(rev)} is not v2-<8>`);
  const rb = await b.next("reload");
  for (const [r, n] of [
    [ra, "A"],
    [rb, "B"],
  ] as const) {
    expect(
      r["version"] === 2 && r["rev"] === rev,
      `${n}: reload version ${String(r["version"])} rev ${String(r["rev"])}`,
    );
    const ct = str(r["ct"], `${n}: reload ct`);
    c.secrets.add(ct);
    expect(
      Number(r["ctExp"]) > Date.now() + 23 * 3600_000,
      `${n}: reload ctExp ${String(r["ctExp"])} is under 23 h away`,
    );
  }
  c.state.newRev = rev;
  c.state.newCt = String(ra["ct"]);
  // No rev in the answer (7.1). The edit changed index.html a little: agent_view keeps the warning and has no
  // preview, because the page part's length moved by less than 20 % (7).
  expect(body["rev"] === undefined, `kartka_edit still says rev ${String(body["rev"])}`);
  const view = body["agent_view"];
  expect(
    isObj(view) && Array.isArray(view["warnings"]) && view["preview"] === undefined,
    "agent_view of a small edit is not its warning alone",
  );
  return `version 2, rev ${rev}`;
});

// 6c. Replace with {keep} (9.3, decision 117): kartka_edit replace: true names every file of the new version; the
// files of base_version stay, binary ones included, without re-sending them.
export const editReplace = defineCheck(
  "mcp: kartka_edit replace: true with {keep} -> version 3, the photo unchanged",
  async (c) => {
    const id = need(c.state.id, "artifact id");
    const a = need(c.state.a, "socket A");
    need(c.state.newRev, "version 2");
    // The photo is in version 2 only if its upload worked; {keep} is checked either way.
    const before = c.state.photoBytes;
    const body = await c.mcp.ok("kartka_edit", {
      ref: id,
      base_version: 2,
      replace: true,
      files: [
        { path: "index.html", keep: true },
        { path: PICS, keep: true },
        { path: DOT, keep: true },
        ...(before === undefined ? [] : [{ path: PHOTO, keep: true }]),
      ],
    });
    expect(body["version"] === 3, `version ${String(body["version"])}, want 3`);
    const reload = await a.next("reload");
    expect(reload["version"] === 3, `A: reload version ${String(reload["version"])}`);
    // After the reload is taken, so a failure here leaves no frame for the checks after it. A kept index.html did not
    // change: no agent_view (7).
    expect(body["agent_view"] === undefined, "agent_view for a kept index.html");
    const rev = str(reload["rev"], "reload rev");
    const ct = str(reload["ct"], "reload ct");
    c.secrets.add(ct);
    const page = await c.http(c.frameUrl(id, ct, rev));
    const text = await page.text();
    expect(page.status === 200 && text.includes(MARKER_V2), "the kept index.html lost the version 2 edit");
    const dot = await c.http(`${c.cfg.content}/${id}/${ct}/${rev}/${DOT}`);
    expect(Buffer.from(await dot.arrayBuffer()).equals(Buffer.from(PNG)), `${DOT}: HTTP ${dot.status} or other bytes`);
    if (before === undefined) return `version 3, rev ${rev}; page and ${DOT} kept (no photo: its upload failed above)`;
    const res = await c.http(`${c.cfg.content}/${id}/${ct}/${rev}/${PHOTO}`);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(res.status === 200, `HTTP ${res.status}`);
    expect(Buffer.from(got).equals(Buffer.from(before)), "the kept photo differs from version 1");
    return `version 3, rev ${rev}; photo, ${DOT} and page kept`;
  },
);

// 6d. kartka_publish only creates (decision 117): a call that names an artifact is refused, and never makes a new
// one. This shape (no title, no base_version) can neither create nor replace on an older server either.
export const publishRefRefused = defineCheck("mcp: kartka_publish {ref} is refused; it only creates", async (c) => {
  const id = need(c.state.id, "artifact id");
  const r = await c.mcp.tool("kartka_publish", { ref: id, files: [{ path: "index.html", keep: true }] });
  expect(r.isError && isObj(r.body), `kartka_publish {ref} did not answer an error: ${snippet(r.text)}`);
  const body = r.body as Json;
  expect(
    body["error"] === "invalid" && body["field"] === "ref",
    `kartka_publish {ref}: ${snippet(r.text, 300)}, want invalid with field ref`,
  );
  expect(
    String(body["reason"]).includes("kartka_edit {ref, base_version, files, replace: true}"),
    `the reason does not name the new call: ${snippet(r.text, 300)}`,
  );
  return "invalid, field ref, the reason names kartka_edit replace: true";
});

// 6e. kartka_edit makes no links (decision 117): links, as an old kartka_publish replace sent them, is refused, not
// dropped without a word. base_version 1 is stale here (6c made version 3), so a server without the check answers
// conflict and writes nothing either.
export const editLinksRefused = defineCheck(
  "mcp: kartka_edit with links is refused; link_create makes them",
  async (c) => {
    const id = need(c.state.id, "artifact id");
    const r = await c.mcp.tool("kartka_edit", {
      ref: id,
      base_version: 1,
      replace: true,
      files: [{ path: "index.html", keep: true }],
      links: [{ person: "smoke", level: "view" }],
    });
    expect(r.isError && isObj(r.body), `kartka_edit with links did not answer an error: ${snippet(r.text)}`);
    const body = r.body as Json;
    expect(
      body["error"] === "invalid" && body["field"] === "links",
      `kartka_edit with links: ${snippet(r.text, 300)}, want invalid with field links`,
    );
    expect(
      String(body["reason"]).includes("link_create"),
      `the reason does not name link_create: ${snippet(r.text, 300)}`,
    );
    return "invalid, field links, the reason names link_create";
  },
);

export const filesListUpload = defineCheck("mcp: files_list shows the upload", async (c) => {
  const id = need(c.state.id, "artifact id");
  const fileId = need(c.state.uploadId, "upload");
  const body = await c.mcp.ok("files_list", { ref: id });
  const files = Array.isArray(body["files"]) ? body["files"].filter(isObj) : [];
  const f = files.find((x) => x["id"] === fileId);
  expect(f !== undefined, "upload not listed");
  expect(
    f["type"] === "image/png" && f["size"] === PNG.byteLength,
    `listed as ${String(f["type"])}, ${String(f["size"])} bytes`,
  );
  return `listed with name ${JSON.stringify(f["name"])}`;
});

// 9. Revoke the link: sockets get bye and 4000; data.json, the text view and a forged link learn no reason
// (decision 119): 404 and `bye revoked`, the bytes of a bad token.
export const members = defineCheck("mcp: members (read-only checks)", async (c) => {
  const id = need(c.state.id, "artifact id");
  const list = await c.mcp.ok("link_list", { ref: id });
  const members = Array.isArray(list["members"]) ? list["members"].filter(isObj) : [];
  const me = members[0];
  expect(
    members.length === 1 && me?.["role"] === "author",
    `link_list members ${snippet(JSON.stringify(list["members"]))}`,
  );
  const email = str(me["email"], "members[0].email");
  // Adding the author again changes nothing; the author can never be removed.
  const add = await c.mcp.ok("member", { ref: id, email });
  expect(add["added"] === false, `member add of the author: ${snippet(JSON.stringify(add))}`);
  const r = await c.mcp.tool("member", { ref: id, email, remove: true });
  expect(
    r.isError && isObj(r.body) && r.body["error"] === "forbidden",
    `member remove of the author: ${snippet(r.text)}`,
  );
  return "author listed; re-add is a no-op; removing the author is forbidden";
});

export const linkRevoke = defineCheck("mcp: link_revoke", async (c) => {
  const id = need(c.state.id, "artifact id");
  const linkId = need(c.state.linkId, "link id");
  const body = await c.mcp.ok("link_revoke", { ref: id, link_id: linkId });
  str(body["revoked_at"], "revoked_at");
  return `link ${linkId} revoked`;
});

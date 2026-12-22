// The `guide` tool's text: the contract a page must meet (ARCHITECTURE 6, 7, 10.1). Plain text, not JSON, so
// nothing is escaped. The default answer alone is enough to publish a correct page; the full kartka.d.ts and the
// details for agents are topics fetched only when needed (decision Q52: about 2k tokens once per chat).
// kartka.d.ts is generated from packages/proto/src/page-api.ts, so the types here never drift from rt.

import { DOC_MAX_BYTES, OPS_PER_WRITE_MAX, ROWS_PER_DAY_MAX, UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX } from "@kartka/proto/data";
import { CARD_INLINE_MAX_PX } from "@kartka/proto/viewer";
import KARTKA_D_TS from "../generated/kartka-d.gen.ts";
import { AGENT_HTML_CSP } from "../content.ts";
import {
  ASSET_ENTRY,
  ASSET_MAX_BYTES,
  MANIFEST_MAX_FILES,
  MCP_WRITE_CLIENT_MIN,
  TRASH_TTL_MS,
  UPLOAD_BYTES_PER_SPACE_MAX,
  UPLOAD_DECLARE_MAX,
  UPLOADS_PER_SPACE_MAX,
  VERSION_MAX_BYTES,
} from "../contracts.ts";
import { HOST, ORIGIN } from "../hosts.ts";
import { NON_MEDIA_VERSION_MAX_BYTES, PUBLISH_FILE_MAX_BYTES, PUBLISH_TOTAL_MAX_BYTES } from "../publish.ts";
import { MCP_RESULT_MAX_BYTES } from "./result.ts";

/** Script, style and font hosts the u.kartka CSP allows (ARCHITECTURE 10.1). fetch() to anything else is blocked. */
export const ALLOWED_CDNS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
] as const;

export const GUIDE_TOPICS = ["api", "data", "tools", "upload"] as const;
export type GuideTopic = (typeof GUIDE_TOPICS)[number];

const MB = 1024 * 1024;
const KB = 1024;
const GB = 1024 * MB;
const DAYS = TRASH_TTL_MS / (24 * 60 * 60 * 1000);

/**
 * The chat card in one paragraph of the basics (9.7, Q67), at most 300 bytes: it changes how a page should be laid
 * out (the top shows first) and what kartka.use("local") keeps.
 */
export const CARD_NOTE = `In Claude chat, kartka_publish, kartka_edit and kartka_show also show the page as a live card: under ${CARD_INLINE_MAX_PX} px
tall it shows whole, a taller page shows its top with an Open fully button. Put what matters first.
kartka.use("local") lasts only while the card is open.`;

const BASICS = `# kartka: web pages with live shared data

An artifact is a static web page (${ASSET_ENTRY} plus optional files) that you publish here. People open it by a
personal link on any device. What they enter is saved in the artifact's database and shown live to everyone who
has the page open. You read and write the same data with the data_* tools.

## Make and share
1. Write ${ASSET_ENTRY}: plain HTML and JS, no build step.
2. kartka_publish {title, files: [{path: "${ASSET_ENTRY}", text}]} -> id, version, open_url.
3. link_create {ref: id, person: "Alice", level: "data"} -> that person's URL. "view" only reads; "data" also
   changes data and uploads files. link_revoke stops a link at once.
4. To change the page: kartka_read, then kartka_edit {ref, base_version, edits: [{old, new}]} (each old must occur
   exactly once), or kartka_publish {ref, base_version, files} to replace every file. A stale base_version fails
   with conflict.
5. To see what people entered: data_query {ref, collection}, later with since = the seq it returned.
ref is the artifact id or any URL of it. The owner opens the page at open_url.

${CARD_NOTE}

## Page runtime
Nothing to include: the global \`kartka\` is already loaded first in <head>.
\`\`\`js
const db = await kartka.use("db");          // null when the view has no data
const me = await kartka.me();               // { level: "view" | "data" | "owner", person }
db.collection("tasks").where("done", "==", false).orderBy("at").onSnapshot((snap) => {
  list.replaceChildren(...snap.docs.map((d) => { const li = document.createElement("li"); li.textContent = d.data().title; return li; }));
});
await db.collection("tasks").add({ title: "Bread", done: false, at: Date.now() });
await db.doc("tasks/t1").update({ done: true });   // { ifVersion: snap.version } writes only if unchanged
await db.doc("tasks/t1").delete();
const files = await kartka.use("files");    // null at level "view"
const { id } = await files.upload(blob); // images become 2048 px WebP; store only the id in data
img.src = files.url(id);
const local = await kartka.use("local");    // this device only; localStorage does not persist here
\`\`\`
- Paths: segments of A-Z a-z 0-9 _ - (1-128 characters), at most 8. An even count is a document ("tasks/t1"),
  an odd count a collection. A document is a JSON object up to ${DOC_MAX_BYTES / KB} KiB: one per list item, not
  one growing array.
- update merges nested objects and replaces arrays; {"__delete__": true} removes a field. Last writer wins per field.
- Failures reject with KartkaError; branch on .code: conflict, forbidden, too_large, offline, not_found, invalid,
  rate_limited, expired, revoked.
- window.claude.use is kartka.use, so pages written for claude.use("db") work. All types: guide {topic: "api"}.

## Page rules (the Content-Security-Policy enforces them; a violation just fails in the browser)
- Values from data are text: set them with textContent, never innerHTML, outerHTML, insertAdjacentHTML or
  document.write.
- Scripts, styles and fonts load only inline, from ${ALLOWED_CDNS.join(", ")}, or from your own files by
  relative path (<script src="app.js">, <img src="logo.png">). ES modules and import() work.
- No fetch, XHR or WebSocket to other hosts: data goes through kartka.use("db"). No iframes, popups,
  window.open, cookies or form submission (handle the submit event and call preventDefault). Plain
  <a href="https://..."> links work and open in a new tab.
- Images from other https sites work when the full URL is written in the page's HTML, CSS or JS: the server
  serves them through its image proxy (raster images up to ${ASSET_MAX_BYTES / MB} MB, at most 500 URLs per version).
  In JS set them by property or setAttribute: one inserted by innerHTML is blocked once (an error event) first.
- Never put secrets, API keys or kartka links in a page: everyone with a link can read it.
  kartka_publish refuses files that look like they contain them.
- The exact policy on every HTML file: ${AGENT_HTML_CSP}

## Limits
- ${ASSET_ENTRY} is required; at most ${MANIFEST_MAX_FILES} files and ${VERSION_MAX_BYTES / MB} MB per version. Inline files ({path, text}, {path, base64}):
  ${PUBLISH_FILE_MAX_BYTES / MB} MB each, ${PUBLISH_TOTAL_MAX_BYTES / MB} MB per call. Files that are not media: ${PUBLISH_FILE_MAX_BYTES / MB} MB each, ${NON_MEDIA_VERSION_MAX_BYTES / MB} MB per version. Paths:
  segments of letters, digits and "._-" joined by "/", not starting with "_".
- Bigger files (a photo, a video up to ${ASSET_MAX_BYTES / MB} MB): guide {topic: "upload"}.
- Opened directly, a file that is not HTML, an image, audio or video downloads; loading it from the page works.
- Uploads from the page and kartka_upload files: up to 25 MB each, ${UPLOAD_BYTES_PER_DAY_MAX / GB} GB and ${UPLOAD_FILES_PER_DAY_MAX.toLocaleString("en-US")} files per artifact per UTC day.
- Pages may change at most ${ROWS_PER_DAY_MAX.toLocaleString("en-US")} documents (an upload counts as one) per artifact per UTC day, a guard
  against a runaway page; past any ceiling writes or uploads fail with rate_limited until 00:00 UTC. data_write
  does not count.
- One tool answer is at most ${MCP_RESULT_MAX_BYTES / KB} KB; longer reads come in pages (a cursor or next_offset).

## More: guide {topic}
- "api": the full kartka.d.ts of the page runtime.
- "data": data as an agent: versions, conflicts, change feeds, paging, large documents.
- "tools": every tool with its arguments and errors.
- "upload": photos, videos and other big files from your shell.`;

const DATA = `# Data for agents

Documents
- data_get {ref, path} -> {doc: {path, id, data, v, seq}, seq}; doc is null when it does not exist. v is the
  document's version, seq the artifact's latest change number.
- data_write {ref, ops: [{op: "set" | "update" | "delete", path, data?, ifVersion?}], writeId?}: up to
  ${OPS_PER_WRITE_MAX} ops, all or nothing. ifVersion is required for documents that exist (0 = must not exist); a
  mismatch fails the whole write with conflict and current (the stored document, or a stub when it is large).
  Returns versions (each op's new v, in op order) and seq.

Retrying a write
- writeId "<client>.<n>" makes a retry safe. Pick client once per conversation: ${MCP_WRITE_CLIENT_MIN}+ random characters of
  A-Z a-z 0-9 _ -. Give every new write a new n (1, 2, 3...); never reuse one for a different write.
- If a call fails or gets no answer, send it again unchanged before writing those documents again. If it was
  applied, the answer has replayed: true and the documents' current versions; nothing is written twice.
- Without writeId, a retry of a write that was applied usually fails with conflict.

Queries and change feeds
- data_query {ref, collection, where?, orderBy?, limit?} reads one collection's documents (not subcollections).
  where: [{field, op, value}] with op ==, !=, <, <=, >, >=, in, array-contains; field may be nested ("a.b").
  orderBy: {field, dir: "asc" | "desc"}; missing fields come last, then by type null < boolean < number <
  string < array < object. Without orderBy: by document id. limit is the page size.
- Keep the seq of the result. data_query {ref, collection, since: seq} later returns only the changes after it,
  in seq order, deletions included (deleted: true). With where, left lists changed documents that no longer
  match: drop them. reset: true means your copy is too old: drop it; this result is a full read. since does
  not combine with orderBy.

Paging
- One answer is at most ${MCP_RESULT_MAX_BYTES / KB} KB. When more follows, the result has a cursor and no seq: call again with the
  same arguments plus cursor. The last page has no cursor and has seq: poll from it next time. For a full read
  that is the seq of its first page, so nothing that changed while you paged is lost.
- A document too large for a page comes as {path, v, seq, size, truncated: true} (size: bytes of its JSON).
  data_get {ref, path, offset: 0} returns a JSON header line, then the document's JSON text; call again with
  offset = next_offset until the header has none, join the pieces and JSON.parse them. If v changes between
  pieces, start again. data_get also answers this way for any document too large for one answer.

Without MCP
- A person's link plus data.json (${ORIGIN.shell}/<id>/<token>/data.json) returns the same data as
  JSON at that link's level: ?collection=, ?since=; pages of about 2 MB with more and after. Next page: a full
  read (reset: true too) adds ?after=; a change feed sends ?since=<that page's seq>&after=.`;

const TOOLS = `# Tools

ref: the artifact id, or any URL of it (a person's link, an owner link, open_url). With a person's link you act
at that link's level, even on artifacts you are not a member of.
A result with a cursor has more: call again with the same arguments plus cursor.

Pages
- kartka_publish {title, files} creates; {ref, base_version, files, title?} replaces every file. Files are
  {path, text}, {path, base64}, {path, upload} (an id from kartka_upload) or {path, keep: true} (the file of
  base_version). -> id, version, rev, open_url, files.
- kartka_edit {ref, base_version, path?, edits?: [{old, new}], files?, delete?}: exact replacements in one file
  (default ${ASSET_ENTRY}), in order; files adds or replaces files (as in kartka_publish, without keep); delete
  removes paths (never ${ASSET_ENTRY}). Every other file is kept. One new version; each old must occur exactly once.
- kartka_upload {ref?, files: [{path, size, sha256, type?}]}: up to ${UPLOAD_DECLARE_MAX} files to send by HTTP PUT. Details:
  guide {topic: "upload"}.
- kartka_read {ref, path?, offset?, limit?}: a JSON header line, then the file's text (a binary file: the header
  only, binary: true). offset and limit count characters; when the header has next_offset, call again with
  offset = next_offset. The header of the first piece lists the files.
- kartka_show {ref}: shows the artifact as a live card in Claude chat (kartka_publish and kartka_edit show one too).
  -> id, title, version, open_url (a person's link when ref was one).
- kartka_list {query?, trashed?, cursor?}: your artifacts and those shared with you, newest first.
- kartka_delete {ref}: author only; moves the artifact to the trash for ${DAYS} days, links stop at once.
  kartka_restore {ref} brings it back.

Sharing
- link_create {ref, person, level: "view" | "data", expires_in?}: a URL for that one person (expires_in in
  seconds). link_list {ref, cursor?} shows every link with its URL again; link_revoke {ref, link_id} stops one
  at once and closes its open pages.
- link_log {ref, link_id?, since?, limit?, cursor?}: who opened the artifact and when, newest first, kept about
  3 months. since: ISO time or epoch ms.
- member_add {ref, email}: author only. Another kartka owner (an email your Access policy admits) becomes an
  editor: full rights except delete, restore and members; the artifact shows in their kartka_list. Returns members.
- member_remove {ref, email}: the author removes an editor; an editor passes their own email to leave. Access ends
  at once and their open pages close. The author cannot be removed. link_list {ref} also lists the members.

Data
- data_get, data_query, data_write: guide {topic: "data"}.
- files_list {ref, cursor?}: files people uploaded, with download URLs valid for 24 hours.

Errors come back as {error, ...details, hint}: not_found, revoked, expired, trashed, forbidden, invalid (fix
the argument), too_large, conflict (re-read; it carries the current version or document), exists,
secret_detected (remove the secret, publish again), edit_not_found, edit_ambiguous, rate_limited (an upload
ceiling), unsupported_media (convert the file), internal (retrying may help).`;

const UPLOAD = `# Upload: photos, videos and big files

Inline base64 is at most ${PUBLISH_FILE_MAX_BYTES / MB} MB a file. Send bigger media (up to ${ASSET_MAX_BYTES / MB} MB) from your shell:
1. Per file: sha256sum FILE and stat -c %s FILE (or wc -c < FILE).
2. kartka_upload {ref?, files: [{path: "photos/cat.jpg", size, sha256}]}, up to ${UPLOAD_DECLARE_MAX} files. The extension
   decides the type. With ref only that artifact may use them.
3. Run each answer's curl line: curl --fail-with-body -sS -X PUT -H 'Content-Type: <type>' --data-binary @FILE
   '<url>'. A refusal prints its reason. The url works for 15 minutes; a wrong size or sha256 is refused and the
   url stays usable.
4. Within 24 hours: kartka_publish or kartka_edit with files: [{path, upload: "<id>"}]. To republish without
   sending them again: {path, keep: true} in kartka_publish; kartka_edit keeps what it does not change.
- Send the original: do not compress or resize. Convert HEIC to JPEG at full size first.
- The server removes location and camera data from photos and videos; orientation stays. A photo inlined as a
  data:image URI in a text file is refused when it carries such data: upload it and use its path.
- curl fails with a proxy 403 or "connection refused": your sandbox cannot reach ${HOST.shell}. Tell the
  person to add ${HOST.shell} to the allowed domains in their Claude or Duet settings, then try again.
- Per person: ${UPLOADS_PER_SPACE_MAX} uploads and ${UPLOAD_BYTES_PER_SPACE_MAX / GB} GB in 24 hours. Files that are not media: ${PUBLISH_FILE_MAX_BYTES / MB} MB.`;

// Four backticks: the doc comments inside kartka.d.ts contain their own code fences.
function apiText(): string {
  return `# kartka.d.ts: types of the page runtime

Add \`// @ts-check\` and a reference to this file in your editor to type-check a page's JS.

\`\`\`\`ts
${KARTKA_D_TS}
\`\`\`\``;
}

/** The default answer (no topic) or one topic. */
export function guideText(topic?: GuideTopic): string {
  switch (topic) {
    case undefined:
      return BASICS;
    case "api":
      return apiText();
    case "data":
      return DATA;
    case "tools":
      return TOOLS;
    case "upload":
      return UPLOAD;
  }
}

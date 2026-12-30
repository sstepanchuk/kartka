// The `guide` tool's text: the contract a page must meet (ARCHITECTURE 6, 7, 10.1). Plain text, not JSON, so
// nothing is escaped. The default answer alone is enough to publish a correct page; the full kartka.d.ts and the
// details for agents are topics fetched only when needed (decision Q52: about 2k tokens once per chat).
// kartka.d.ts is generated from packages/proto/src/page-api.ts, so the types here never drift from rt.

import {
  DOC_MAX_BYTES,
  OPS_PER_WRITE_MAX,
  ROWS_PER_DAY_MAX,
  UPLOAD_BYTES_PER_DAY_MAX,
  UPLOAD_FILES_PER_DAY_MAX,
} from "@kartka/proto/data";
import { CARD_INLINE_MAX_PX } from "@kartka/proto/viewer";
import KARTKA_D_TS from "../generated/kartka-d.gen.ts";
import { AGENT_HTML_CSP } from "../edge/headers.ts";
import { EDGES_MAX, MCP_WRITE_CLIENT_MIN, TRASH_TTL_MS } from "../contracts/artifact-rpc.ts";
import { UPLOAD_DECLARE_MAX } from "../contracts/space-rpc.ts";
import { MCP_RESULT_MAX_BYTES, UPLOAD_BYTES_PER_SPACE_MAX, UPLOADS_PER_SPACE_MAX } from "../contracts/quotas.ts";
import { ASSET_PATH_MAX } from "@kartka/proto/files";
import { ASSET_ENTRY, ASSET_MAX_BYTES, MANIFEST_MAX_FILES, VERSION_MAX_BYTES } from "../contracts/r2-keys.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { DAY_MS } from "../lib/time.ts";
import { NON_MEDIA_VERSION_MAX_BYTES, PUBLISH_FILE_MAX_BYTES, PUBLISH_TOTAL_MAX_BYTES } from "../publish/inputs.ts";

/** Script, style and font hosts the u.kartka CSP allows (ARCHITECTURE 10.1). fetch() to anything else is blocked. */
export const ALLOWED_CDNS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
] as const;

export const GUIDE_TOPICS = ["api", "data", "tools", "upload", "limits", "links", "nav"] as const;
type GuideTopic = (typeof GUIDE_TOPICS)[number];

const MB = 1024 * 1024;
const KB = 1024;
const GB = 1024 * MB;
const DAYS = TRASH_TTL_MS / DAY_MS;

/**
 * The chat card in one paragraph of the basics (9.7, Q67), at most 300 bytes: when a card shows (decision 117: on a
 * create and on request; an edit updates the card in place), how a page should be laid out (the top shows first) and
 * how long localStorage lasts.
 */
export const CARD_NOTE = `In Claude chat, kartka_publish shows the page as a live card, kartka_edit updates it, and kartka_show shows
it again when asked. Under ${CARD_INLINE_MAX_PX} px tall it shows whole, else its top with an Open fully button.
Put what matters first. localStorage lasts only while the card is open.`;

// The base: at most 6 KiB (decision 79; test/mcp/budget.test.ts), as every chat that writes a page loads it. Its "Page
// runtime" listener updates rows in place by id (decision 115). apps/shell/test/dom/bridge-integration.test.ts cuts
// that statement out of this text (from the line that starts "db.collection(" to the line "});") and runs it as a page;
// README.md shows the same statement. It finds a row with getElementById: an ID selector (querySelector("#t-...")) is
// case-insensitive in a page without a doctype opened by link (quirks mode), and data ids are case-sensitive.
const BASICS = `# kartka: web pages with live shared data

An artifact is a static web page (${ASSET_ENTRY} plus optional files). People open it by a personal link. What
they enter is saved in its database and shown live to all who have it open. The data_* tools read and
write it.

## Make and share
1. Write ${ASSET_ENTRY}: plain HTML and JS, no build step.
2. kartka_publish {title, files: [{path: "${ASSET_ENTRY}", text}], links: [{person: "Alice", level: "data"}]}
   -> id, version, open_url and Alice's url. "view" only reads; "data" also writes data and uploads files.
   Later: link_create adds a link, link_revoke stops one at once.
3. To change the page: kartka_read {ref, find: "<text>"} shows where; then kartka_edit {ref,
   base_version, edits: [{old, new}]}. A stale base_version fails with conflict.
4. To see what people entered: data_query {ref} lists the collections, then data_query {ref, collection}.

${CARD_NOTE}

## Page runtime
Nothing to include: the global \`kartka\` is loaded first.
\`\`\`js
const db = await kartka.use("db"); // null when the view has no data
const me = await kartka.me(); // { level: "view" | "data" | "owner", person }
db.collection("tasks").where("done", "==", false).orderBy("at").onSnapshot((snap) => {
  const ids = new Set(snap.docs.map((d) => "t-" + d.id));
  for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();
  snap.docs.forEach((d, k) => { // in place: scroll and focus stay
    const id = "t-" + d.id, li = document.getElementById(id) ?? document.createElement("li");
    li.id = id; li.textContent = d.data().title;
    if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
  });
});
await db.collection("tasks").add({ title: "Bread", done: false, at: Date.now() });
await db.doc("tasks/t1").update({ done: true }); // { ifVersion: d.version } writes only if unchanged
await db.doc("tasks/t1").delete();
const files = await kartka.use("files"); // null at level "view"
const { id } = await files.upload(blob); // images become 2048 px WebP; store only the id in data
img.src = files.url(id);
localStorage.setItem("filter", "done"); // as in a browser: this page, this device, 64 KiB
\`\`\`
- Paths: up to 8 segments of A-Z a-z 0-9 _ -. An even count is a document ("tasks/t1"), an odd count a
  collection. A document is a JSON object up to ${DOC_MAX_BYTES / KB} KiB: one per list item, not a growing array.
- update merges nested objects and replaces arrays; {"__delete__": true} removes a field. Last writer wins per field.
- A top-left header takes padding-top: var(--kartka-top, 0px) for Back.
- Failures reject with KartkaError; branch on .code: conflict, forbidden, too_large, offline, not_found, invalid,
  rate_limited, expired, revoked. window.claude.use is kartka.use. All types: guide {topic: "api"}.

## Page rules (the CSP enforces them; a violation fails)
- Values from data are text: set them with textContent, never innerHTML, outerHTML, insertAdjacentHTML or
  document.write.
- Scripts, styles and fonts load only inline, from ${ALLOWED_CDNS.join(", ")}, or from your files by
  relative path (<script src="app.js">, <img src="logo.png">). ES modules and import() work.
- No fetch, XHR or WebSocket to other hosts: data goes through kartka.use("db"). No iframes, popups,
  window.open, cookies or form submission (handle submit, call preventDefault). Plain
  <a href="https://..."> links open in a new tab.
- Images from other https sites work when the full URL is written in HTML, CSS or JS (a raster-only
  image proxy). In JS set them by property or setAttribute.
- Never put secrets, API keys or kartka links in a page: anyone with a link reads it; kartka_publish
  refuses them.
- Link to your other pages with <a href="kartka:ID"> (kartka:ID#ROW for one row); it holds no token. A link to
  this page then also opens that page if it has <meta name="kartka-reach" content="view">: a tap opens it in
  place, Back returns, AI chats read it too. guide {topic: "links"}.
- The exact policy: guide {topic: "limits"}.

## Pages that AI chats can read
AI chats run no JavaScript: they read HTML and data as text.
- Write text in HTML (headings, lists, tables). Text only a script writes is lost.
- Put lists in JSON islands. Give each row a unique "id" (A-Z a-z 0-9 _ -). Use it as the id of the row's
  state document: the view shows it in the row.
- Optional: notes say what the data means (up to 2,000 characters, no "{{").
- Add <meta name="description" content="...">. Put photos in files, not data: URLs.
\`\`\`html
<script type="application/json" id="items">[{"id":"bread","name":"Bread"},{"id":"milk","name":"Milk"}]</script>
<script type="text/markdown" data-k-notes>ticks/<item id> with done: true means bought.</script>
<script>const items = JSON.parse(document.getElementById("items").textContent);
// a tick: db.doc("ticks/" + item.id).set({ done: true })</script>
\`\`\`
kartka_publish and kartka_edit may return agent_view: warnings to fix and a preview.

## Views and Back
Show a view and call history.pushState(state, "", "#v"), or dialog.showModal(). On popstate show
e.state's view. Close with history.back(). Back closes views. <a href="#id"> and <img data-k-zoom>
work. Update rows in place by id.

## Limits
- At most ${MANIFEST_MAX_FILES} files and ${VERSION_MAX_BYTES / MB} MB per version.
- Inline files ({path, text}, {path, base64}): ${PUBLISH_FILE_MAX_BYTES / MB} MB each; bigger media: guide {topic: "upload"}.
- Past a daily ceiling, writes and uploads fail with rate_limited until 00:00 UTC: guide {topic: "limits"}.

## More: guide {topic}
- "data": versions, conflicts, change feeds, paging, big documents.
- "tools": each tool, its arguments and errors.
- "limits": sizes, file paths, files opened directly, image proxy, daily ceilings, the CSP.
- "links": links between your pages, with an example.
- "nav": views, Back, the photo viewer, scroll.`;

const DATA = `# Data for agents

Documents
- data_get {ref, path} -> {doc: {v, data}, seq}; doc is null when it does not exist. v is the document's
  version, seq the artifact's latest change number.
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
- data_query {ref} lists the collections (nested ones too) with their document counts; cut: true means there
  were too many to count all.
- data_query {ref, collection, where?, orderBy?, limit?} reads one collection's documents (not subcollections):
  docs: [{id, v, data}], where id is the last segment of the path (path = collection/id).
  where: [{field, op, value}] with op ==, !=, <, <=, >, >=, in, array-contains; field may be nested ("a.b").
  orderBy: {field, dir: "asc" | "desc"}; missing fields come last, then by type null < boolean < number <
  string < array < object. Without orderBy: by document id. limit is the page size.
- Keep the seq of the result. data_query {ref, collection, since: seq} later returns only the changes after it,
  in seq order, deletions included ({id, v, deleted: true}). With where, left lists the ids of changed documents
  that no longer match: drop them. reset: true means your copy is too old: drop it; this result is a full read.
  since does not combine with orderBy.

Paging
- One answer is at most ${MCP_RESULT_MAX_BYTES / KB} KB. When more follows, the result has a cursor and no seq: call again with the
  same arguments plus cursor. The last page has no cursor and has seq: poll from it next time. For a full read
  that is the seq of its first page, so nothing that changed while you paged is lost.
- A document too large for a page comes as {id, v, size, truncated: true} (size: bytes of its JSON).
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
A result with a cursor has more: call again with the same arguments plus cursor. cut: true means the answer is
partial and has no cursor (counts are lower bounds): narrow it (link_log link_id or since, data_query collection).

Pages
- kartka_publish {title, files, links?} creates an artifact; it never takes ref (kartka_edit changes one). Files
  are {path, text}, {path, base64} or {path, upload} (an id from kartka_upload). -> id, version, open_url, agent_view.
  links: [{person, level, expires_in?}] (up to 20, as in link_create) makes share links after the publish:
  -> links: [{person, link_id, url}], in order; one that failed is {person, error, reason}: make it with
  link_create. In Claude chat a live card shows the new page.
- kartka_edit {ref, base_version, path?, edits?: [{old, new}], files?, delete?}: exact replacements in one file
  (default ${ASSET_ENTRY}), in order; files adds or replaces files (entries as in kartka_publish); delete removes
  paths (never ${ASSET_ENTRY}). Every other file is kept. One new version; each old must occur exactly once.
- kartka_edit {ref, base_version, files, replace: true, title?}: files is the whole new file set (with
  ${ASSET_ENTRY}); every file it does not name is deleted. {path, keep: true} keeps the file of base_version
  without sending it again; {path, upload} works too. title renames. Not with edits, path or delete; no links
  (link_create makes them).
- kartka_edit shows no new card: the card already in the chat updates itself, and so does every older card.
- agent_view (only for a new or changed ${ASSET_ENTRY}, with what applies): warnings [{code, where?, fix}];
  preview, the start of what an AI chat reads without JavaScript, for a new or much changed page; chars, its
  size, with content_in_script or content_dropped. Codes: island_invalid, island_shape, island_ids,
  content_in_script, content_duplicated, content_dropped, orphan_state, no_description, inline_media, and for
  kartka: links unknown_card, not_yours, not_reachable (guide {topic: "links"}). They never block a publish; "{{"
  in a data-k-notes block does (invalid).
- kartka_upload {ref?, files: [{path, size, sha256, type?}]}: up to ${UPLOAD_DECLARE_MAX} files to send by HTTP PUT. Details:
  guide {topic: "upload"}.
- kartka_read {ref}: an outline: a JSON header line that lists the files ({path, size, sha}; files_more counts the
  files a long list leaves out, see its hint), then the page as AI chats read it (text, notes, islands with rows,
  fields and first ids). Not the HTML: path or find reads that.
- kartka_read {ref, path?, offset?, limit?, find?, around?, known_version?, raw?}: a JSON header line, then the
  file's text (default ${ASSET_ENTRY}; a binary file: the header only, binary: true). Inline base64 over 1 KB
  shows as "…[<n> KB elided]"; raw: true keeps it. offset and limit count characters of that text; when the
  header has next_offset, call again with offset = next_offset. The first piece has the title.
  find: the matches, each as a line @<offset> and the text around it (around characters, default 150).
  known_version: the version you read this file at; if it is still current, a read without find or offset answers
  {unchanged: true} and no text, else compare each file's sha.
- kartka_show {ref}: shows the artifact as a live card in Claude chat. Call it only when the person asks to see
  it (kartka_publish shows one by itself). -> id, title, version, open_url (a person's link when ref was one).
- kartka_list {query?, trashed?, cursor?}: your artifacts and those shared with you (role: editor), newest
  first; open_url is given once, with <id> for each artifact's id.
- kartka_trash {ref, restore?}: author only; moves the artifact to the trash for ${DAYS} days, links stop at once.
  restore: true brings it back.

Sharing
- link_create {ref, person, level: "view" | "data", expires_in?}: a URL for that one person (expires_in in
  seconds). link_list {ref, cursor?} shows every link with its URL again; link_revoke {ref, link_id} stops one
  at once and closes its open pages.
- link_log {ref, link_id?, since?, events?, limit?, cursor?}: who opened the artifact, kept about 3 months: one
  row per link or member with opens, first, last, via and countries. events: true lists each open, newest first,
  limit per page. since: ISO time or epoch ms.
- member {ref, email}: author only. Another kartka owner (an email your Access policy admits) becomes an editor:
  full rights except kartka_trash and member; the artifact shows in their kartka_list. Returns members.
- member {ref, email, remove: true}: the author removes an editor; an editor passes their own email to leave.
  Access ends at once and their open pages close. The author cannot be removed. link_list {ref} also lists the
  members.

Data
- data_get, data_query, data_write: guide {topic: "data"}.
- files_list {ref, cursor?}: files people uploaded; a file's URL is url_base + its id, valid for 24 hours.

Errors come back as {error, ...details}, with reason or hint naming the next step: not_found, revoked, expired,
trashed, forbidden, invalid (fix the argument), too_large, conflict (re-read; it carries the current version or
document), exists, secret_detected (remove the secret, publish again), edit_not_found, edit_ambiguous,
rate_limited (an upload ceiling), unsupported_media (convert the file), internal (retrying may help).`;

const UPLOAD = `# Upload: photos, videos and big files

Inline base64 is at most ${PUBLISH_FILE_MAX_BYTES / MB} MB a file. Send bigger media (up to ${ASSET_MAX_BYTES / MB} MB) from your shell:
1. Per file: sha256sum FILE and stat -c %s FILE (or wc -c < FILE).
2. kartka_upload {ref?, files: [{path: "photos/cat.jpg", size, sha256}]}, up to ${UPLOAD_DECLARE_MAX} files. The extension
   decides the type. With ref only that artifact may use them.
3. Run each answer's curl line: curl --fail-with-body -sS -X PUT -H 'Content-Type: <type>' --data-binary @FILE
   '<url>'. A refusal prints its reason. The url works for 15 minutes; a wrong size or sha256 is refused and the
   url stays usable.
4. Within 24 hours: kartka_publish or kartka_edit with files: [{path, upload: "<id>"}]. kartka_edit keeps what
   it does not change. With replace: true it keeps only the files it names: {path, keep: true} keeps one
   without sending it again.
- Send the original: do not compress or resize. Convert HEIC to JPEG at full size first.
- The server removes location and camera data from photos and videos; orientation stays. A photo inlined as a
  data:image URI in a text file is refused when it carries such data: upload it and use its path.
- curl fails with a proxy 403 or "connection refused": your sandbox cannot reach ${HOST.shell}. Tell the
  person to add ${HOST.shell} to the allowed domains in their Claude or Duet settings, then try again.
- Per person: ${UPLOADS_PER_SPACE_MAX} uploads and ${UPLOAD_BYTES_PER_SPACE_MAX / GB} GB in 24 hours. Files that are not media: ${PUBLISH_FILE_MAX_BYTES / MB} MB.`;

// Moved out of the basics (7.1, decision 79): an agent needs these numbers only when it nears one.
const LIMITS = `# Limits

Per version
- ${ASSET_ENTRY} is required; at most ${MANIFEST_MAX_FILES} files and ${VERSION_MAX_BYTES / MB} MB in all. Paths: up to ${ASSET_PATH_MAX} characters, segments of
  letters, digits and "._-" joined by "/", not starting with "_".
- Files that are not media (text and unknown types): ${PUBLISH_FILE_MAX_BYTES / MB} MB each, ${NON_MEDIA_VERSION_MAX_BYTES / MB} MB in all.
- Media (images except SVG, fonts, audio, video, wasm, PDF): up to ${ASSET_MAX_BYTES / MB} MB each through kartka_upload; inline, as
  any file, ${PUBLISH_FILE_MAX_BYTES / MB} MB.
- Opened directly, a file that is not HTML, an image, audio or video downloads; loading it from the page works.
- Images from other https sites: raster images up to ${ASSET_MAX_BYTES / MB} MB, at most 500 URLs per version. In JS set them
  by property or setAttribute: one inserted by innerHTML is blocked once (an error event) first.

Per call
- kartka_publish and kartka_edit: inline files ({path, text}, {path, base64}) ${PUBLISH_FILE_MAX_BYTES / MB} MB each, ${PUBLISH_TOTAL_MAX_BYTES / MB} MB in all.
- kartka_upload: up to ${UPLOAD_DECLARE_MAX} files. data_write: up to ${OPS_PER_WRITE_MAX} ops.
- One tool answer is at most ${MCP_RESULT_MAX_BYTES / KB} KB; longer reads come in pages (a cursor or next_offset).

Ceilings (past one, the call fails with rate_limited)
- Per artifact per UTC day, until 00:00 UTC: uploads from the page and kartka_upload files (up to ${ASSET_MAX_BYTES / MB} MB each),
  ${UPLOAD_BYTES_PER_DAY_MAX / GB} GB and ${UPLOAD_FILES_PER_DAY_MAX.toLocaleString("en-US")} files; documents that pages change, ${ROWS_PER_DAY_MAX.toLocaleString("en-US")} (an upload counts as one), a
  guard against a runaway page. data_write does not count.
- Per person: ${UPLOADS_PER_SPACE_MAX} uploads and ${UPLOAD_BYTES_PER_SPACE_MAX / GB} GB declared with kartka_upload in 24 hours; the error says when the
  oldest frees.

Content-Security-Policy of every HTML file
${AGENT_HTML_CSP}`;

// ARCHITECTURE 4.11, 6 and 9.13 for authors. A tap on a kartka: link opens the linked card in place, in the same tab,
// and Back returns to this card as it was (9.13); in AI chats the tap opens the browser, and the text view lists the
// URLs.
const LINKS = `# Links between your pages

Write <a href="kartka:ID">Borscht</a>, or kartka:ID#ROW to point at one row (ROW: 1-64 of A-Z a-z 0-9 _ -).
ID is a page id from kartka_list. Every kartka:ID in the version's text files counts: in HTML, in a JSON island
value, in a script. At most ${EDGES_MAX} pages count, in the order they first appear. A link holds no token: it
is safe in a page.

In the browser
- A tap opens the linked page in place, at the element with id ROW (also one a script adds), marked for 2 s.
  Back returns to this page as it was.
- Only <a href> opens pages, not location or window.open.
- A page they cannot open: a short note, no change. In Claude chat a tap opens the browser.

Who opens a linked page
- A person with a link to this page opens a linked page through it, at their link's level or lower.
- The linked page must agree: its ${ASSET_ENTRY} has <meta name="kartka-reach" content="view">, or "data" to also
  let them change its data and upload files. Without it, links open the page for nobody.
- The member who adds a link must be able to open the linked page; the link stays theirs while it is in the page.
  To take it over, publish without it, then add it again.
- An owner of this page who is also an owner of the linked page opens it with full rights.
- One step only: from a linked page, a person reaches only this page and the pages that this page links to.
- Only the current version's links count. link_revoke, kartka_trash, member with remove: true and a publish
  without the link close the linked pages at once.

Example: a shopping list and recipes
1. Publish the recipes with <meta name="kartka-reach" content="view"> and id="borscht" on that recipe.
2. Publish the list with links: [{person: "Alice", level: "data"}]; next to beets put
   <a href="kartka:r7m2k9q4x1ba#borscht">Borscht</a>. Alice taps it; Back returns her to the list where
   she was.

kartka_publish and kartka_edit warn in agent_view about links that you added: unknown_card (not a page you can
open), not_yours (another owner's page: it works only while you can edit it), not_reachable (no kartka-reach meta).`;

/**
 * Views, Back and scroll (ARCHITECTURE 6 and 9.12): the details behind the base's "Views and Back", and a rows
 * example with the reason for it. The viewer example keeps getAttribute("src"), the path as written: img.src holds
 * the content token and the rev, which change with each new version. Its Esc handler calls history.back(), so rt's
 * Esc rule sees a history call and steps only once. The rows example has the lines of the base's listener in the
 * same order (decision 115): gone rows go first, so a deletion moves no other row. The shell test runs it as a page.
 */
const NAV = `# Views, Back and scroll

One history
- A page shares one Back history with its tab; in Claude chat the card has its own back button.
  history.pushState, replaceState, back(), forward(), go(n), <a href="#id"> links and links to this page's
  other .html files join it. Back never leaves the page: at its first entry, history.back() shows the page
  with no view open.
- Show a view when you push its entry (pushState fires no popstate). Show and hide views in the popstate
  handler; a close button calls history.back(). After a reload or a new version the page gets popstate with the
  saved state.
- Push one entry per tap; without a recent tap a push only replaces the current entry.
- The state is small JSON (at most 16 KB). Never put file URLs in it: they change with each new version.
  Store an index or the path as written, such as "p1.webp".
- dialog.showModal() adds an entry: Back and Esc close the dialog, and closing it removes the entry.
  <details>, popovers and dialog.show() add none.
- Esc closes the top view pushed with a state (not null) when the page leaves the key alone. A page that
  handles Esc for a view calls history.back() there, or preventDefault() for another use. Close functions
  must also work on a closed view.
- At start, read location.hash: it comes from the address, so use it only as a key (getElementById, a lookup),
  never as HTML or code. The address shows it as a path (#week-2 is .../week-2), so a copy opens that view.
- Avoid location.hash =, location.href = and navigation.navigate(): after a new version Back cannot close
  their entries. Keep views in the hash or the state, not in the query or the path.
- Opened from another page, the page shows a back button over its top-left corner. A header there takes
  padding-top: var(--kartka-top, 0px) (52px then, else 0px), so the button covers nothing.

Share button
- In a click handler, kartka.share() does what kartka's Share button does; kartka.share({ place: "week-2" })
  shares that view (a hash without "#"). It resolves "opened", "copied" or "unavailable"; the page never gets
  the address. Show the button only if await kartka.canShare() (false for a person who opened a link).

Photo viewer with no script
- <img src="p1.webp" alt="Kitchen" data-k-zoom> opens full screen on a tap: pinch or double-tap to zoom,
  swipe to the next photo, Back, Esc or the close button to close. Images with the same data-k-zoom value
  form one group, for example data-k-zoom="garden".

Example: your own viewer
<div id="gallery"><img src="p1.webp" alt="Kitchen"><img src="p2.webp" alt="Garden"></div>
<div id="viewer" hidden><img id="big" alt=""><button id="close">Close</button></div>
<script>
const viewer = document.getElementById("viewer"), big = document.getElementById("big");
const show = (src) => { if (src) big.src = src; viewer.hidden = !src; };
document.getElementById("gallery").addEventListener("click", (e) => {
  const src = e.target.getAttribute("src");
  if (src) { history.pushState({ photo: src }, "", "#photo"); show(src); }
});
addEventListener("popstate", (e) => show(e.state?.photo));
document.getElementById("close").addEventListener("click", () => history.back());
addEventListener("keydown", (e) => { if (e.key === "Escape" && !viewer.hidden) history.back(); });
</script>

Scroll
- After a new version, a reload or Back the page comes back at the same place. Let the document scroll,
  not a box in it (no height: 100vh with overflow: auto).
- Put ids on rows ("t-" + data id, so no other element matches) and update rows in place by id; do not
  rebuild a list. Remove gone rows first: a moved row loses the focus. The browser then keeps the visible
  row still when data changes:
const ids = new Set(snap.docs.map((d) => "t-" + d.id));
for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();
snap.docs.forEach((d, k) => {
  const id = "t-" + d.id, li = document.getElementById(id) ?? document.createElement("li");
  li.id = id; li.textContent = d.data().title;
  if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
});`;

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
    case "nav":
      return NAV;
    case "tools":
      return TOOLS;
    case "upload":
      return UPLOAD;
    case "limits":
      return LIMITS;
    case "links":
      return LINKS;
  }
}

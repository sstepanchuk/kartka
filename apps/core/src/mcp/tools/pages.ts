// The page tools (ARCHITECTURE 7.1, 9.8): the guide, publish and edit, the uploads they take, reading a page, the
// list and the trash. Every tool answers with one text block under MCP_RESULT_MAX_BYTES (longer reads page with a
// cursor or next_offset), never structuredContent (the card parses the same text), and reports expected failures as
// tool errors `{ error, ...details }`. kartka_upload (9.8) only declares files: the bytes go by HTTP PUT to the shell
// host, never through MCP.

import type { ArtifactId } from "@kartka/proto/ids";
import { ORIGIN } from "@kartka/site/hosts";
import { cardUrl } from "@kartka/site/address";
import * as z from "zod";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { TRASH_TTL_MS, type ArtifactMeta } from "../../contracts/artifact-rpc.ts";
import { MCP_RESULT_MAX_BYTES, UPLOAD_BYTES_PER_SPACE_MAX, UPLOADS_PER_SPACE_MAX } from "../../contracts/quotas.ts";
import { ASSET_PATH_RE } from "@kartka/proto/files";
import { ASSET_ENTRY, ASSET_MAX_BYTES, assetContentType, type Manifest } from "../../contracts/r2-keys.ts";
import type { McpDeps } from "../../deps.ts";
import { UPLOAD_DECLARE_MAX, type UploadDeclare } from "../../contracts/space-rpc.ts";
import { SHA256_RE } from "../../lib/bytes.ts";
import { logFailure } from "../../lib/log.ts";
import { iso } from "../../lib/time.ts";
import { formatUploadToken } from "../../lib/upload-token.ts";
import { isBinaryType, isTextType, prepareFiles, PUBLISH_FILE_MAX_BYTES } from "../../publish/inputs.ts";
import { editArtifact } from "../../publish/edit.ts";
import { publishNew, publishReplace, type PublishResult } from "../../publish/pipeline.ts";
import { decodeText, elide, readAsset, readCached, readCacheKey } from "../../publish/read-cache.ts";
import { loadExtract } from "../../view/extract/cache.ts";
import type { Extract } from "../../view/extract/model.ts";
import { readAs, ownerAs, refused } from "../access.ts";
import { denied } from "../errors.ts";
import { GUIDE_TOPICS, guideText } from "../guide.ts";
import { chunkArgs, chunkBudget, CURSOR_KIND, keyCursor, keysetPage, pack, sliceText } from "../page.ts";
import { FIND_AROUND_DEFAULT, FIND_AROUND_MAX, FIND_MAX, FIND_NONE, findSnippets, outlineText } from "../read.ts";
import { jsonBytes, ok, okChunk, okText, type Structured } from "../result.ts";
import { assetPath, cursor, limit, offset, ref } from "../schema.ts";
import { DESTRUCTIVE, DESTRUCTIVE_IDEMPOTENT, MODEL_ONLY, READ, tool, WRITE, type Tool } from "../tool.ts";
import { CARD_META } from "../viewer.ts";
import { checkLinks, makeLinks, PUBLISH_LINKS_MAX } from "./sharing.ts";

/** HEIC and HEIF: Chrome cannot show them, and the media cleaner refuses them (decision 56). */
const HEIF_PATH_RE = /\.hei[cf]$/i;

/** A MIME type without parameters, lowercase: what kartka_upload compares a declared `type` by. */
function bareType(type: string): string {
  return (type.split(";")[0] ?? "").trim().toLowerCase();
}

const fileSchema = z.object({
  path: assetPath,
  text: z.string().optional(),
  base64: z.string().optional(),
  upload: z.string().max(64).optional(),
  keep: z.boolean().optional(),
});

// No rev and no file list (7.1): the agent sent the files, rev is internal, and 100 long paths alone would pass
// the 24 KiB cap.
function publishBody(r: PublishResult): Structured {
  return {
    id: r.id,
    title: r.title,
    version: r.version,
    open_url: cardUrl(r.id, r.title),
    // How an AI chat reads the page (ARCHITECTURE 7): only when index.html is new or changed and it has something
    // to say.
    ...(r.agentView === undefined ? {} : { agent_view: r.agentView }),
  };
}

/** The bytes of the file list in a kartka_read header; the files past it are counted in files_more (7.1). */
const READ_FILES_MAX_BYTES = 8 * 1024;

/** Why a cut file list matters: a full replace drops every file it does not name (7.1). Sent only when the list is cut. */
const FILES_MORE_HINT =
  "the file list is cut; kartka_edit keeps every file, but with replace: true it deletes each file it does not name";

/**
 * kartka_publish with `ref` or `base_version` (decision 117): it only creates, so an old replace call is refused and
 * never makes a second artifact.
 */
const PUBLISH_ONLY_CREATES =
  "kartka_publish only creates; to replace every file: kartka_edit {ref, base_version, files, replace: true}; to make links: link_create";
/** `links` in kartka_edit (decision 117): only kartka_publish (on a create) and link_create make links. */
const EDIT_NO_LINKS = "kartka_edit makes no links; link_create makes them";
/** kartka_edit `replace: true` with `edits`, `path` or `delete`: the files it names are the whole new version. */
const REPLACE_ONLY =
  "replace: true takes files (every file of the new version) and title?; send edits, path or delete in another kartka_edit";

/** The version's files for a kartka_read header: path, size and the first 8 hex characters of the sha256. */
async function readFiles(manifest: Manifest): Promise<Structured> {
  const { out } = await pack(manifest, READ_FILES_MAX_BYTES, (m) => ({
    path: m.path,
    size: m.size,
    sha: m.sha256.slice(0, 8),
  }));
  return out.length < manifest.length
    ? { files: out, files_more: manifest.length - out.length, hint: FILES_MORE_HINT }
    : { files: out };
}

const guide = tool({
  name: "guide",
  title: "Page contract",
  description:
    "How to write a kartka page: runtime API, page rules, limits. Read it before writing or editing a page. " +
    "Topics: api (kartka.d.ts), data, tools, upload, limits.",
  input: z.object({ topic: z.enum(GUIDE_TOPICS).optional().describe("Omit for the basics.") }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call({ topic }) {
    return okText(guideText(topic));
  },
});

const kartkaPublish = tool({
  name: "kartka_publish",
  title: "Publish artifact",
  description:
    "Create an artifact (title, files); links makes share links in the same call. To change one: kartka_edit.",
  // Loose (decision 117): kartka_publish only creates, so ref and base_version are not in its schema, but zod keeps
  // them when an older caller sends them, and the handler refuses the call. A stripped ref would turn an old replace
  // into a second artifact. lean() drops the empty additionalProperties, so tools/list does not show the looseness.
  input: z.looseObject({
    title: z.string().optional(),
    files: z
      .array(fileSchema)
      .min(1)
      .describe(`{path} with one of text, base64 or upload; must include ${ASSET_ENTRY}.`),
    // The description names the levels; checkLinks checks them (no enum: it would say the same twice).
    links: z
      .array(z.object({ person: z.string(), level: z.string(), expires_in: z.number().int().optional() }))
      .optional()
      .describe(
        `{person, level: view or data, expires_in? (seconds)}, as in link_create; at most ${PUBLISH_LINKS_MAX}.`,
      ),
  }),
  annotations: DESTRUCTIVE,
  meta: CARD_META,
  async call(args, { deps, me }) {
    // First, before any other check or write: a call that names an artifact never creates one (decision 117).
    // Neither key is in the schema; the loose schema keeps them, of any type.
    if (args["ref"] !== undefined) denied("invalid", { field: "ref", reason: PUBLISH_ONLY_CREATES });
    if (args["base_version"] !== undefined) denied("invalid", { field: "base_version", reason: PUBLISH_ONLY_CREATES });
    // Every link is checked before anything is written; they are made after the commit (7.1).
    // An empty list is no links: models often fill an optional array with [].
    const links = args.links === undefined || args.links.length === 0 ? [] : checkLinks(deps, args.links);
    if (args.title === undefined) denied("invalid", { field: "title", reason: "title is required to create" });
    const files = await prepareFiles(args.files, deps.clean);
    if (!files.ok) denied(files.error, files.details);
    const r = await publishNew(deps, me, args.title, files.files);
    if (!r.ok) denied(r.error, r.details);
    return ok(
      links.length === 0 ? publishBody(r) : { ...publishBody(r), links: await makeLinks(deps, r.id, me, links) },
    );
  },
});

const kartkaEdit = tool({
  name: "kartka_edit",
  title: "Edit artifact files",
  description:
    "Replace text in one file (each old exactly once), add, replace or delete files, or with replace: true send " +
    "the whole file set: one new version.",
  // Loose for the same reason: zod keeps a `links` that a caller copied from kartka_publish, and the handler refuses
  // it, where a stripped key would drop the links without a word.
  input: z.looseObject({
    ref,
    base_version: z.number().int(),
    path: assetPath.optional().describe(`Default ${ASSET_ENTRY}.`),
    edits: z
      .array(z.object({ old: z.string(), new: z.string() }))
      .max(100)
      .optional(),
    files: z.array(fileSchema).optional(),
    delete: z.array(assetPath).optional(),
    replace: z.boolean().optional().describe("true: files is the whole new file set; {path, keep: true} keeps a file."),
    title: z.string().optional().describe("With replace: true."),
  }),
  annotations: DESTRUCTIVE,
  // No card (decision 117): the card already in the chat gets the new rev through its socket (9.7 step 8).
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    // Not in the schema; the loose schema keeps it so that it is refused, not dropped (decision 117). An empty
    // list is absent: models often fill an optional array with [].
    const links = args["links"];
    if (links !== undefined && !(Array.isArray(links) && links.length === 0))
      denied("invalid", { field: "links", reason: EDIT_NO_LINKS });
    if (args.replace === true) {
      // Every file of the new version, as kartka_publish with a ref did before decision 117. An empty list is
      // absent, as in editArtifact: models often fill an optional array with [].
      if (args.edits !== undefined && args.edits.length > 0)
        denied("invalid", { field: "edits", reason: REPLACE_ONLY });
      if (args.path !== undefined) denied("invalid", { field: "path", reason: REPLACE_ONLY });
      if (args.delete !== undefined && args.delete.length > 0)
        denied("invalid", { field: "delete", reason: REPLACE_ONLY });
      if (args.files === undefined || args.files.length === 0) {
        denied("invalid", {
          field: "files",
          reason: `replace: true needs files: every file of the new version, with ${ASSET_ENTRY}`,
        });
      }
      const files = await prepareFiles(args.files, deps.clean);
      if (!files.ok) denied(files.error, files.details);
      const r = await publishReplace(deps, caller, id, args.base_version, files.files, args.title);
      if (!r.ok) denied(r.error, r.details);
      return ok(publishBody(r));
    }
    if (args.title !== undefined)
      denied("invalid", { field: "title", reason: "title changes only with replace: true" });
    const req = { path: args.path, edits: args.edits, files: args.files, delete: args.delete };
    const r = await editArtifact(deps, caller, id, args.base_version, req);
    if (!r.ok) denied(r.error, r.details);
    return ok(publishBody(r));
  },
});

const kartkaUpload = tool({
  name: "kartka_upload",
  title: "Upload files",
  description: "Declare big files (photos, video) to send by HTTP PUT with curl; then publish them as {path, upload}.",
  input: z.object({
    ref: ref.optional(),
    files: z.array(
      z.object({
        path: assetPath,
        size: z.number().int(),
        sha256: z.string().max(64),
        type: z.string().max(255).optional(),
      }),
    ),
  }),
  annotations: WRITE,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    if (args.files.length < 1 || args.files.length > UPLOAD_DECLARE_MAX) {
      denied("invalid", { field: "files", reason: `1 to ${UPLOAD_DECLARE_MAX} files per call` });
    }
    const seen = new Set<string>();
    const declared: UploadDeclare[] = [];
    for (const f of args.files) {
      const path = f.path;
      if (!ASSET_PATH_RE.test(path)) {
        denied("invalid", { path, reason: "paths are [A-Za-z0-9._-] segments joined by '/', not starting with '_'" });
      }
      if (seen.has(path)) denied("invalid", { path, reason: "duplicate path" });
      seen.add(path);
      if (HEIF_PATH_RE.test(path))
        denied("unsupported_media", { path, reason: "browsers cannot show HEIC: convert it to JPEG at full size" });
      const type = assetContentType(path);
      if (f.type !== undefined && bareType(f.type) !== bareType(type)) {
        denied("invalid", { path, field: "type", reason: `the extension decides the type: ${type}` });
      }
      if (!SHA256_RE.test(f.sha256))
        denied("invalid", { path, field: "sha256", reason: "64 lowercase hex characters (sha256sum)" });
      if (f.size < 1) denied("invalid", { path, field: "size", reason: "the file's size in bytes" });
      // Media may be big; anything else must stay small enough to scan and read back (ARCHITECTURE 7).
      const max = isBinaryType(type) ? ASSET_MAX_BYTES : PUBLISH_FILE_MAX_BYTES;
      if (f.size > max) denied("too_large", { path, size: f.size, max });
      declared.push({ path, size: f.size, sha256: f.sha256, type });
    }
    let bound: ArtifactId | null = null;
    if (args.ref !== undefined) {
      const { id, caller } = ownerAs(args.ref, me);
      const got = await deps.artifact(id).getMeta(caller);
      if (!got.ok) denied(got.error);
      if (got.access.level !== "owner") denied("forbidden");
      if (got.meta.trashedAt !== null) denied("trashed");
      bound = id;
    }
    const res = await deps.space(me.email).uploadsCreate(declared, bound, deps.now());
    if (!res.ok) {
      denied(res.error, {
        scope: "person",
        reason:
          `at most ${UPLOADS_PER_SPACE_MAX} uploads or ${UPLOAD_BYTES_PER_SPACE_MAX / 1024 ** 3} GB declared in 24 hours; ` +
          `the oldest frees at ${iso(res.retryAt)}`,
      });
    }
    const spaceId = deps.spaceId(me.email);
    const files = declared.map((d, i) => {
      const t = res.tickets[i];
      if (t === undefined) throw new Error("uploadsCreate returned fewer tickets than files");
      const url = `${ORIGIN.shell}/up/${formatUploadToken(spaceId, t.secret)}`;
      // No MCP files extension target: Claude sends files through it only to directory connectors (Q108).
      return {
        path: d.path,
        upload: t.id,
        curl: `curl --fail-with-body -sS -X PUT -H 'Content-Type: ${d.type}' --data-binary @FILE '${url}'`,
      };
    });
    return ok({ files });
  },
});

const readInput = z.object({
  ref,
  path: assetPath.optional(),
  offset,
  limit,
  find: z.string().max(FIND_MAX).optional().describe("Exact text to find: snippets with offsets."),
  around: z.number().int().optional().describe(`Characters of context on each side, default ${FIND_AROUND_DEFAULT}.`),
  known_version: z
    .number()
    .int()
    .optional()
    .describe("The version you read this file at: if still current, the answer is one line, no text."),
  raw: z.boolean().optional().describe("true keeps inline base64."),
});
type ReadArgs = z.output<typeof readInput>;

/** What getMeta found for kartka_read: the version, and the caller's level. */
type Found = { meta: ArtifactMeta; access: { level: string } };

/** The head fields every kartka_read answer shares past its own: the level of a non-owner, the trash. */
function readHead(head: Structured, got: Found): Structured {
  if (got.access.level !== "owner") head["level"] = got.access.level;
  if (got.meta.trashedAt !== null) head["trashed_at"] = iso(got.meta.trashedAt);
  return head;
}

/** kartka_read with only ref (7.1): the page's files, then the outline of its text and islands. */
async function readOutline(deps: McpDeps, id: ArtifactId, got: Found): Promise<CallToolResult> {
  const meta = got.meta;
  const head = readHead({ id, title: meta.title, version: meta.version }, got);
  Object.assign(head, await readFiles(meta.manifest));
  // The agent view's extract: from the Cache API (a publish puts it there), else one R2 read and one pass.
  let x: Extract | null = null;
  try {
    x = await loadExtract({ cache: deps.cache, bucket: deps.bucket, waitUntil: deps.defer }, id, meta.rev);
  } catch (e) {
    logFailure("kartka_read: outline extract failed", e);
  }
  return okChunk(head, outlineText(x));
}

/** kartka_read of one file's text (7.1): a piece by offset, the snippets of a find, or one line when unchanged. */
async function readText(
  deps: McpDeps,
  args: ReadArgs,
  around: number,
  id: ArtifactId,
  got: Found,
): Promise<CallToolResult> {
  const { meta } = got;
  const find = args.find;
  const path = args.path ?? ASSET_ENTRY;
  const entry = meta.manifest.find((m) => m.path === path);
  if (!entry) denied("not_found", { path, reason: "no such file; kartka_read {ref} lists the files" });
  // Nothing changed: one line, and neither the cache nor R2 is read. find and a later piece still answer.
  const plain = find === undefined && args.offset === undefined && args.limit === undefined;
  if (plain && args.known_version === meta.version) return ok({ id, version: meta.version, unchanged: true });
  // title and path only on the first piece of a read: a find answer or a later piece would repeat them (7.1).
  const first = find === undefined && (args.offset ?? 0) === 0;
  const head = readHead(
    first ? { id, title: meta.title, version: meta.version, path } : { id, version: meta.version },
    got,
  );
  if (!isTextType(entry.type)) {
    if (find !== undefined) denied("invalid", { field: "find", path, reason: "a binary file has no text to search" });
    // Its bytes as base64 would cost the model tokens it cannot use, so neither R2 nor the answer carries them.
    return okChunk({ ...head, binary: true, ...(await readFiles(meta.manifest)) }, "");
  }
  // The outline lists the files, so a text piece does not repeat them (7.1). Only the latest manifest is kept
  // (decision 10): after an older known_version, the sha of each file tells the agent which files changed.
  if (args.known_version !== undefined && args.known_version !== meta.version)
    Object.assign(head, await readFiles(meta.manifest));
  const load = async (): Promise<string> => {
    const got = await readAsset(deps.bucket, meta, path);
    if (!got.ok) denied(got.error, got.details);
    return decodeText(got.bytes);
  };
  const key = readCacheKey(id, meta.rev, path);
  // raw text has its own key: its offsets differ from the elided text's.
  const text =
    args.raw === true
      ? await readCached(deps.cache, `${key}?raw`, load, deps.defer)
      : await readCached(deps.cache, key, async () => elide(await load()), deps.defer);
  if (find !== undefined) {
    const room = MCP_RESULT_MAX_BYTES - jsonBytes({ ...head, matches: 1e15 }) - 1;
    const found = findSnippets(text, find, around, room);
    // No match: one line that says why, often outline text that the file holds in another form (7.1).
    return okChunk({ ...head, matches: found.matches }, found.matches === 0 ? FIND_NONE : found.body);
  }
  const { offset, limit } = chunkArgs(args.offset, args.limit, text.length);
  const { chunk, next } = sliceText(text, offset, limit, chunkBudget(head, MCP_RESULT_MAX_BYTES));
  if (next !== null) head["next_offset"] = next;
  return okChunk(head, chunk);
}

const kartkaRead = tool({
  name: "kartka_read",
  title: "Read artifact file",
  description:
    "Read an artifact: only ref gives an outline (files, text, islands). path or find reads a file (default " +
    "index.html): a JSON header line, then the text, inline base64 elided; a long file comes in pieces (next_offset).",
  input: readInput,
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, ctx) {
    const { deps, me } = ctx;
    const find = args.find;
    if (find !== undefined) {
      if (find.length === 0) denied("invalid", { field: "find", reason: "give the text to find" });
      if (args.offset !== undefined || args.limit !== undefined) {
        denied("invalid", { field: "find", reason: "find searches the whole file; drop offset and limit" });
      }
    }
    const around = args.around ?? FIND_AROUND_DEFAULT;
    if (around < 0 || around > FIND_AROUND_MAX)
      denied("invalid", { field: "around", reason: `0 to ${FIND_AROUND_MAX}` });
    const t = await readAs(args.ref, me, deps.keys.link);
    const got = await deps.artifact(t.id).getMeta(t.caller);
    if (!got.ok) return refused(ctx, t, got.error);
    // Only ref (around alone changes nothing): the outline of the page (7.1). Any other input reads a file's text.
    const outline =
      args.path === undefined &&
      find === undefined &&
      args.offset === undefined &&
      args.limit === undefined &&
      args.known_version === undefined &&
      args.raw === undefined;
    return outline ? readOutline(deps, t.id, got) : readText(deps, args, around, t.id, got);
  },
});

const kartkaList = tool({
  name: "kartka_list",
  title: "List artifacts",
  description: "List your artifacts and those shared with you, newest first; query searches titles.",
  input: z.object({
    query: z.string().max(200).optional(),
    trashed: z.boolean().optional().describe("Only artifacts in the trash."),
    cursor,
  }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const from = keyCursor(args.cursor, CURSOR_KIND.artifacts);
    const opts: { query?: string; trashed?: boolean } = {};
    if (args.query !== undefined) opts.query = args.query;
    if (args.trashed !== undefined) opts.trashed = args.trashed;
    const rows = await deps.space(me.email).list(opts);
    // The member's address once, as a pattern with no slug; trashed_at only in the trash (7.1).
    const head: Structured = { open_url: cardUrl("<id>" as ArtifactId) };
    // Space order: updated_at descending, then id.
    const order = {
      kind: CURSOR_KIND.artifacts,
      key: (e: (typeof rows)[number]) => ({ t: e.updatedAt, i: e.id }),
      desc: true,
    };
    // role only when it is not the default, author: editor marks an artifact shared with you (7.1).
    return ok(
      await keysetPage(head, "artifacts", rows, from, order, (e) => ({
        id: e.id,
        title: e.title,
        ...(e.role === "author" ? {} : { role: e.role }),
        updated_at: iso(e.updatedAt),
        ...(e.trashedAt !== null ? { trashed_at: iso(e.trashedAt) } : {}),
      })),
    );
  },
});

const kartkaTrash = tool({
  name: "kartka_trash",
  title: "Trash or restore artifact",
  description:
    "Author only: move an artifact to the trash (links stop at once, deleted after 30 days), or restore: true brings it back.",
  input: z.object({ ref, restore: z.boolean().optional() }),
  annotations: DESTRUCTIVE_IDEMPOTENT,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    if (args.restore === true) {
      const res = await deps.artifact(id).restore(caller);
      // trashed here means the purge has started: the generic hint (restore again) would loop.
      if (!res.ok)
        denied(
          res.error,
          res.error === "trashed" ? { reason: "the trash is being emptied; it cannot be restored" } : {},
        );
      return ok({ id, restored: true });
    }
    const res = await deps.artifact(id).trash(caller);
    if (!res.ok) denied(res.error);
    return ok({ id, purge_at: iso(res.trashedAt + TRASH_TTL_MS) });
  },
});

/** In tools/list order. */
export const PAGE_TOOLS: readonly Tool[] = [
  guide,
  kartkaPublish,
  kartkaEdit,
  kartkaUpload,
  kartkaRead,
  kartkaList,
  kartkaTrash,
];

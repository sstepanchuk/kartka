// MCP tools (ARCHITECTURE 7). One McpServer per request (stateless), built for one Access-verified member.
// Every tool but `viewer_open` is model-only (`_meta.ui.visibility`); `kartka_publish`, `kartka_edit` and
// `kartka_show` also name the chat card's viewer resource, and `viewer_open` is for that card only (9.7). Every tool
// answers with one text block under MCP_RESULT_MAX_BYTES (longer reads page with a cursor or next_offset), never
// structuredContent (the card parses the same text), and reports expected failures as tool errors
// `{ error, ...details }`. Descriptions are short: they are sent with every chat; the guide has the details.
// kartka_upload (9.8) only declares files: the bytes go by HTTP PUT to the shell host, never through MCP.

import { PATH_MAX_LENGTH, WHERE_OPS, type DocPath, type Query, type WriteOp } from "@kartka/proto/data";
import { isDocPath, validateQuery, validateWriteOps } from "@kartka/proto/guards";
import { isLinkId, type ArtifactId } from "@kartka/proto/ids";
import { McpServer, type CallToolResult, type ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod";
import { normalizeEmail } from "../access.ts";
import {
  ASSET_ENTRY,
  ASSET_MAX_BYTES,
  ASSET_PATH_MAX,
  ASSET_PATH_RE,
  MEMBERS_MAX,
  PERSON_MAX,
  TRASH_TTL_MS,
  UPLOAD_BYTES_PER_SPACE_MAX,
  UPLOAD_DECLARE_MAX,
  UPLOADS_PER_SPACE_MAX,
  assetContentType,
  formatUploadToken,
  parseMcpWriteId,
  readCursorError,
  type DocStub,
  type LinkRow,
  type MemberCaller,
  type MemberRow,
  type ReadCursor,
  type UploadDeclare,
} from "../contracts.ts";
import { ORIGIN, contentFileUrl, openUrl, shellUrl } from "../hosts.ts";
import {
  PUBLISH_FILE_MAX_BYTES,
  editArtifact,
  isBinaryType,
  isTextType,
  prepareFiles,
  publishNew,
  publishReplace,
  readAsset,
  type PublishResult,
} from "../publish.ts";
import { mintContentToken, mintLinkToken, mintViewToken, type ViewSubject } from "../tokens.ts";
import type { McpDeps } from "./deps.ts";
import { GUIDE_TOPICS, guideText } from "./guide.ts";
import { OPENS_LIMIT_DEFAULT, OPENS_LIMIT_MAX } from "./opens.ts";
import {
  CURSOR_MAX,
  chunkArgs,
  chunkBudget,
  decodeCursor,
  encodeCursor,
  pack,
  queryTag,
  sliceText,
} from "./page.ts";
import { linkOrMemberTarget, ownerTarget } from "./refs.ts";
import {
  ERROR_HINTS,
  MCP_ERROR_MAX_BYTES,
  MCP_RESULT_MAX_BYTES,
  fail,
  failCode,
  jsonBytes,
  ok,
  okChunk,
  okText,
  resultBytes,
  ToolFailure,
  type Structured,
} from "./result.ts";
import { APP_ONLY, CARD_META, registerViewer } from "./viewer.ts";

export const SERVER_INFO = { name: "kartka", version: "1.0.0" } as const;

const MODEL_ONLY = { ui: { visibility: ["model"] } } as const;

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const EXPIRES_IN_MAX_S = 366 * 24 * 60 * 60;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** HEIC and HEIF: Chrome cannot show them, and the media cleaner refuses them (decision 56). */
const HEIF_PATH_RE = /\.hei[cf]$/i;

/** A MIME type without parameters, lowercase: what kartka_upload compares a declared `type` by. */
function bareType(type: string): string {
  return (type.split(";")[0] ?? "").trim().toLowerCase();
}

/** The tools this server registers, in order. */
export const TOOL_NAMES = [
  "guide",
  "kartka_publish",
  "kartka_edit",
  "kartka_upload",
  "kartka_read",
  "kartka_list",
  "kartka_delete",
  "kartka_restore",
  "link_create",
  "link_list",
  "link_revoke",
  "link_log",
  "member_add",
  "member_remove",
  "data_get",
  "data_query",
  "data_write",
  "files_list",
  "kartka_show",
  "viewer_open",
] as const;

// ---------------------------------------------------------------------------------------------------------
// Schemas. Payloads the proto guards check (ops, where, data) stay loose here, so a bad one gets the same
// `invalid` / `too_large` answer as on every other surface.

/**
 * A zod object schema that advertises a leaner JSON Schema in tools/list (sent with every chat): no `$schema`,
 * no integer bounds that are only the safe-integer range, no string length bounds (zod still enforces them on
 * every call; the model never needs them). Validation stays zod's.
 */
function lean<T extends z.ZodObject>(schema: T): T {
  const std = schema["~standard"];
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (typeof node !== "object" || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema" || k === "minLength" || k === "maxLength") continue;
      if ((k === "minimum" && v === Number.MIN_SAFE_INTEGER) || (k === "maximum" && v === Number.MAX_SAFE_INTEGER)) continue;
      out[k] = strip(v);
    }
    return out;
  };
  const json = std.jsonSchema;
  const wrapped = {
    "~standard": {
      ...std,
      jsonSchema: {
        input: (o: Parameters<typeof json.input>[0]) => strip(json.input(o)) as Record<string, unknown>,
        output: (o: Parameters<typeof json.output>[0]) => strip(json.output(o)) as Record<string, unknown>,
      },
    },
  };
  return wrapped as unknown as T;
}

function leanAll<S extends Record<string, z.ZodObject>>(all: S): S {
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, lean(v)])) as S;
}

const ref = z.string().min(1).max(2048).describe("Artifact id or URL.");
const cursor = z.string().max(CURSOR_MAX).optional().describe("The previous result's cursor, for the next page.");
// Paths are bounded here so an error that names one stays under the error cap (lean() keeps the bound out of tools/list).
const assetPath = z.string().max(ASSET_PATH_MAX);
const docPath = z.string().max(PATH_MAX_LENGTH);
const fileSchema = z.object({
  path: assetPath,
  text: z.string().optional(),
  base64: z.string().optional(),
  upload: z.string().max(64).optional(),
  keep: z.boolean().optional(),
});
const isoOrMs = z.union([z.string(), z.number()]);
const primitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const offset = z.number().int().optional().describe("Characters to skip; next_offset of the previous result.");
const limit = z.number().int().optional().describe("At most this many characters.");

const schemas = leanAll({
  guide: z.object({ topic: z.enum(GUIDE_TOPICS).optional().describe("Omit for the basics.") }),
  kartka_publish: z.object({
    ref: ref.optional().describe("Omit to create; give it with base_version to replace all files."),
    title: z.string().optional(),
    files: z.array(fileSchema).min(1).describe(`{path} with one of text, base64, upload or keep: true; must include ${ASSET_ENTRY}.`),
    base_version: z.number().int().optional(),
  }),
  kartka_edit: z.object({
    ref,
    base_version: z.number().int(),
    path: assetPath.optional().describe(`Default ${ASSET_ENTRY}.`),
    edits: z
      .array(z.object({ old: z.string(), new: z.string() }))
      .max(100)
      .optional(),
    files: z.array(fileSchema).optional(),
    delete: z.array(assetPath).optional(),
  }),
  kartka_upload: z.object({
    ref: ref.optional(),
    files: z.array(z.object({ path: assetPath, size: z.number().int(), sha256: z.string().max(64), type: z.string().max(255).optional() })),
  }),
  kartka_read: z.object({ ref, path: assetPath.optional().describe(`Default ${ASSET_ENTRY}.`), offset, limit }),
  kartka_list: z.object({
    query: z.string().max(200).optional().describe("Part of the title."),
    trashed: z.boolean().optional().describe("Only artifacts in the trash."),
    cursor,
  }),
  kartka_delete: z.object({ ref }),
  kartka_restore: z.object({ ref }),
  link_create: z.object({
    ref,
    person: z.string().describe(`Who it is for (1-${PERSON_MAX} chars); the page sees it as kartka.me().person.`),
    level: z.enum(["view", "data"]).describe("view reads; data also writes data and uploads files."),
    expires_in: z.number().int().optional().describe("Seconds; omit for no expiry."),
  }),
  link_list: z.object({ ref, cursor }),
  link_revoke: z.object({ ref, link_id: z.string() }),
  link_log: z.object({
    ref,
    link_id: z.string().optional(),
    since: isoOrMs.optional().describe("ISO time or epoch ms."),
    limit: z.number().int().optional().describe(`Events per page, 1-${OPENS_LIMIT_MAX}.`),
    cursor,
  }),
  member_add: z.object({ ref, email: z.string().max(254) }),
  member_remove: z.object({ ref, email: z.string().max(254) }),
  data_get: z.object({
    ref,
    path: docPath.describe('Document path, e.g. "tasks/t1".'),
    offset: offset.describe("Read the document's JSON text from here (large documents)."),
    limit,
  }),
  data_query: z.object({
    ref,
    collection: z.string().describe('e.g. "tasks".'),
    where: z
      .array(
        z.object({
          field: z.string(),
          op: z.enum(WHERE_OPS as [string, ...string[]]),
          value: z.union([primitive, z.array(primitive)]),
        }),
      )
      .optional(),
    orderBy: z.object({ field: z.string(), dir: z.enum(["asc", "desc"]) }).optional(),
    limit: z.number().int().optional().describe("Documents per page."),
    since: z.number().int().optional().describe("A seq from an earlier result: only changes after it."),
    cursor,
  }),
  data_write: z.object({
    ref,
    ops: z.array(
      z.looseObject({
        op: z.enum(["set", "update", "delete"]),
        path: docPath,
        data: z.record(z.string(), z.unknown()).optional(),
        ifVersion: z.number().optional().describe("Required for existing documents; 0 = must not exist."),
      }),
    ),
    writeId: z.string().optional().describe("<client>.<n> to retry safely: guide data."),
  }),
  files_list: z.object({ ref, cursor }),
  kartka_show: z.object({ ref }),
  viewer_open: z.object({ ref }),
});


// ---------------------------------------------------------------------------------------------------------

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function publishBody(r: PublishResult): Structured {
  return {
    id: r.id,
    title: r.title,
    version: r.version,
    rev: r.rev,
    open_url: openUrl(r.id),
    files: r.manifest.map((m) => ({ path: m.path, size: m.size, type: m.type })),
  };
}

function parseSince(v: string | number | undefined): number | undefined {
  if (v === undefined) return undefined;
  const ms = typeof v === "number" ? v : Date.parse(v);
  if (!Number.isFinite(ms) || ms < 0) throw new ToolFailure("invalid", { field: "since", reason: "ISO 8601 time or epoch ms" });
  return ms;
}

function expiresAt(deps: McpDeps, seconds: number | undefined, field: string): number | null {
  if (seconds === undefined) return null;
  if (seconds < 60 || seconds > EXPIRES_IN_MAX_S) {
    throw new ToolFailure("invalid", { field, reason: `between 60 and ${EXPIRES_IN_MAX_S} seconds` });
  }
  return deps.now() + seconds * 1000;
}

/** Why a member tool was refused, beyond the error code's hint. */
function memberDetails(error: string, forbidden: string): Structured {
  if (error === "invalid") return { field: "email" };
  if (error === "forbidden") return { reason: forbidden };
  if (error === "too_large") return { reason: `at most ${MEMBERS_MAX} members` };
  return {};
}

function memberList(members: MemberRow[]): Structured[] {
  return members.map((m) => ({ email: m.email, role: m.role }));
}

async function linkBody(deps: McpDeps, id: ArtifactId, link: LinkRow, now: number): Promise<Structured> {
  const active = link.revokedAt === null && (link.expiresAt === null || link.expiresAt > now);
  return {
    link_id: link.id,
    person: link.person,
    level: link.level,
    created_at: iso(link.createdAt),
    expires_at: iso(link.expiresAt),
    revoked_at: iso(link.revokedAt),
    active,
    // Re-minted from the id (HMAC), so a link can be shown again; never for a dead link.
    url: active ? shellUrl(id, await mintLinkToken(deps.keys.link, id, link.id)) : null,
  };
}

// Expected failures come back as results; anything else is logged (without arguments: they can hold tokens).
async function run(name: string, body: () => Promise<CallToolResult>): Promise<CallToolResult> {
  let r: CallToolResult;
  try {
    r = await body();
  } catch (e) {
    if (!(e instanceof ToolFailure)) {
      console.error(`mcp tool ${name} failed:`, e instanceof Error ? e.message : String(e));
      return fail("internal", { reason: "unexpected server error; retrying may help" });
    }
    r = failCode(e.error, e.details);
  }
  // Every answer is built to fit; this backstop keeps a bug from flooding the model's context instead.
  const max = r.isError === true ? MCP_ERROR_MAX_BYTES : MCP_RESULT_MAX_BYTES;
  const n = resultBytes(r);
  if (n > max) {
    console.error(`mcp tool ${name}: answer of ${n} bytes is over the ${max} byte cap`);
    return fail("internal", { reason: "the answer was over the size cap (a server bug)" });
  }
  return r;
}

function denied(error: string, details: Structured = {}): never {
  throw new ToolFailure(error, details);
}

function badCursor(): never {
  throw new ToolFailure("invalid", { field: "cursor", reason: "pass the cursor of the previous result unchanged" });
}

function isSeq(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** A list cursor: the (time, id) sort key of the last item returned. */
function keyCursor(s: string, kind: string): { t: number; i: string } {
  const c = decodeCursor(s, kind);
  const t = c["t"];
  const i = c["i"];
  if (!isSeq(t) || typeof i !== "string" || i.length > 64) badCursor();
  return { t, i };
}

/** Bytes left for a list's items once the envelope and the longest cursor are counted. */
function listBudget(envelope: Structured): number {
  return MCP_RESULT_MAX_BYTES - jsonBytes(envelope) - CURSOR_MAX;
}

/** A conflict's `current` document, or its stub when the error would be too long for the model to see whole. */
function conflictCurrent(details: Structured, current: { path: DocPath; v: number; seq: number; data: unknown } | null): unknown {
  if (current === null || jsonBytes({ error: "conflict", ...details, current, hint: ERROR_HINTS["conflict"] }) <= MCP_ERROR_MAX_BYTES) return current;
  const stub: DocStub = { path: current.path, v: current.v, seq: current.seq, size: jsonBytes(current.data), truncated: true };
  return stub;
}

export function buildServer(deps: McpDeps, me: MemberCaller): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      "kartka publishes HTML pages with live shared data. Call guide before writing a page. Publish with " +
      "kartka_publish, share with link_create, read what people entered with data_query.",
  });
  const nowSec = (): number => Math.floor(deps.now() / 1000);
  const target = (r: string) => linkOrMemberTarget(r, me, deps.keys.link, nowSec());

  /**
   * What the card tools show (9.7): access as for the read tools (4.5), one DO request (`getMeta`). getMeta lets a
   * member through to a trashed artifact (for kartka_restore), so the trash is refused here. `open_url` is the
   * person's link when the ref was one (re-minted from the verified linkId: the same link), else the owner sign-in.
   */
  const shown = async (r: string) => {
    const { id, caller } = await target(r);
    const got = await deps.artifact(id).getMeta(caller);
    if (!got.ok) denied(got.error);
    if (got.meta.trashedAt !== null) denied("trashed");
    const open = caller.kind === "link" ? shellUrl(id, await mintLinkToken(deps.keys.link, id, caller.linkId)) : openUrl(id);
    return { id, meta: got.meta, subject: got.access.subject, open_url: open };
  };

  registerViewer(server);

  server.registerTool(
    "guide",
    {
      title: "Page contract",
      description:
        "How to write and publish a page: runtime API, page rules (CSP), limits. Read it before writing a page. " +
        "Topics: api (kartka.d.ts), data, tools, upload.",
      inputSchema: schemas.guide,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async ({ topic }) => run("guide", async () => okText(guideText(topic))),
  );

  server.registerTool(
    "kartka_publish",
    {
      title: "Publish artifact",
      description: "Create an artifact (title, files) or replace all its files (ref, base_version). Returns id, version, open_url.",
      inputSchema: schemas.kartka_publish,
      annotations: DESTRUCTIVE,
      _meta: CARD_META,
    },
    async (args) =>
      run("kartka_publish", async () => {
        if (args.ref === undefined) {
          if (args.base_version !== undefined) denied("invalid", { field: "base_version", reason: "only with ref" });
          if (args.title === undefined) denied("invalid", { field: "title", reason: "title is required to create" });
          const files = await prepareFiles(args.files, deps.clean);
          return ok(publishBody(await publishNew(deps, me, args.title, files)));
        }
        const { id, caller } = ownerTarget(args.ref, me);
        if (args.base_version === undefined) {
          denied("invalid", { field: "base_version", reason: "replacing needs the version you are replacing" });
        }
        const files = await prepareFiles(args.files, deps.clean);
        return ok(publishBody(await publishReplace(deps, caller, id, args.base_version, files, args.title)));
      }),
  );

  server.registerTool(
    "kartka_edit",
    {
      title: "Edit artifact files",
      description: "Replace text in one file (each old exactly once), add or replace files, delete files: one new version.",
      inputSchema: schemas.kartka_edit,
      annotations: DESTRUCTIVE,
      _meta: CARD_META,
    },
    async (args) =>
      run("kartka_edit", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const req = { path: args.path, edits: args.edits, files: args.files, delete: args.delete };
        return ok(publishBody(await editArtifact(deps, caller, id, args.base_version, req)));
      }),
  );

  server.registerTool(
    "kartka_upload",
    {
      title: "Upload files",
      description: "Declare files to send by HTTP PUT (media up to 25 MB); then publish them as {path, upload}.",
      inputSchema: schemas.kartka_upload,
      annotations: WRITE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_upload", async () => {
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
          if (HEIF_PATH_RE.test(path)) denied("unsupported_media", { path, reason: "browsers cannot show HEIC: convert it to JPEG at full size" });
          const type = assetContentType(path);
          if (f.type !== undefined && bareType(f.type) !== bareType(type)) {
            denied("invalid", { path, field: "type", reason: `the extension decides the type: ${type}` });
          }
          if (!SHA256_RE.test(f.sha256)) denied("invalid", { path, field: "sha256", reason: "64 lowercase hex characters (sha256sum)" });
          if (f.size < 1) denied("invalid", { path, field: "size", reason: "the file's size in bytes" });
          // Media may be big; anything else must stay small enough to scan and read back (ARCHITECTURE 7).
          const max = isBinaryType(type) ? ASSET_MAX_BYTES : PUBLISH_FILE_MAX_BYTES;
          if (f.size > max) denied("too_large", { path, size: f.size, max });
          declared.push({ path, size: f.size, sha256: f.sha256, type });
        }
        let bound: ArtifactId | null = null;
        if (args.ref !== undefined) {
          const { id, caller } = ownerTarget(args.ref, me);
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
          return {
            path: d.path,
            upload: t.id,
            // The MCP files extension's UploadTarget shape.
            target: { fileId: t.id, url, method: "PUT", headers: { "Content-Type": d.type }, credentials: "omit", expiresAt: iso(t.expiresAt) },
            curl: `curl --fail-with-body -sS -X PUT -H 'Content-Type: ${d.type}' --data-binary @FILE '${url}'`,
          };
        });
        return ok({ files });
      }),
  );

  server.registerTool(
    "kartka_read",
    {
      title: "Read artifact file",
      description: "One file (default index.html) after a JSON header with the version. A long file comes in pieces: next_offset.",
      inputSchema: schemas.kartka_read,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_read", async () => {
        const { id, caller } = await target(args.ref);
        const got = await deps.artifact(id).getMeta(caller);
        if (!got.ok) denied(got.error);
        const meta = got.meta;
        const path = args.path ?? ASSET_ENTRY;
        const entry = meta.manifest.find((m) => m.path === path);
        if (!entry) denied("not_found", { path, reason: `no such file; kartka_read without path lists the files` });
        const head: Structured = {
          id,
          title: meta.title,
          version: meta.version,
          rev: meta.rev,
          level: got.access.level,
          trashed_at: iso(meta.trashedAt),
          path,
          type: entry.type,
          size: entry.size,
        };
        const files = meta.manifest.map((m) => ({ path: m.path, size: m.size, type: m.type }));
        if (!isTextType(entry.type)) {
          // Its bytes as base64 would cost the model tokens it cannot use, so neither R2 nor the answer carries them.
          return okChunk({ ...head, binary: true, note: "binary: content not shown; the page loads it by its path", files }, "");
        }
        const text = new TextDecoder().decode(await readAsset(deps.bucket, meta, path));
        const { offset, limit } = chunkArgs(args.offset, args.limit, text.length);
        head["offset"] = offset;
        if (offset === 0) head["files"] = files;
        const { chunk, next } = sliceText(text, offset, limit, chunkBudget(head, MCP_RESULT_MAX_BYTES));
        if (next !== null) head["next_offset"] = next;
        return okChunk(head, chunk);
      }),
  );

  server.registerTool(
    "kartka_list",
    {
      title: "List artifacts",
      description: "Your artifacts and those shared with you, newest first.",
      inputSchema: schemas.kartka_list,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_list", async () => {
        const from = args.cursor === undefined ? null : keyCursor(args.cursor, "a");
        const opts: { query?: string; trashed?: boolean } = {};
        if (args.query !== undefined) opts.query = args.query;
        if (args.trashed !== undefined) opts.trashed = args.trashed;
        // Space order: updated_at descending, then id.
        let rest = await deps.space(me.email).list(opts);
        if (from !== null) rest = rest.filter((e) => e.updatedAt < from.t || (e.updatedAt === from.t && e.id > from.i));
        const { out, more } = await pack(rest, listBudget({ artifacts: [] }), (e) => ({
          id: e.id,
          title: e.title,
          role: e.role,
          updated_at: iso(e.updatedAt),
          trashed_at: iso(e.trashedAt),
          open_url: openUrl(e.id),
        }));
        const body: Structured = { artifacts: out };
        const last = rest[out.length - 1];
        if (more && last !== undefined) body["cursor"] = encodeCursor({ k: "a", t: last.updatedAt, i: last.id });
        return ok(body);
      }),
  );

  server.registerTool(
    "kartka_delete",
    {
      title: "Move artifact to trash",
      description: "Author only. Links stop at once; everything is deleted after 30 days unless restored.",
      inputSchema: schemas.kartka_delete,
      annotations: DESTRUCTIVE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_delete", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const res = await deps.artifact(id).trash(caller);
        if (!res.ok) denied(res.error);
        return ok({ id, trashed_at: iso(res.trashedAt), purge_at: iso(res.trashedAt + TRASH_TTL_MS) });
      }),
  );

  server.registerTool(
    "kartka_restore",
    {
      title: "Restore artifact from trash",
      description: "Author only. Brings a trashed artifact back; links work again.",
      inputSchema: schemas.kartka_restore,
      annotations: WRITE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_restore", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const res = await deps.artifact(id).restore(caller);
        if (!res.ok) denied(res.error);
        return ok({ id, restored: true, open_url: openUrl(id) });
      }),
  );

  server.registerTool(
    "link_create",
    {
      title: "Create personal link",
      description: "A revocable link for one person; give them the returned url.",
      inputSchema: schemas.link_create,
      annotations: WRITE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_create", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const person = args.person.trim();
        if (person.length === 0 || person.length > PERSON_MAX) {
          denied("invalid", { field: "person", reason: `1 to ${PERSON_MAX} characters` });
        }
        const at = expiresAt(deps, args.expires_in, "expires_in");
        const res = await deps.artifact(id).createLink(caller, { person, level: args.level, expiresAt: at });
        if (!res.ok) denied(res.error);
        return ok(await linkBody(deps, id, res.link, deps.now()));
      }),
  );

  server.registerTool(
    "link_list",
    {
      title: "List links",
      description: "Every personal link of an artifact, oldest first, with the url of each active one; also the members.",
      inputSchema: schemas.link_list,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_list", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const from = args.cursor === undefined ? null : keyCursor(args.cursor, "l");
        const res = await deps.artifact(id).listLinks(caller);
        if (!res.ok) denied(res.error);
        // Members (at most MEMBERS_MAX) only on the first page, inside its budget.
        const head: Structured = from === null ? { id, members: memberList(res.members) } : { id };
        // DO order: created_at, then id.
        let rest = res.links;
        if (from !== null) rest = rest.filter((l) => l.createdAt > from.t || (l.createdAt === from.t && l.id > from.i));
        const now = deps.now();
        const { out, more } = await pack(rest, listBudget({ ...head, links: [] }), (l) => linkBody(deps, id, l, now));
        const body: Structured = { ...head, links: out };
        const last = rest[out.length - 1];
        if (more && last !== undefined) body["cursor"] = encodeCursor({ k: "l", t: last.createdAt, i: last.id });
        return ok(body);
      }),
  );

  server.registerTool(
    "link_revoke",
    {
      title: "Revoke link",
      description: "The link stops working at once and open pages close.",
      inputSchema: schemas.link_revoke,
      annotations: DESTRUCTIVE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_revoke", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        if (!isLinkId(args.link_id)) denied("invalid", { field: "link_id" });
        const res = await deps.artifact(id).revokeLink(caller, args.link_id);
        if (!res.ok) denied(res.error);
        return ok({ id, link_id: res.link.id, person: res.link.person, revoked_at: iso(res.link.revokedAt) });
      }),
  );

  server.registerTool(
    "link_log",
    {
      title: "Link opens",
      description: "Who opened the artifact and when, newest first; kept about 3 months.",
      inputSchema: schemas.link_log,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_log", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        if (args.link_id !== undefined && !isLinkId(args.link_id)) denied("invalid", { field: "link_id" });
        const since = parseSince(args.since);
        const size = args.limit ?? OPENS_LIMIT_DEFAULT;
        if (size < 1 || size > OPENS_LIMIT_MAX) denied("invalid", { field: "limit", reason: `1 to ${OPENS_LIMIT_MAX}` });
        let before: number | undefined;
        let skip = 0;
        if (args.cursor !== undefined) {
          const c = decodeCursor(args.cursor, "o");
          const b = c["b"];
          const o = c["o"];
          if (!isSeq(b) || b % 1000 !== 0 || !isSeq(o)) badCursor();
          before = b;
          skip = o;
        }
        // The log is outside the DO, so access is checked first; this is the one read that needs two steps.
        const access = await deps.artifact(id).resolveAccess(caller);
        if (!access.ok) denied(access.error);
        if (access.level !== "owner") denied("forbidden");
        // One row past the page tells whether more follow.
        const events = await deps.opens.list(id, {
          limit: size + 1,
          ...(args.link_id !== undefined ? { id: args.link_id } : {}),
          ...(since !== undefined ? { since } : {}),
          ...(before !== undefined ? { before } : {}),
          ...(skip > 0 ? { offset: skip } : {}),
        });
        const page = events.slice(0, size);
        const { out, more } = await pack(page, listBudget({ id, events: [] }), (e) => ({
          at: iso(e.at),
          via: e.via,
          subject: e.subject,
          id: e.id,
          person: e.person,
          country: e.country,
        }));
        const body: Structured = { id, events: out };
        const last = page[out.length - 1];
        if ((more || events.length > size) && last !== undefined) {
          // Next page: older than the end of the last event's second, skipping the events of that second
          // already returned (on this page, and on earlier pages that ended in the same second).
          const second = Math.floor(last.at / 1000);
          const b = (second + 1) * 1000;
          let o = page.slice(0, out.length).filter((e) => Math.floor(e.at / 1000) === second).length;
          if (before === b) o += skip;
          body["cursor"] = encodeCursor({ k: "o", b, o });
        }
        return ok(body);
      }),
  );

  server.registerTool(
    "member_add",
    {
      title: "Add editor",
      description: "Author only. Another kartka owner (an email your Access admits) can edit this artifact; it shows in their kartka_list.",
      inputSchema: schemas.member_add,
      annotations: { ...WRITE, idempotentHint: true },
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("member_add", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const email = normalizeEmail(args.email);
        const res = await deps.artifact(id).addMember(caller, email);
        if (!res.ok) denied(res.error, memberDetails(res.error, "author only"));
        return ok({ id, email, added: res.added, members: memberList(res.members) });
      }),
  );

  server.registerTool(
    "member_remove",
    {
      title: "Remove editor",
      description: "Author: remove an editor. Editor: your own email leaves. Their access ends now and open pages close.",
      inputSchema: schemas.member_remove,
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("member_remove", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const email = normalizeEmail(args.email);
        const res = await deps.artifact(id).removeMember(caller, email);
        const rule = "the author removes editors, an editor only themselves; never the author";
        if (!res.ok) denied(res.error, memberDetails(res.error, rule));
        const body: Structured = { id, email, removed: res.removed };
        if (res.left) body["left"] = true;
        if (res.members !== undefined) body["members"] = memberList(res.members);
        return ok(body);
      }),
  );

  server.registerTool(
    "data_get",
    {
      title: "Get document",
      description: "One document by path, with its version v. A large one comes as JSON text in pieces: next_offset.",
      inputSchema: schemas.data_get,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("data_get", async () => {
        if (!isDocPath(args.path)) denied("invalid", { field: "path", reason: "a document path has an even number of segments" });
        const { id, caller } = await target(args.ref);
        const res = await deps.artifact(id).dataGet(caller, args.path);
        if (!res.ok) denied(res.error);
        const whole = { id, path: args.path, doc: res.doc, seq: res.seq };
        const piecewise = args.offset !== undefined || args.limit !== undefined;
        if (res.doc === null || (!piecewise && jsonBytes(whole) <= MCP_RESULT_MAX_BYTES)) return ok(whole);
        // The body's JSON text in pieces; v on every piece tells the agent whether it changed in between.
        const text = JSON.stringify(res.doc.data);
        const { offset, limit } = chunkArgs(args.offset, args.limit, text.length);
        const head: Structured = { id, path: args.path, v: res.doc.v, seq: res.seq, size: jsonBytes(res.doc.data), offset };
        const { chunk, next } = sliceText(text, offset, limit, chunkBudget(head, MCP_RESULT_MAX_BYTES));
        if (next !== null) head["next_offset"] = next;
        return okChunk(head, chunk);
      }),
  );

  server.registerTool(
    "data_query",
    {
      title: "Query collection",
      description:
        "Documents of one collection (where, orderBy, limit), or with since only the changes after that seq. " +
        "A result with cursor has more pages. Details: guide topic data.",
      inputSchema: schemas.data_query,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("data_query", async () => {
        const raw: Record<string, unknown> = { collection: args.collection };
        if (args.where !== undefined) raw["where"] = args.where;
        if (args.orderBy !== undefined) raw["orderBy"] = args.orderBy;
        if (args.limit !== undefined) raw["limit"] = args.limit;
        if (validateQuery(raw) !== null) denied("invalid", { field: "query" });
        const query = raw as Query;
        if (args.since !== undefined && !isSeq(args.since)) denied("invalid", { field: "since" });
        if (args.since !== undefined && args.orderBy !== undefined) {
          denied("invalid", { field: "orderBy", reason: "since returns changes in seq order; drop orderBy" });
        }
        const tag = queryTag(query);
        let from: ReadCursor | undefined;
        let first: number | undefined;
        if (args.cursor !== undefined) {
          const c = decodeCursor(args.cursor, "q");
          if (c["t"] !== tag) {
            denied("invalid", { field: "cursor", reason: "the cursor is from another query: keep collection, where and orderBy" });
          }
          const rc = c["c"];
          if (readCursorError(rc, query) !== null) badCursor();
          from = rc as ReadCursor;
          // A full read's cursor carries the seq of its first page; a feed's does not.
          const s = c["s"];
          if (from.by === "seq" ? s !== undefined : !isSeq(s)) badCursor();
          if (isSeq(s)) first = s;
        }
        const { id, caller } = await target(args.ref);
        const envelope = { id, collection: args.collection, docs: [], left: [], reset: true, seq: Number.MAX_SAFE_INTEGER };
        const res = await deps.artifact(id).dataQuery(caller, query, {
          maxBytes: listBudget(envelope),
          ...(args.since !== undefined ? { since: args.since } : {}),
          ...(from !== undefined ? { cursor: from } : {}),
        });
        if (!res.ok) denied(res.error);
        const feed = !res.reset && (from !== undefined ? from.by === "seq" : args.since !== undefined);
        // A full read is polled from the seq of its first page, so what changed while it paged is not lost.
        const start = feed ? undefined : (first ?? res.seq);
        const out: Structured = { id, collection: args.collection, docs: res.docs };
        if (res.left !== undefined) out["left"] = res.left;
        if (res.reset) out["reset"] = true;
        // seq only on the last page: polling from a cut feed's seq would skip the rest of its last write.
        if (res.next !== undefined) out["cursor"] = encodeCursor({ k: "q", t: tag, ...(start !== undefined ? { s: start } : {}), c: res.next });
        else out["seq"] = start ?? res.seq;
        return ok(out);
      }),
  );

  server.registerTool(
    "data_write",
    {
      title: "Write documents",
      description: "Set, update or delete documents, all or nothing. ifVersion is required for documents that exist.",
      inputSchema: schemas.data_write,
      annotations: DESTRUCTIVE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("data_write", async () => {
        const invalid = validateWriteOps(args.ops);
        if (invalid !== null) denied(invalid, { field: "ops" });
        const writeId = args.writeId;
        if (writeId !== undefined && parseMcpWriteId(writeId) === null) {
          denied("invalid", { field: "writeId", reason: "<client>.<n>: client 8+ of A-Z a-z 0-9 _ -, n a whole number" });
        }
        const ops = args.ops as WriteOp[];
        const opts = writeId === undefined ? {} : { writeId };
        const t = await target(args.ref);
        let res = await deps.artifact(t.id).dataWrite(t.caller, ops, opts);
        // A member who passed a view link still has full rights as themselves (rare: costs a second request).
        // A non-member keeps the link's answer. The refused first try recorded no mark under the link's prefix.
        if (!res.ok && res.error === "forbidden" && t.viaLink) {
          const retry = await deps.artifact(t.id).dataWrite(me, ops, opts);
          if (retry.ok || retry.error !== "not_found") res = retry;
        }
        if (!res.ok) {
          if ("index" in res) {
            const details: Structured = { index: res.index, path: res.path };
            if (res.error === "conflict") details["current"] = conflictCurrent(details, res.current);
            denied(res.error, details);
          }
          denied(res.error);
        }
        // Versions in op order, not the paths again: 50 long paths alone would pass the result cap.
        return ok({ id: t.id, versions: res.results.map((r) => r.v), seq: res.seq, ...(res.replayed ? { replayed: true } : {}) });
      }),
  );

  server.registerTool(
    "files_list",
    {
      title: "List uploaded files",
      description: "Files people uploaded, oldest first, with download URLs valid for 24 hours.",
      inputSchema: schemas.files_list,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("files_list", async () => {
        const from = args.cursor === undefined ? null : keyCursor(args.cursor, "f");
        const { id, caller } = await target(args.ref);
        const res = await deps.artifact(id).listFiles(caller);
        if (!res.ok) denied(res.error);
        // DO order: at, then id.
        let rest = res.files;
        if (from !== null) rest = rest.filter((f) => f.at > from.t || (f.at === from.t && f.id > from.i));
        // Signed for the current rev, the one the URLs name (contentFileUrl): uploads are readable under any rev.
        const ct = await mintContentToken(deps.keys.content, id, res.rev, nowSec());
        const urlExpires = iso(ct.exp * 1000);
        const { out, more } = await pack(rest, listBudget({ id, url_expires_at: urlExpires, files: [] }), (f) => ({
          id: f.id,
          name: f.name,
          type: f.type,
          size: f.size,
          by: f.by,
          at: iso(f.at),
          url: contentFileUrl(id, ct.token, res.rev, f.id),
        }));
        const body: Structured = { id, url_expires_at: urlExpires, files: out };
        const last = rest[out.length - 1];
        if (more && last !== undefined) body["cursor"] = encodeCursor({ k: "f", t: last.at, i: last.id });
        return ok(body);
      }),
  );

  server.registerTool(
    "kartka_show",
    {
      title: "Show artifact",
      description: "Show an artifact as a live card in this chat. Returns id, title, version, open_url.",
      inputSchema: schemas.kartka_show,
      annotations: READ,
      _meta: CARD_META,
    },
    async (args) =>
      run("kartka_show", async () => {
        const s = await shown(args.ref);
        return ok({ id: s.id, title: s.meta.title, version: s.meta.version, open_url: s.open_url });
      }),
  );

  server.registerTool(
    "viewer_open",
    {
      title: "View session",
      description: "Used by the kartka card only.",
      inputSchema: schemas.viewer_open,
      annotations: READ,
      _meta: APP_ONLY,
    },
    async (args) =>
      run("viewer_open", async () => {
        const s = await shown(args.ref);
        // Minted for whom getMeta found: the link, or the member (an id, open_url or owner link) (4.7).
        const subject: ViewSubject =
          s.subject.kind === "link" ? { kind: "link", linkId: s.subject.linkId } : { kind: "member", mid: s.subject.mid };
        const session = await mintViewToken(deps.keys.view, s.id, subject, nowSec());
        // exp on the wire is epoch ms, like ctExp (ViewerOpenResult).
        return ok({ id: s.id, title: s.meta.title, session: session.token, exp: session.exp * 1000, open_url: s.open_url });
      }),
  );

  return server;
}

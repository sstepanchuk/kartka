// MCP tools (ARCHITECTURE 7). One McpServer per request (stateless), built for one Access-verified member.
// Every tool but `viewer_open` is model-only (`_meta.ui.visibility`); `kartka_publish`, `kartka_edit` and
// `kartka_show` also name the chat card's viewer resource, and `viewer_open` is for that card only (9.7). Every tool
// answers with one text block under MCP_RESULT_MAX_BYTES (longer reads page with a cursor or next_offset), never
// structuredContent (the card parses the same text), and reports expected failures as tool errors
// `{ error, ...details }`. Descriptions are short: they are sent with every chat; the guide has the details.
// kartka_upload (9.8) only declares files: the bytes go by HTTP PUT to the shell host, never through MCP.

import { PATH_MAX_LENGTH, WHERE_OPS, type DocSnapshot, type Query, type WriteOp } from "@kartka/proto/data";
import { docIdOf, isDocPath, validateQuery, validateWriteOps } from "@kartka/proto/guards";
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
  type Manifest,
  type MemberCaller,
  type MemberRow,
  type ReadCursor,
  type UploadDeclare,
} from "../contracts.ts";
import { ORIGIN, contentUrl, openUrl, shellUrl } from "../hosts.ts";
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
import { OPENS_GROUPS_MAX, OPENS_LIMIT_DEFAULT, OPENS_LIMIT_MAX, summarize } from "./opens.ts";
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
import { loadExtract, type Extract } from "../agent/extract.ts";
import { FIND_AROUND_DEFAULT, FIND_AROUND_MAX, FIND_MAX, FIND_NONE, decodeText, elide, findSnippets, outlineText, readCacheKey, readCached } from "./read.ts";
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

/**
 * Sent once per session (7.1, decision 82). claude.ai often drops them, so each ref and cursor property keeps a
 * short hint too.
 */
export const SERVER_INSTRUCTIONS =
  "kartka publishes HTML pages with live shared data. Call guide before writing a page. kartka_publish creates a " +
  "page and its share links; data_query reads what people entered. ref: an artifact id, its open_url, or a " +
  "person's share link (you then act at that link's level). cursor: copy it unchanged from the previous result " +
  "to get the next page.";

/**
 * How long a 2026-07-28 client may keep the lists, the viewer and server/discover (7.1). Five minutes is short on
 * purpose: tool names change with a release, and there are no aliases.
 */
const CACHE_HINT = { ttlMs: 5 * 60 * 1000, cacheScope: "private" } as const;
const CACHE_HINTS = { "tools/list": CACHE_HINT, "resources/list": CACHE_HINT, "resources/read": CACHE_HINT, "server/discover": CACHE_HINT };
/**
 * The lists never change while the server runs (the SDK says they may by default). So a 2026-07-28
 * subscriptions/listen ends at once instead of holding a stream open on the Worker.
 */
const CAPABILITIES = { tools: { listChanged: false }, resources: { listChanged: false } };

const MODEL_ONLY = { ui: { visibility: ["model"] } } as const;

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
/** kartka_trash and member: each mode can undo or end access, and a repeat changes nothing more (7.1). */
const DESTRUCTIVE_IDEMPOTENT: ToolAnnotations = { ...DESTRUCTIVE, idempotentHint: true };

const EXPIRES_IN_MAX_S = 366 * 24 * 60 * 60;
/** Share links one kartka_publish makes (7.1); link_create makes more. */
const PUBLISH_LINKS_MAX = 20;
const SHA256_RE = /^[0-9a-f]{64}$/;
const LINK_ID_NEXT = "link_list shows the link ids";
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
  "kartka_trash",
  "link_create",
  "link_list",
  "link_revoke",
  "link_log",
  "member",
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
 * no integer bounds that are only the safe-integer range, no string length bounds, no `propertyNames: {type:
 * "string"}` and no empty `additionalProperties: {}` (zod still enforces them on every call; the model never needs
 * them). Validation stays zod's. The JSON Schema is built once per isolate (7.1): the server is built per request,
 * and the SDK converts the schema for each tools/list and each 2026-07-28 tools/call. Frozen, because every request
 * shares it.
 */
function lean<T extends z.ZodObject>(schema: T): T {
  const std = schema["~standard"];
  const built = new Map<string, Record<string, unknown>>();
  const once = (key: string, make: () => unknown): Record<string, unknown> => {
    let out = built.get(key);
    if (out === undefined) {
      out = deepFreeze(make()) as Record<string, unknown>;
      built.set(key, out);
    }
    return out;
  };
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (typeof node !== "object" || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema" || k === "minLength" || k === "maxLength") continue;
      if ((k === "minimum" && v === Number.MIN_SAFE_INTEGER) || (k === "maximum" && v === Number.MAX_SAFE_INTEGER)) continue;
      // What every JSON object key is, and "any value": they say nothing (7.1).
      if (k === "propertyNames" && JSON.stringify(v) === '{"type":"string"}') continue;
      if (k === "additionalProperties" && JSON.stringify(v) === "{}") continue;
      out[k] = strip(v);
    }
    return out;
  };
  const json = std.jsonSchema;
  const wrapped = {
    "~standard": {
      ...std,
      jsonSchema: {
        input: (o: Parameters<typeof json.input>[0]) => once(`input:${o.target}`, () => strip(json.input(o))),
        output: (o: Parameters<typeof json.output>[0]) => once(`output:${o.target}`, () => strip(json.output(o))),
      },
    },
  };
  return wrapped as unknown as T;
}

function deepFreeze(node: unknown): unknown {
  if (typeof node === "object" && node !== null && !Object.isFrozen(node)) {
    for (const v of Object.values(node)) deepFreeze(v);
    Object.freeze(node);
  }
  return node;
}

function leanAll<S extends Record<string, z.ZodObject>>(all: S): S {
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, lean(v)])) as S;
}

// The server instructions define ref and cursor in full; these hints stay because a client can drop them (7.1).
const ref = z.string().min(1).max(2048).describe("id, open_url or share link");
const cursor = z.string().max(CURSOR_MAX).optional().describe("From the previous result.");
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
const offset = z.number().int().optional().describe("Characters to skip; next_offset of the previous result.");
const limit = z.number().int().optional().describe("At most this many characters.");

const schemas = leanAll({
  guide: z.object({ topic: z.enum(GUIDE_TOPICS).optional().describe("Omit for the basics.") }),
  kartka_publish: z.object({
    ref: ref.optional().describe("Omit to create; with base_version it replaces all files."),
    title: z.string().optional(),
    files: z.array(fileSchema).min(1).describe(`{path} with one of text, base64, upload or keep: true; must include ${ASSET_ENTRY}.`),
    base_version: z.number().int().optional(),
    // The description names the levels; checkLinks checks them (no enum: it would say the same twice).
    links: z
      .array(z.object({ person: z.string(), level: z.string(), expires_in: z.number().int().optional() }))
      .optional()
      .describe(`{person, level: view or data, expires_in? (seconds)}, as in link_create; at most ${PUBLISH_LINKS_MAX}.`),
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
  kartka_read: z.object({
    ref,
    path: assetPath.optional(),
    offset,
    limit,
    find: z.string().max(FIND_MAX).optional().describe("Exact text to find: snippets with offsets."),
    around: z.number().int().optional().describe(`Characters of context on each side, default ${FIND_AROUND_DEFAULT}.`),
    known_version: z.number().int().optional().describe("The version you read this file at: if still current, the answer is one line, no text."),
    raw: z.boolean().optional().describe("true keeps inline base64."),
  }),
  kartka_list: z.object({
    query: z.string().max(200).optional(),
    trashed: z.boolean().optional().describe("Only artifacts in the trash."),
    cursor,
  }),
  kartka_trash: z.object({ ref, restore: z.boolean().optional() }),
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
    events: z.boolean().optional(),
    limit: z.number().int().optional().describe(`With events: per page, 1-${OPENS_LIMIT_MAX}.`),
    cursor,
  }),
  member: z.object({ ref, email: z.string().max(254), remove: z.boolean().optional() }),
  data_get: z.object({
    ref,
    path: docPath.describe('Document path, e.g. "tasks/t1".'),
    offset: offset.describe("Read the document's JSON text from here (large documents)."),
    limit,
  }),
  data_query: z.object({
    ref,
    collection: z.string().optional().describe('e.g. "tasks"'),
    where: z
      .array(
        z.object({
          field: z.string(),
          op: z.enum(WHERE_OPS as [string, ...string[]]),
          // validateQuery checks it (a primitive, or 1 to IN_VALUES_MAX of them for in): a plain {} in tools/list.
          value: z.unknown().describe("A value, or a list for in."),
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
        path: docPath.describe("collection/id"),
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

/** ISO 8601 in UTC with whole seconds (7.1): the milliseconds cost tokens and tell the agent nothing. */
function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

// No rev and no file list (7.1): the agent sent the files, rev is internal, and 100 long paths alone would pass
// the 24 KiB cap.
function publishBody(r: PublishResult): Structured {
  return {
    id: r.id,
    title: r.title,
    version: r.version,
    open_url: openUrl(r.id),
    // How an AI chat reads the page (ARCHITECTURE 7): only when index.html is new or changed and it has something
    // to say.
    ...(r.agentView === undefined ? {} : { agent_view: r.agentView }),
  };
}

/** The bytes of the file list in a kartka_read header; the files past it are counted in files_more (7.1). */
const READ_FILES_MAX_BYTES = 8 * 1024;

/** Why a cut file list matters: a full replace drops every file it does not name (7.1). Sent only when the list is cut. */
const FILES_MORE_HINT = "the file list is cut; kartka_edit keeps every file, a kartka_publish replace deletes each file it does not name";

/** The version's files for a kartka_read header: path, size and the first 8 hex characters of the sha256. */
async function readFiles(manifest: Manifest): Promise<Structured> {
  const { out } = await pack(manifest, READ_FILES_MAX_BYTES, (m) => ({ path: m.path, size: m.size, sha: m.sha256.slice(0, 8) }));
  return out.length < manifest.length ? { files: out, files_more: manifest.length - out.length, hint: FILES_MORE_HINT } : { files: out };
}

/**
 * A document as data_query and data_get show it (7.1): `id` is its last path segment (the path is the collection
 * plus the id); `seq` is internal. A tombstone has no data; a stub has the bytes of its JSON.
 */
function docOut(d: DocSnapshot | DocStub): Structured {
  if ("truncated" in d) return { id: docIdOf(d.path), v: d.v, size: d.size, truncated: true };
  if (d.deleted === true) return { id: docIdOf(d.path), v: d.v, deleted: true };
  return { id: docIdOf(d.path), v: d.v, data: d.data };
}

function parseSince(v: string | number | undefined): number | undefined {
  if (v === undefined) return undefined;
  const ms = typeof v === "number" ? v : Date.parse(v);
  if (!Number.isFinite(ms) || ms < 0) throw new ToolFailure("invalid", { field: "since", reason: "ISO 8601 time or epoch ms" });
  return ms;
}

function checkPerson(person: string, field: string): string {
  const p = person.trim();
  if (p.length === 0 || p.length > PERSON_MAX) denied("invalid", { field, reason: `1 to ${PERSON_MAX} characters` });
  return p;
}

type LinkInput = { person: string; level: "view" | "data"; expiresIn: number | undefined };

/** kartka_publish `links`, all checked before anything is written (7.1). */
function checkLinks(deps: McpDeps, links: readonly { person: string; level: string; expires_in?: number | undefined }[]): LinkInput[] {
  if (links.length > PUBLISH_LINKS_MAX) denied("invalid", { field: "links", reason: `at most ${PUBLISH_LINKS_MAX} links; link_create makes more` });
  return links.map((l, i) => {
    const person = checkPerson(l.person, `links[${i}].person`);
    if (l.level !== "view" && l.level !== "data") denied("invalid", { field: `links[${i}].level`, reason: "view or data" });
    expiresAt(deps, l.expires_in, `links[${i}].expires_in`);
    return { person, level: l.level, expiresIn: l.expires_in };
  });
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

/** A person's URL, re-minted from the link id (an HMAC), so a link can be shown again. */
async function linkUrl(deps: McpDeps, id: ArtifactId, link: LinkRow): Promise<string> {
  return shellUrl(id, await mintLinkToken(deps.keys.link, id, link.id));
}

/** A link in link_list (7.1): no null fields; `url` only while the link works, so no `active` field either. */
async function linkBody(deps: McpDeps, id: ArtifactId, link: LinkRow, now: number): Promise<Structured> {
  const body: Structured = { link_id: link.id, person: link.person, level: link.level, created_at: iso(link.createdAt) };
  if (link.expiresAt !== null) body["expires_at"] = iso(link.expiresAt);
  if (link.revokedAt !== null) body["revoked_at"] = iso(link.revokedAt);
  if (link.revokedAt === null && (link.expiresAt === null || link.expiresAt > now)) body["url"] = await linkUrl(deps, id, link);
  return body;
}

/**
 * Makes kartka_publish's links after the commit, in parallel (7.1). Nothing here throws: the artifact is
 * published, so a failed link is reported in its entry with the next step, never as a failed publish that the
 * agent would retry.
 */
async function makeLinks(deps: McpDeps, id: ArtifactId, caller: MemberCaller, links: readonly LinkInput[]): Promise<Structured[]> {
  const next = "the page is published; make this link with link_create";
  return Promise.all(
    links.map(async (l): Promise<Structured> => {
      try {
        // expires_in counts from the link, as in link_create, not from the start of a long publish.
        const input = { person: l.person, level: l.level, expiresAt: expiresAt(deps, l.expiresIn, "expires_in") };
        const res = await deps.artifact(id).createLink(caller, input);
        if (!res.ok) return { person: l.person, error: res.error, reason: next };
        const made: Structured = { person: l.person, link_id: res.link.id, url: await linkUrl(deps, id, res.link) };
        if (res.link.expiresAt !== null) made["expires_at"] = iso(res.link.expiresAt);
        return made;
      } catch (e) {
        console.error("kartka_publish: a link failed:", e instanceof Error ? e.message : String(e));
        return { person: l.person, error: "internal", reason: next };
      }
    }),
  );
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

/**
 * Longest keyset cursor ({k, t, i} or {k, b, o}): an id is at most 64 characters (keyCursor), a number at most 16
 * digits, so its base64url is under 140 characters; this leaves room for `,"cursor":""` too.
 */
const KEY_CURSOR_MAX = 256;

/**
 * Bytes left for a list's items once the envelope and the longest cursor it can carry are counted: CURSOR_MAX for
 * data_query pages (their cursors carry order keys), KEY_CURSOR_MAX for the keyset lists, 0 for an answer without one.
 */
function listBudget(envelope: Structured, cursorMax: number): number {
  return MCP_RESULT_MAX_BYTES - jsonBytes(envelope) - cursorMax;
}

/**
 * A conflict's `current` document as `{v, data}` (a tombstone `{v, deleted: true}`), or `{v, size, truncated: true}`
 * when the error would be too long for the model to see whole; null when it never existed. The error names the path.
 */
function conflictCurrent(details: Structured, current: DocSnapshot | null): Structured | null {
  if (current === null) return null;
  const doc = current.deleted === true ? { v: current.v, deleted: true } : { v: current.v, data: current.data };
  if (jsonBytes({ error: "conflict", ...details, current: doc, hint: ERROR_HINTS["conflict"] }) <= MCP_ERROR_MAX_BYTES) return doc;
  return { v: current.v, size: jsonBytes(current.data), truncated: true };
}

export function buildServer(deps: McpDeps, me: MemberCaller): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: SERVER_INSTRUCTIONS, cacheHints: CACHE_HINTS, capabilities: CAPABILITIES });
  const nowSec = (): number => Math.floor(deps.now() / 1000);
  const target = (r: string) => linkOrMemberTarget(r, me, deps.keys.link, nowSec());

  /**
   * What the card tools show (9.7): access as for the read tools (4.5), one DO request (`getMeta`). getMeta lets a
   * member through to a trashed artifact (to see it in the trash), so the trash is refused here. `open_url` is the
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
        "How to write a kartka page: runtime API, page rules, limits. Read it before writing or editing a page. " +
        "Topics: api (kartka.d.ts), data, tools, upload, limits.",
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
      description: "Create an artifact (title, files) or replace all its files (ref, base_version). links makes share links in the same call.",
      inputSchema: schemas.kartka_publish,
      annotations: DESTRUCTIVE,
      _meta: CARD_META,
    },
    async (args) =>
      run("kartka_publish", async () => {
        // Every link is checked before anything is written; they are made after the commit (7.1).
        // An empty list is no links: models often fill an optional array with [].
        const links = args.links === undefined || args.links.length === 0 ? [] : checkLinks(deps, args.links);
        const answer = async (r: PublishResult, caller: MemberCaller) =>
          ok(links.length === 0 ? publishBody(r) : { ...publishBody(r), links: await makeLinks(deps, r.id, caller, links) });
        if (args.ref === undefined) {
          if (args.base_version !== undefined) denied("invalid", { field: "base_version", reason: "only with ref" });
          if (args.title === undefined) denied("invalid", { field: "title", reason: "title is required to create" });
          const files = await prepareFiles(args.files, deps.clean);
          return answer(await publishNew(deps, me, args.title, files), me);
        }
        const { id, caller } = ownerTarget(args.ref, me);
        if (args.base_version === undefined) {
          denied("invalid", { field: "base_version", reason: "replacing needs the version you are replacing" });
        }
        const files = await prepareFiles(args.files, deps.clean);
        return answer(await publishReplace(deps, caller, id, args.base_version, files, args.title), caller);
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
      description: "Declare big files (photos, video) to send by HTTP PUT with curl; then publish them as {path, upload}.",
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
          // No MCP files extension target: Claude sends files through it only to directory connectors (Q108).
          return {
            path: d.path,
            upload: t.id,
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
      description:
        "Read an artifact: only ref gives an outline (files, text, islands). path or find reads a file (default " +
        "index.html): a JSON header line, then the text, inline base64 elided; a long file comes in pieces (next_offset).",
      inputSchema: schemas.kartka_read,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_read", async () => {
        const find = args.find;
        if (find !== undefined) {
          if (find.length === 0) denied("invalid", { field: "find", reason: "give the text to find" });
          if (args.offset !== undefined || args.limit !== undefined) {
            denied("invalid", { field: "find", reason: "find searches the whole file; drop offset and limit" });
          }
        }
        const around = args.around ?? FIND_AROUND_DEFAULT;
        if (around < 0 || around > FIND_AROUND_MAX) denied("invalid", { field: "around", reason: `0 to ${FIND_AROUND_MAX}` });
        const { id, caller } = await target(args.ref);
        const got = await deps.artifact(id).getMeta(caller);
        if (!got.ok) denied(got.error);
        const meta = got.meta;
        // Only ref: the outline of the page (7.1). Any other input reads a file's text.
        if (
          args.path === undefined &&
          find === undefined &&
          args.offset === undefined &&
          args.limit === undefined &&
          args.known_version === undefined &&
          args.raw === undefined
        ) {
          const head: Structured = { id, title: meta.title, version: meta.version };
          if (got.access.level !== "owner") head["level"] = got.access.level;
          if (meta.trashedAt !== null) head["trashed_at"] = iso(meta.trashedAt);
          Object.assign(head, await readFiles(meta.manifest));
          // The agent view's extract: from the Cache API (a publish puts it there), else one R2 read and one pass.
          let x: Extract | null = null;
          try {
            x = await loadExtract({ cache: deps.cache, bucket: deps.bucket, waitUntil: deps.defer }, id, meta.rev);
          } catch (e) {
            console.error("kartka_read: outline extract failed:", e instanceof Error ? e.message : String(e));
          }
          return okChunk(head, outlineText(x));
        }
        const path = args.path ?? ASSET_ENTRY;
        const entry = meta.manifest.find((m) => m.path === path);
        if (!entry) denied("not_found", { path, reason: "no such file; kartka_read {ref} lists the files" });
        // Nothing changed: one line, and neither the cache nor R2 is read. find and a later piece still answer.
        const plain = find === undefined && args.offset === undefined && args.limit === undefined;
        if (plain && args.known_version === meta.version) return ok({ id, version: meta.version, unchanged: true });
        // title and path only on the first piece of a read: a find answer or a later piece would repeat them (7.1).
        const first = find === undefined && (args.offset ?? 0) === 0;
        const head: Structured = first ? { id, title: meta.title, version: meta.version, path } : { id, version: meta.version };
        if (got.access.level !== "owner") head["level"] = got.access.level;
        if (meta.trashedAt !== null) head["trashed_at"] = iso(meta.trashedAt);
        if (!isTextType(entry.type)) {
          if (find !== undefined) denied("invalid", { field: "find", path, reason: "a binary file has no text to search" });
          // Its bytes as base64 would cost the model tokens it cannot use, so neither R2 nor the answer carries them.
          return okChunk({ ...head, binary: true, ...(await readFiles(meta.manifest)) }, "");
        }
        // The outline lists the files, so a text piece does not repeat them (7.1). Only the latest manifest is kept
        // (decision 10): after an older known_version, the sha of each file tells the agent which files changed.
        if (args.known_version !== undefined && args.known_version !== meta.version) Object.assign(head, await readFiles(meta.manifest));
        const load = async (): Promise<string> => decodeText(await readAsset(deps.bucket, meta, path));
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
      }),
  );

  server.registerTool(
    "kartka_list",
    {
      title: "List artifacts",
      description: "List your artifacts and those shared with you, newest first; query searches titles.",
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
        // The owner address once, as a pattern; trashed_at only in the trash (7.1).
        const head: Structured = { open_url: openUrl("<id>" as ArtifactId) };
        // role only when it is not the default, author: editor marks an artifact shared with you (7.1).
        const { out, more } = await pack(rest, listBudget({ ...head, artifacts: [] }, KEY_CURSOR_MAX), (e) => ({
          id: e.id,
          title: e.title,
          ...(e.role === "author" ? {} : { role: e.role }),
          updated_at: iso(e.updatedAt),
          ...(e.trashedAt !== null ? { trashed_at: iso(e.trashedAt) } : {}),
        }));
        const body: Structured = { ...head, artifacts: out };
        const last = rest[out.length - 1];
        if (more && last !== undefined) body["cursor"] = encodeCursor({ k: "a", t: last.updatedAt, i: last.id });
        return ok(body);
      }),
  );

  server.registerTool(
    "kartka_trash",
    {
      title: "Trash or restore artifact",
      description:
        "Author only: move an artifact to the trash (links stop at once, deleted after 30 days), or restore: true brings it back.",
      inputSchema: schemas.kartka_trash,
      annotations: DESTRUCTIVE_IDEMPOTENT,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("kartka_trash", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        if (args.restore === true) {
          const res = await deps.artifact(id).restore(caller);
          // trashed here means the purge has started: the generic hint (restore again) would loop.
          if (!res.ok) denied(res.error, res.error === "trashed" ? { reason: "the trash is being emptied; it cannot be restored" } : {});
          return ok({ id, restored: true });
        }
        const res = await deps.artifact(id).trash(caller);
        if (!res.ok) denied(res.error);
        return ok({ id, purge_at: iso(res.trashedAt + TRASH_TTL_MS) });
      }),
  );

  server.registerTool(
    "link_create",
    {
      title: "Create personal link",
      description: "Create a share link for one person; give them the returned url.",
      inputSchema: schemas.link_create,
      annotations: WRITE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_create", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const person = checkPerson(args.person, "person");
        const at = expiresAt(deps, args.expires_in, "expires_in");
        const res = await deps.artifact(id).createLink(caller, { person, level: args.level, expiresAt: at });
        if (!res.ok) denied(res.error);
        // About the new link (7.1): no id; created_at is now.
        const l = res.link;
        const body: Structured = { link_id: l.id, person: l.person, level: l.level, url: await linkUrl(deps, id, l) };
        if (l.expiresAt !== null) body["expires_at"] = iso(l.expiresAt);
        return ok(body);
      }),
  );

  server.registerTool(
    "link_list",
    {
      title: "List links",
      description: "Every share link of an artifact, oldest first, with the url of each active one; also the members.",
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
        const { out, more } = await pack(rest, listBudget({ ...head, links: [] }, KEY_CURSOR_MAX), (l) => linkBody(deps, id, l, now));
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
      description: "Revoke a share link: it stops working at once and open pages close.",
      inputSchema: schemas.link_revoke,
      annotations: DESTRUCTIVE,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_revoke", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        if (!isLinkId(args.link_id)) denied("invalid", { field: "link_id", reason: LINK_ID_NEXT });
        const res = await deps.artifact(id).revokeLink(caller, args.link_id);
        // The DO answers not_found for an unknown link and for an artifact the caller cannot reach.
        if (!res.ok) denied(res.error, res.error === "not_found" ? { reason: `no such link or artifact; ${LINK_ID_NEXT}` } : {});
        return ok({ id, link_id: res.link.id, person: res.link.person, revoked_at: iso(res.link.revokedAt) });
      }),
  );

  server.registerTool(
    "link_log",
    {
      title: "Link opens",
      description:
        "Who opened the artifact: one row per person with opens, first, last, via and countries; events: true lists each " +
        "open, newest first. Kept about 3 months.",
      inputSchema: schemas.link_log,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("link_log", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        if (args.link_id !== undefined && !isLinkId(args.link_id)) denied("invalid", { field: "link_id", reason: LINK_ID_NEXT });
        const since = parseSince(args.since);
        const scope = { ...(args.link_id !== undefined ? { id: args.link_id } : {}), ...(since !== undefined ? { since } : {}) };
        /**
         * The log is outside the DO. The owner check and the query start together; the answer waits for the check
         * first, so a refusal wins and the query's own result or error is dropped (7.1).
         */
        const owned = async <T>(query: Promise<T>): Promise<T> => {
          query.catch(() => undefined);
          const access = await deps.artifact(id).resolveAccess(caller);
          if (!access.ok) denied(access.error);
          if (access.level !== "owner") denied("forbidden");
          return query;
        };
        if (args.events !== true) {
          for (const field of ["limit", "cursor"] as const) {
            if (args[field] !== undefined) denied("invalid", { field, reason: "limit and cursor page the raw events: add events: true" });
          }
          const groups = await owned(deps.opens.summary(id, scope));
          const { out, more } = await pack(summarize(groups), listBudget({ id, people: [], cut: true }, 0), (p) => ({
            person: p.person,
            ...(p.subject === "link" ? { link_id: p.id } : { member: true }),
            opens: p.opens,
            first: iso(p.first),
            last: iso(p.last),
            via: p.via,
            ...(p.countries.length > 0 ? { countries: p.countries } : {}),
            ...(p.from !== undefined ? { from: p.from } : {}),
          }));
          const body: Structured = { id, people: out };
          if (more || groups.length >= OPENS_GROUPS_MAX) body["cut"] = true;
          return ok(body);
        }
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
        // One row past the page tells whether more follow.
        const events = await owned(
          deps.opens.list(id, {
            limit: size + 1,
            ...scope,
            ...(before !== undefined ? { before } : {}),
            ...(skip > 0 ? { offset: skip } : {}),
          }),
        );
        const page = events.slice(0, size);
        const { out, more } = await pack(page, listBudget({ id, events: [] }, KEY_CURSOR_MAX), (e) => ({
          at: iso(e.at),
          person: e.person,
          via: e.via,
          // A member id is internal.
          ...(e.subject === "link" ? { link_id: e.id } : { member: true }),
          ...(e.country !== null ? { country: e.country } : {}),
          // A follow (4.11 item 10): the card it came through; `link_id` is then a link of that card.
          ...(e.from !== undefined ? { from: e.from } : {}),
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
    "member",
    {
      title: "Add or remove editor",
      description:
        "Author only: add an editor (another kartka owner, by email); remove: true removes one. " +
        "An editor passes their own email with remove: true to leave.",
      inputSchema: schemas.member,
      annotations: DESTRUCTIVE_IDEMPOTENT,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("member", async () => {
        const { id, caller } = ownerTarget(args.ref, me);
        const email = normalizeEmail(args.email);
        if (args.remove === true) {
          const res = await deps.artifact(id).removeMember(caller, email);
          const rule = "the author removes editors, an editor only themselves; never the author";
          if (!res.ok) denied(res.error, memberDetails(res.error, rule));
          const body: Structured = { id, email, removed: res.removed };
          if (res.left) body["left"] = true;
          if (res.members !== undefined) body["members"] = memberList(res.members);
          return ok(body);
        }
        const res = await deps.artifact(id).addMember(caller, email);
        if (!res.ok) denied(res.error, memberDetails(res.error, "author only"));
        return ok({ id, email, added: res.added, members: memberList(res.members) });
      }),
  );

  server.registerTool(
    "data_get",
    {
      title: "Get document",
      description: "One document by path (collection/id), with its version v. A large one comes as JSON text in pieces: next_offset.",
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
        // No path or id in the answer: the agent sent the path (7.1).
        const whole = { id, doc: res.doc === null ? null : { v: res.doc.v, data: res.doc.data }, seq: res.seq };
        const piecewise = args.offset !== undefined || args.limit !== undefined;
        if (res.doc === null || (!piecewise && jsonBytes(whole) <= MCP_RESULT_MAX_BYTES)) return ok(whole);
        // The body's JSON text in pieces; v on every piece tells the agent whether it changed in between.
        const text = JSON.stringify(res.doc.data);
        const { offset, limit } = chunkArgs(args.offset, args.limit, text.length);
        const head: Structured = { id, v: res.doc.v, seq: res.seq, size: jsonBytes(res.doc.data) };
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
        "Without collection: the collection names with counts. Details: guide topic data.",
      inputSchema: schemas.data_query,
      annotations: READ,
      _meta: MODEL_ONLY,
    },
    async (args) =>
      run("data_query", async () => {
        if (args.collection === undefined) {
          for (const field of ["where", "orderBy", "limit", "since", "cursor"] as const) {
            if (args[field] !== undefined) denied("invalid", { field, reason: "needs collection; data_query {ref} alone lists the collections" });
          }
          const { id, caller } = await target(args.ref);
          const res = await deps.artifact(id).dataCollections(caller);
          if (!res.ok) denied(res.error);
          // Up to 100 collection paths of up to 902 characters (7 segments): packed under the cap like a list.
          const all = Object.entries(res.collections);
          const { out } = await pack(all, listBudget({ id, collections: {}, seq: Number.MAX_SAFE_INTEGER, cut: true }, 0), (e) => e);
          const body: Structured = { id, collections: Object.fromEntries(out), seq: res.seq };
          if (res.cut || out.length < all.length) body["cut"] = true;
          return ok(body);
        }
        const raw: Record<string, unknown> = { collection: args.collection };
        if (args.where !== undefined) raw["where"] = args.where;
        if (args.orderBy !== undefined) raw["orderBy"] = args.orderBy;
        if (args.limit !== undefined) raw["limit"] = args.limit;
        if (validateQuery(raw) !== null) denied("invalid", { field: "query", reason: "check collection, where, orderBy and limit: guide {topic: \"data\"}" });
        const query = raw as Query;
        if (args.since !== undefined && !isSeq(args.since)) denied("invalid", { field: "since", reason: "the seq of an earlier result" });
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
          maxBytes: listBudget(envelope, CURSOR_MAX),
          ...(args.since !== undefined ? { since: args.since } : {}),
          ...(from !== undefined ? { cursor: from } : {}),
        });
        if (!res.ok) denied(res.error);
        const feed = !res.reset && (from !== undefined ? from.by === "seq" : args.since !== undefined);
        // A full read is polled from the seq of its first page, so what changed while it paged is not lost.
        const start = feed ? undefined : (first ?? res.seq);
        const out: Structured = { id, collection: args.collection, docs: res.docs.map(docOut) };
        if (res.left !== undefined) out["left"] = res.left.map(docIdOf);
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
        // too_large is a document over its cap or too many ops: its hint points to the limits.
        if (invalid === "invalid") {
          // The common slip names the document by its id alone: point at that op.
          const i = args.ops.findIndex((o) => !isDocPath(o.path));
          if (i >= 0) denied(invalid, { field: `ops[${i}].path`, reason: 'collection/id, e.g. "tasks/t1"' });
          denied(invalid, { field: "ops", reason: 'ops are {op, path, data?, ifVersion?}: guide {topic: "data"}' });
        }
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
            if (res.error === "not_found") details["reason"] = "update needs an existing document; set creates one";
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
      description: "Files people uploaded, oldest first (no by: you uploaded it); a file's URL is url_base + id, valid for 24 hours.",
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
        // One base for every file (7.1): a file's URL is url_base + its id.
        const ct = await mintContentToken(deps.keys.content, id, res.rev, nowSec());
        const head: Structured = { id, url_base: contentUrl(id, ct.token, res.rev, "_f/"), url_expires_at: iso(ct.exp * 1000) };
        const mine = me.email.toLowerCase();
        const { out, more } = await pack(rest, listBudget({ ...head, files: [] }, KEY_CURSOR_MAX), (f) => ({
          id: f.id,
          name: f.name,
          type: f.type,
          size: f.size,
          at: iso(f.at),
          // Left out when the caller uploaded it.
          ...(f.by.toLowerCase() === mine ? {} : { by: f.by }),
        }));
        const body: Structured = { ...head, files: out };
        const last = rest[out.length - 1];
        if (more && last !== undefined) body["cursor"] = encodeCursor({ k: "f", t: last.at, i: last.id });
        return ok(body);
      }),
  );

  server.registerTool(
    "kartka_show",
    {
      title: "Show artifact",
      description: "Show an artifact as a live card in this chat.",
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
